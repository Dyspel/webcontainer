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

interface WorkerHookDeps {
  /** Read a UTF-8 source file from the runtime's VFS. */
  readSource(path: string): string;
  /** This runtime's worker_threads builtin (mutable for context swap). */
  workerThreadsBuiltin: Record<string, unknown>;
  /** Run the source as a CJS module under the runtime. */
  evalAsModule(source: string, filename: string, dirname: string): unknown;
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
    const source = deps.readSource(resolved);
    if (source === null) {
      throw new Error(`worker_threads: Cannot find file '${resolved}'`);
    }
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
      // Restore AFTER the synchronous eval returns. Guest async
      // callbacks that captured parentPort/workerData at module-top
      // time keep working via their closures; lazy accesses of
      // wt.isMainThread in post-eval callbacks correctly see the
      // main-thread view again.
      wt.isMainThread = saved.isMainThread;
      wt.parentPort = saved.parentPort;
      wt.workerData = saved.workerData;
      wt.threadId = saved.threadId;
      if (proc && opts.env) proc.env = savedEnv;
    }
  };
}
