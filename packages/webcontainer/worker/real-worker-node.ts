/**
 * Node-side `RealWorkerSpawner` — backs Phase 6 real-thread workers
 * with `node:worker_threads` when the runtime is hosted in Node
 * (the vitest CI environment).
 *
 * The browser uses `new Worker(blobURL)` instead — that lives in
 * `real-worker-browser.ts`. Both implementations satisfy the same
 * `RealWorkerHandle` contract defined in `real-worker-spawner.ts`,
 * so the `worker_threads.ts` builtin can stay environment-agnostic.
 *
 * Node's `worker_threads.Worker` already gives us:
 *   - A real OS thread.
 *   - SharedArrayBuffer transfer through `postMessage`/`workerData`.
 *   - Cross-thread `Atomics.wait`/`notify` (the OS futex on Linux).
 *
 * What this file adds on top:
 *   - The `__wc_realworker_io` adapter the bootstrap reads from
 *     `globalThis`. In Node it's wired to the worker's own
 *     `parentPort`.
 *   - The error/exit normalisation so the parent-side handle behaves
 *     identically to the browser path (one 'error' then one 'exit',
 *     never both fire for the same shutdown reason twice).
 */

import { buildBootstrapSource, type RealWorkerHandle, type RealWorkerSpawner, type RealWorkerSpawnArgs } from './real-worker-spawner.js';

/**
 * Lazy-load `node:worker_threads`. We don't import it at module top
 * because this file is sometimes loaded in browser bundles where the
 * resolver would fail. Returning `null` lets the caller decide whether
 * to fall back to cooperative emulation.
 */
function tryLoadNodeWorkerThreads(): null | {
  Worker: new (filename: string | URL, options?: unknown) => unknown;
  isMainThread: boolean;
} {
  try {
    // Indirect require so static bundlers don't try to inline this.
    // We accept `any` here — Node's types live in @types/node.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req: ((id: string) => unknown) | undefined =
      (globalThis as { require?: (id: string) => unknown }).require ??
      (typeof eval === 'function' ? (eval('typeof require === "function" ? require : null') as ((id: string) => unknown) | null) ?? undefined : undefined);
    if (!req) return null;
    return req('node:worker_threads') as ReturnType<typeof tryLoadNodeWorkerThreads>;
  } catch {
    return null;
  }
}

/**
 * Build the per-worker startup script. Node's `worker_threads.Worker`
 * accepts an `eval: true` constructor option that takes a JS string;
 * we use that so we don't need a file on disk for every spawn.
 *
 * The script:
 *   1. Pulls the spawn payload out of `workerData` (Node's native
 *      transfer mechanism — SABs inside ARE shared).
 *   2. Wires `__wc_realworker_io` to the worker's `parentPort`.
 *   3. Installs `__wc_realworker_spawn` on `globalThis`.
 *   4. Runs the shared bootstrap from `real-worker-spawner.ts`.
 *
 * Done inline (rather than as a separate file Node can resolve) so the
 * spawn is self-contained — no relative path resolution needed.
 */
function buildNodeStartupScript(): string {
  return `
const { parentPort, workerData } = require('node:worker_threads');

// Capture the REAL process.exit before any guest bootstrap (e.g. the
// fork child shim) overwrites globalThis.process. Without this,
// io.exit's deferred \`process.exit(code)\` resolves to the SHIM's
// exit, which calls back into io.exit -> setImmediate -> forever: the
// worker never dies, floods the parent with exit envelopes, wedges
// Worker.terminate(), and stalls every subsequent Worker spawn.
const __wcRealProcessExit = process.exit.bind(process);
let __wcExitCalled = false;

// Node's process.on('uncaughtException') etc. are present here, but
// we want errors to flow through the bootstrap's reportError path so
// the parent-side handle gets a single deterministic 'error' event.
let shuttingDown = false;
function reportAndExit(err) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    parentPort.postMessage({
      __wcRealWorker: 'error',
      message: err && err.message ? String(err.message) : String(err),
      stack: err && err.stack ? String(err.stack) : undefined,
      name: err && err.name ? String(err.name) : 'Error',
    });
  } catch (_) { /* parent already gone */ }
  // Yield a turn so the message flushes before the thread dies.
  setImmediate(() => process.exit(1));
}
process.on('uncaughtException', reportAndExit);
process.on('unhandledRejection', reportAndExit);

globalThis.__wc_realworker_io = {
  postToParent: (value) => parentPort.postMessage({ __wcRealWorker: 'message', value }),
  setOnMessage: (fn) => {
    parentPort.on('message', (raw) => {
      if (raw && raw.__wcRealWorker === 'message') fn(raw.value);
    });
  },
  signalReady: () => parentPort.postMessage({ __wcRealWorker: 'online' }),
  reportError: reportAndExit,
  exit: (code) => {
    if (__wcExitCalled) return;
    __wcExitCalled = true;
    parentPort.postMessage({ __wcRealWorker: 'exit', code: typeof code === 'number' ? code : 0 });
    setImmediate(() => __wcRealProcessExit(typeof code === 'number' ? code : 0));
  },
};

globalThis.__wc_realworker_spawn = {
  source: workerData.__wcSource,
  workerData: workerData.__wcUserData,
  threadId: workerData.__wcThreadId,
};

${buildBootstrapSource()}
`;
}

