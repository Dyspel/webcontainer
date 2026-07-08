/**
 * Realm-wide unhandled-rejection handler that delegates to whichever
 * NodeRuntime is currently active.
 *
 * Why a single realm-wide handler:
 *   - The realm only has one `unhandledrejection` event slot per
 *     globalThis. Installing a fresh listener per NodeRuntime would
 *     stack handlers and cause every prior runtime to also "handle"
 *     the rejection — not what we want.
 *   - Successive NodeRuntimes update `globalThis.__wc_current_runtime`
 *     so the single handler always delegates to the live one.
 *
 * Why force-exit on unhandled rejection:
 *   - A bad dep-optimizer failure in Vite can leave the runtime alive
 *     as a "ghost process". Without forceExit, the runtime keeps
 *     every registered http.Server alive on the shared NetworkBridge,
 *     and the next boot's Vite thrashes across ports trying to find
 *     a free slot.
 */

interface RuntimeRef {
  writeStderr(data: string): void;
  forceExit(code: number): void;
  /** PG-2: lets us match Node's actual behaviour of NOT crashing
   *  the process on unhandled rejection when there's still active
   *  async work pinning the loop (e.g. an http.Server). Without
   *  this gate, Nuxt/Nitro's post-listen plugin errors take down
   *  the listening dev server. */
  hasLiveServers?(): boolean;
}

/**
 * Install the realm-wide handler exactly once. Subsequent calls are
 * no-ops — the handler reads `globalThis.__wc_current_runtime` so the
 * delegation target updates with each NodeRuntime construction without
 * needing a fresh handler.
 */
export function installUnhandledRejectionHandler(): void {
  const flag = globalThis as { __wc_unhandled_installed?: boolean };
  if (flag.__wc_unhandled_installed) return;
  flag.__wc_unhandled_installed = true;

  const g = globalThis as unknown as {
    addEventListener?: (t: string, fn: (e: unknown) => void) => void;
    process?: { on?: (e: string, fn: (...a: unknown[]) => void) => void };
  };

  // PG-2 L8l: capture every unhandled rejection AND uncaught exception
  // into the trace log BEFORE any framework handler (nuxt/nitro) sees
  // it. The kernel handler is installed at construction time so any
  // user-code handler registered later via process.on() comes after
  // ours in the listener array.
  let uncaughtOrdinal = 0;
  const recordToTrace = (kind: string, err: unknown): void => {
    uncaughtOrdinal += 1;
    const e = err as { message?: string; stack?: string } | undefined;
    const msg = e?.message ?? String(err);
    const stackTop = (e?.stack ?? '').split('\n').slice(0, 14).join(' | ');
    const m = `[wc-render] uncaught[${uncaughtOrdinal}] kind=${kind} msg=${msg} stack=${stackTop}`;
    try {
      const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
      if (Array.isArray(log)) log.push(m);
    } catch { /* isolated */ }
    try {
      const current = (globalThis as { __wc_current_runtime?: RuntimeRef }).__wc_current_runtime;
      current?.writeStderr(m + '\n');
    } catch { /* isolated */ }
  };

  const handle = (reason: unknown) => {
    // A leaked ProcessExitError is an INTENTIONAL process.exit(N) that
    // unwound through an async boundary — e.g. a CLI like `next build`
    // calling process.exit(0) inside a promise/async_hooks callback, so the
    // throw escapes executeScript's synchronous try/catch. It is NOT a crash:
    // honor its exit code. Without this it fell through to forceExit(1) below,
    // turning a successful `process.exit(0)` into exit code 1.
    if (reason instanceof Error && reason.name === 'ProcessExitError') {
      const code = (reason as { exitCode?: number }).exitCode ?? 0;
      const current = (globalThis as { __wc_current_runtime?: RuntimeRef }).__wc_current_runtime;
      try { current?.forceExit(code); } catch { /* already gone */ }
      return;
    }
    recordToTrace('unhandled-rejection', reason);
    const current = (globalThis as { __wc_current_runtime?: RuntimeRef }).__wc_current_runtime;
    const msg = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    try { current?.writeStderr(`[runtime] Unhandled rejection: ${msg}\n`); } catch { /* isolated */ }
    // PG-2 fix: match Node's actual unhandledRejection semantics.
    // Node logs + sets process.exitCode but does NOT kill the loop
    // if there's pending async work. If a dev server is listening,
    // killing the runtime here takes down the (working!) HTTP
    // server because a downstream plugin throws during init —
    // exactly the Nuxt/Nitro pattern. Skip forceExit when the
    // runtime has active server handles; let the dev server keep
    // serving. The rejection is still logged via writeStderr.
    try {
      if (current?.hasLiveServers?.()) {
        try { current?.writeStderr('[runtime] (keeping process alive — server still listening)\n'); } catch { /* isolated */ }
        return;
      }
      current?.forceExit(1);
    } catch { /* already gone */ }
  };

  const handleUncaughtError = (err: unknown): void => {
    recordToTrace('uncaught-exception', err);
  };

  g.addEventListener?.('unhandledrejection', (event: unknown) => {
    handle((event as { reason?: unknown }).reason);
    const e = event as { preventDefault?: () => void };
    e.preventDefault?.();
  });
  g.process?.on?.('unhandledRejection', handle);
  // Also catch realm-wide 'error' events (synchronous throws from
  // event handlers, setTimeout callbacks, microtask continuations
  // that escape the user's try/catch). Same observational-only
  // contract — we don't preventDefault, we just record.
  g.addEventListener?.('error', (event: unknown) => {
    const err = (event as { error?: unknown; message?: string }).error
      ?? new Error((event as { message?: string }).message ?? 'error event');
    handleUncaughtError(err);
  });
  g.process?.on?.('uncaughtException', handleUncaughtError);
}
