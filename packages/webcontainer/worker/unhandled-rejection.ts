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

  const handle = (reason: unknown) => {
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

  g.addEventListener?.('unhandledrejection', (event: unknown) => {
    handle((event as { reason?: unknown }).reason);
    const e = event as { preventDefault?: () => void };
    e.preventDefault?.();
  });
  g.process?.on?.('unhandledRejection', handle);
}
