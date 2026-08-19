/**
 * Hook called by the worker_threads polyfill to evaluate a worker
 * source file inside the runtime's module pipeline.
 *
 * Why a hook instead of a direct call:
 *   - worker_threads.ts is a builtin module, evaluated independently
 *     of any specific NodeRuntime. The hook lets each runtime register
 *     its own resolver so the guest worker shares the runtime's VFS
 *     view (for relative `require()`).
 *
 * Why we save/restore worker_threads context:
 *   - The eval is synchronous, but module-top-level code captures
 *     `parentPort`/`workerData`/`isMainThread` into closures. After
 *     the eval returns, post-eval async callbacks must see the
 *     main-thread view again — the worker context only applies to
 *     the synchronous module body.
 */

import pathModule from './builtins/path.js';
import { wasmTrace } from './builtins/wasm-precompile.js';

/** Live file-based workers; the child view is held until the last one closes. */
let activeChildPorts = 0;

interface WorkerHookDeps {
  /** Read a UTF-8 source file from the runtime's VFS. */
  readSource(path: string): string;
  /** This runtime's worker_threads builtin (mutable for context swap). */
  workerThreadsBuiltin: Record<string, unknown>;
  /** Run the source as a CJS module under the runtime. */
  evalAsModule(source: string, filename: string, dirname: string): unknown;
  /**
   * Package patches for the worker's entry source.
   *
   * `require()` applies these itself before handing the source to
   * evalModule; this path does not go through require(), so without this the
   * worker entry is the ONE module in the system that upstream-bug patches
   * never reach. That is not hypothetical: the napi-rs wasi pool worker needs
   * its instantiate rewritten exactly as the binding does, and the patch
   * registered for it silently never ran — the file loaded here under the
   * right name and the patch never saw it.
   */
  applyPatches(filePath: string, source: string): string;
}

interface WorkerOpts {
  port: unknown;
  workerData: unknown;
  threadId: number | null;
  /** `new Worker(file, { env })` — exposed as process.env to the child body. */
  env?: Record<string, string>;
}

/**
 * Build the file-hook function for a runtime. Registered with
 * `registerWorkerFileHook()` from the worker_threads builtin.
 */
export function createWorkerFileHook(deps: WorkerHookDeps): (filename: string, opts: WorkerOpts) => void {
  return (filename, opts) => {
    const resolved = filename.startsWith('file://')
      ? new URL(filename).pathname
      : filename;
    const raw = deps.readSource(resolved);
    if (raw === null) {
      throw new Error(`worker_threads: Cannot find file '${resolved}'`);
    }
    const source = deps.applyPatches(resolved, raw);
    // P33b: which files actually reach the cooperative worker path, under the
    // exact key package patches are matched by. A patch registered for
    // `<pkg>/wasi-worker.mjs` logged neither APPLIED nor NO-MATCH, which
    // leaves two very different explanations — the file never got here, or it
    // got here under another name — and no way to tell them apart.
    try {
      wasmTrace().attempted.push({ spec: '<worker-file>', root: resolved, found: source.length });
    } catch { /* isolated */ }
    const wt = deps.workerThreadsBuiltin;
    const saved = {
      isMainThread: wt.isMainThread,
      parentPort: wt.parentPort,
      workerData: wt.workerData,
      threadId: wt.threadId,
    };
    wt.isMainThread = false;
    wt.parentPort = opts.port;
    wt.workerData = opts.workerData;
    wt.threadId = opts.threadId;

    // `env` gets the same save/restore treatment as the worker_threads
    // context: the child's module body runs synchronously here and that is
    // exactly when entry files read process.env (e.g. SvelteKit's forked()
    // checks SVELTEKIT_FORK to decide whether it is the child half).
    const proc = (globalThis as { process?: { env?: Record<string, string> } }).process;
    const savedEnv = proc ? proc.env : undefined;
    if (proc && opts.env) proc.env = { ...(savedEnv ?? {}), ...opts.env };
    try {
      deps.evalAsModule(source, resolved, pathModule.dirname(resolved));
    } finally {
      // Restore the THREAD-IDENTITY fields after the synchronous eval, so
      // post-eval main-thread code sees the main-thread view again.
      wt.isMainThread = saved.isMainThread;
      wt.threadId = saved.threadId;

      // But do NOT restore parentPort/workerData while this child is alive.
      //
      // The old code restored them too, reasoning that "async callbacks
      // captured parentPort at module-top time via their closures". That is
      // true for CJS (`const { parentPort } = require('worker_threads')`
      // copies the value) and FALSE for ESM: `import { parentPort } from
      // 'node:worker_threads'` is a LIVE BINDING re-read when the callback
      // fires. An ESM worker child therefore saw `null` in every async
      // handler.
      //
      // SvelteKit's postbuild is exactly this shape and it cost a build:
      // kit writes `parentPort?.postMessage({ ..., payload: await callback() })`,
      // so a null port short-circuits the optional call WITHOUT evaluating
      // its argument — the work never runs, no result is posted, no error is
      // raised, and the parent waits forever (docs/repros/B15).
      //
      // Cooperative mode shares one realm, so this is a trade: while a
      // file-based worker is alive the main thread also sees a non-null
      // parentPort. That is strictly better than the alternative — a child
      // that cannot answer at all — and `isMainThread` (the flag Node code
      // actually branches on for thread identity) stays correct.
      activeChildPorts++;
      const releaseChildView = () => {
        if (--activeChildPorts > 0) return;
        wt.parentPort = saved.parentPort;
        wt.workerData = saved.workerData;
        /*
         * P30a: env gets the SAME treatment as parentPort, for the same B15
         * reason one variable over. Restoring it right after the sync eval was
         * correct while bodies ran synchronously inside the eval window;
         * async-module propagation defers a restructured body to a microtask,
         * which then read `process.env.SVELTEKIT_FORK` as undefined — kit's
         * forked() skipped its child branch, never posted 'ready', and the
         * parent awaited forever. The sveltekit build froze at
         * `eval …/postbuild/analyse.js`, deterministically, two runs straight.
         */
        if (proc && opts.env) proc.env = savedEnv;
      };
      const port = opts.port as { on?: (ev: string, fn: () => void) => void } | undefined;
      if (port && typeof port.on === 'function') {
        try { port.on('close', releaseChildView); } catch { /* best effort */ }
      }
    }
  };
}