/**
 * Type for the per-handle listener bag. Keeps the postMessage routing
 * tiny — we don't need full EventEmitter here, just per-channel arrays.
 */
interface Listeners {
  message: Array<(v: unknown) => void>;
  error: Array<(e: Error) => void>;
  exit: Array<(c: number) => void>;
  online: Array<() => void>;
}

/**
 * Public factory: returns a `RealWorkerSpawner` backed by
 * `node:worker_threads`, or `null` if Node's worker_threads isn't
 * loadable from this realm (e.g. inside a real browser bundle).
 *
 * Callers that want graceful fallback should `?? null`-check and
 * leave `worker_threads.ts` on its cooperative path.
 */
export function createNodeRealWorkerSpawner(): RealWorkerSpawner | null {
  const wt = tryLoadNodeWorkerThreads();
  if (!wt) return null;

  return function spawn(args: RealWorkerSpawnArgs): RealWorkerHandle {
    const listeners: Listeners = { message: [], error: [], exit: [], online: [] };
    let exited = false;

    // Build the eval-mode Node Worker. We pass:
    //   - eval: true so the startup script string is the worker's
    //     entry point (no file needed).
    //   - workerData with our packed payload. Note SABs inside
    //     args.workerData survive Node's structured clone with
    //     identity preserved — that's what makes Phase 6 work.
    const NodeWorker = wt.Worker as unknown as new (
      script: string,
      options: {
        eval: boolean;
        workerData: { __wcSource: string; __wcUserData: unknown; __wcThreadId: number };
      },
    ) => {
      on(event: 'message', fn: (raw: unknown) => void): void;
      on(event: 'error', fn: (err: Error) => void): void;
      on(event: 'exit', fn: (code: number) => void): void;
      postMessage(value: unknown, transferList?: unknown[]): void;
      terminate(): void;
    };

    const w = new NodeWorker(buildNodeStartupScript(), {
      eval: true,
      workerData: {
        __wcSource: args.source,
        __wcUserData: args.workerData,
        __wcThreadId: args.threadId,
      },
    });

    function fireExit(code: number) {
      if (exited) return;
      exited = true;
      for (const fn of listeners.exit.slice()) {
        try { fn(code); } catch { /* swallow */ }
      }
    }

    w.on('message', (raw: unknown) => {
      const r = raw as { __wcRealWorker?: string; value?: unknown; code?: number; message?: string; stack?: string; name?: string };
      if (!r || !r.__wcRealWorker) return;
      switch (r.__wcRealWorker) {
        case 'online':
          for (const fn of listeners.online.slice()) {
            try { fn(); } catch { /* swallow */ }
          }
          break;
        case 'message':
          for (const fn of listeners.message.slice()) {
            try { fn(r.value); } catch { /* swallow */ }
          }
          break;
        case 'error': {
          // Reconstruct an Error so consumers can `.stack`/`.message`
          // it the same way they would in browser-Worker mode.
          const err = new Error(r.message ?? 'worker error');
          err.name = r.name ?? 'Error';
          if (r.stack) err.stack = r.stack;
          for (const fn of listeners.error.slice()) {
            try { fn(err); } catch { /* swallow */ }
          }
          // Node also fires its own 'exit' shortly after — fireExit
          // is idempotent, so the duplicate is safe.
          break;
        }
        case 'exit':
          fireExit(typeof r.code === 'number' ? r.code : 0);
          break;
      }
    });

    // Node fires 'error' on the Worker instance for thread-level
    // failures (uncaught from a non-async path the bootstrap didn't
    // intercept) — forward those too.
    w.on('error', (err: Error) => {
      for (const fn of listeners.error.slice()) {
        try { fn(err); } catch { /* swallow */ }
      }
    });
    w.on('exit', (code: number) => fireExit(code));

    const handle: RealWorkerHandle = {
      postMessage(value: unknown, transferList?: unknown[]) {
        if (exited) return;
        const wrapped = { __wcRealWorker: 'message', value };
        if (transferList && transferList.length > 0) {
          w.postMessage(wrapped, transferList);
        } else {
          w.postMessage(wrapped);
        }
      },
      terminate() {
        if (exited) return;
        // Node Worker.terminate() returns a Promise that resolves
        // after the thread is actually gone. We don't await here
        // (the contract is fire-and-forget), but consumers can wait
        // on the handle's 'exit' event which fires when w.on('exit')
        // fires below.
        try { void (w.terminate() as unknown as Promise<unknown>)?.catch?.(() => {}); } catch { /* already dead */ }
        // Node 24's Worker.terminate() can wedge when the thread is
        // mid-dispatch (observed on the fork-ipc suite: SIGKILLed
        // children never reported exit and pinned the host process —
        // vitest's "Timeout terminating forks worker"). unref() the
        // worker so a wedged teardown can never keep the host alive;
        // the exit event still fires normally when the thread does die.
        try { (w as unknown as { unref?: () => void }).unref?.(); } catch { /* not supported */ }
      },
      on(event: 'message' | 'error' | 'exit' | 'online', fn: (...args: never[]) => void) {
        // The TS overloads on the interface narrow at call site; here
        // we just funnel into the listener bag.
        (listeners[event] as Array<(...args: unknown[]) => void>).push(fn as (...args: unknown[]) => void);
      },
    };
    return handle;
  };
}
