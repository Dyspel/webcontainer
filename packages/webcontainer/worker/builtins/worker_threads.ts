/**
 * Node.js `worker_threads` built-in.
 *
 * # Two execution modes
 *
 * **Real-thread mode (Phase 6, eval-only).** When the runtime registers
 * a `RealWorkerSpawner` and the guest constructs a Worker with
 * `{ eval: true }`, the source runs on a real OS thread:
 *   - In a browser, via `new Worker(blobURL)` (requires
 *     cross-origin-isolation; see `docs/COOP-COEP.md`).
 *   - In Node-hosted tests, via `node:worker_threads`.
 * In this mode SAB transfer, cross-thread `Atomics.wait`/`notify`, and
 * non-blocking CPU offload all work as in stock Node.
 *
 * **Cooperative emulation (legacy fallback).** When no spawner is
 * registered, or the Worker is constructed with a filename (not eval),
 * the source runs on the SAME event loop as the caller. CPU-bound work
 * inside WILL block the main thread. This is the original compatibility
 * shim, kept for filename-mode workers that need the parent's VFS view
 * (and for headerless deployments that can't get SAB).
 *
 * Filename-mode workers stay on the cooperative path because they
 * frequently `require()` other VFS-resident modules; we don't replicate
 * the parent's module system inside the real Worker yet.
 *
 * # API surface (Node-compatible)
 *   - new Worker(filename | source, { workerData, eval })
 *   - parentPort.postMessage / .on('message')
 *   - terminate(), 'exit' / 'error' / 'online' events
 *   - MessageChannel / MessagePort
 *   - isMainThread, threadId, workerData
 *
 * # Architectural notes
 *
 * The kernel + module pipeline still live on the main thread. A
 * real-thread Worker has no access to `require('fs')` etc. — it has
 * `parentPort`, `workerData`, `threadId`, and the standard JS runtime.
 * Guest code that needs Node builtins inside a Worker must either
 * (a) stay in cooperative mode (filename-based) or (b) carry its own
 * pure-JS implementation. The canonical real-thread use case is
 * "give the worker an SAB and let it run an Atomics loop", which is
 * exactly what this delivers.
 */

import { EventEmitter } from './events.js';
import { asyncContextRunner } from './async_hooks.js';
import type { RealWorkerHandle, RealWorkerSpawner } from '../real-worker-spawner.js';
import type { RealFileWorkerSpawner } from '../real-file-worker-browser.js';

/**
 * Minimal HandleTracker shape needed by Worker — kept structurally
 * compatible with `node-runtime.ts:HandleTracker` so the runtime can
 * pass `runtime` directly when constructing the module. We don't
 * import the full HandleTracker type to keep this file independently
 * loadable (it's exercised by tests that don't pull in node-runtime).
 */
interface WorkerHandleTracker {
  addHandle(h: object): void;
  removeHandle(h: object): void;
}

/**
 * Runtime hook for filename-based Worker spawn. Called by Worker's
 * constructor when `options.eval` is falsy. The runtime is responsible
 * for: (1) resolving the filename via the VFS, (2) reading its source,
 * (3) evaluating it with a `worker_threads` view whose parentPort /
 * workerData / isMainThread / threadId reflect this worker (not the
 * caller). The view swap must cover at least the synchronous top-level
 * evaluation — async callbacks that capture refs at require-time then
 * continue to work via the captured values.
 */
export type WorkerFileHook = (
  filename: string,
  opts: {
    workerData: unknown;
    port: EventEmitter & { postMessage: (v: unknown) => void; close: () => void };
    threadId: number;
    /**
     * `new Worker(file, { env })`. Visible as `process.env` for the child's
     * synchronous module body — the window in which real code reads it.
     * Dropping this silently strands any worker whose entry branches on an
     * env flag (SvelteKit's forked() is the canonical case: no flag means
     * no `ready` message and the parent awaits forever).
     */
    env?: Record<string, string>;
  },
) => void;

let threadCounter = 0;
let runtimeHook: WorkerFileHook | null = null;
let realWorkerSpawner: RealWorkerSpawner | null = null;
let realFileWorkerSpawner: RealFileWorkerSpawner | null = null;
let readWorkerFile: ((path: string) => string) | null = null;
/**
 * Per-realm handle tracker. The runtime sets this via
 * `createWorkerThreadsModule(runtime)` so the Worker class can pin
 * the script's lifetime while any Worker is still running. Module-
 * scoped (not per-Worker instance) because there's exactly one
 * runtime per realm.
 */
let handleTracker: WorkerHandleTracker | null = null;

/** Registered by the runtime after construction to wire filename-based
 *  Worker() into its evalModule pipeline. */
export function registerWorkerFileHook(hook: WorkerFileHook): void {
  runtimeHook = hook;
}

/**
 * Registered by the runtime to provide a real OS-thread spawner.
 * Pass `null` to disable real-thread mode (force cooperative for
 * every Worker — useful when the host page lacks COOP+COEP).
 */
export function registerRealWorkerSpawner(spawn: RealWorkerSpawner | null): void {
  realWorkerSpawner = spawn;
}

/**
 * Registered by the runtime when file-mode Workers can run on real threads
 * (worker/real-file-worker-browser.ts). Used only while
 * {@link realFileWorkerWanted}. `readFile` reads the worker's source to tell.
 */
export function registerRealFileWorkerSpawner(spawn: RealFileWorkerSpawner | null, readFile?: (path: string) => string): void {
  realFileWorkerSpawner = spawn;
  readWorkerFile = readFile ?? null;
}

/**
 * A wasm addon's pool thread: napi-rs's wasi-worker.mjs, or any worker built
 * on emnapi. It blocks in `Atomics.wait`, so it cannot run cooperatively on
 * the page's main thread at all.
 */
export function isWasmThreadWorker(source: string): boolean {
  return /['"]@(?:napi-rs\/wasm-runtime|emnapi\/(?:core|runtime|wasi-threads)|tybys\/wasm-util)\b/.test(source);
}

/**
 * Whether a file-mode Worker gets a real thread. `WC_REAL_FILE_WORKERS`, in
 * the guest env or on globalThis, decides for every worker when it is set.
 * Otherwise only wasm pool threads do: other workers may use what a real one
 * lacks (listening on a port, child processes).
 */
export function realFileWorkerWanted(env: Record<string, string | undefined> | undefined, readSource: () => string): boolean {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  for (const v of [
    (globalThis as { WC_REAL_FILE_WORKERS?: unknown }).WC_REAL_FILE_WORKERS,
    env?.WC_REAL_FILE_WORKERS,
    proc?.env?.WC_REAL_FILE_WORKERS,
  ]) {
    if (v === undefined || v === '') continue;
    return v === true || /^(1|true|on)$/i.test(String(v));
  }
  try { return isWasmThreadWorker(readSource()); } catch { return false; }
}

/** Node accepts a path, a file: URL string, or a URL; relative paths are cwd-relative. */
function workerEntryPath(source: unknown, cwd: string): string {
  const s = typeof source === 'string' ? source : String((source as { href?: string })?.href ?? source);
  if (s.startsWith('file://')) return decodeURIComponent(new URL(s).pathname);
  if (s.startsWith('/')) return s;
  const parts = (cwd.replace(/\/+$/, '') + '/' + s).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') out.pop(); else out.push(p);
  }
  return '/' + out.join('/');
}

/** Test helper — returns true when eval-mode workers will land on a
 *  real OS thread. */
export function realWorkerEnabled(): boolean {
  return realWorkerSpawner !== null;
}

/**
 * Phase 12 — accessor used by child_process.ts's fork() to route
 * through the real-worker spawner when one is registered. Returns
 * null when callers should take the cooperative path.
 */
export function getRealWorkerSpawnerForFork(): RealWorkerSpawner | null {
  return realWorkerSpawner;
}

/** A MessagePort that dispatches to a paired partner via microtasks. */
class EmulatedPort extends EventEmitter {
  partner: EmulatedPort | null = null;
  private closed = false;
  private started = false;
  private queued: unknown[] = [];
  /** Node's on('message') auto-starts the port. */
  private hasMessageListener = false;

  postMessage(value: unknown, _transferList?: unknown[]): void {
    if (this.closed || !this.partner) return;
    const target = this.partner;
    queueMicrotask(() => {
      if (target.closed) return;
      // Swallow ProcessExitError so it doesn't leak out of the
      // microtask as an uncaught exception. When a guest 'message'
      // handler calls process.exit, the throw unwinds the handler
      // but the microtask has no parent catch. The runtime records
      // the exit via its onExit hook; we just stop propagation.
      try {
        if (target.started || target.hasMessageListener) {
          target.emit('message', value);
        } else {
          target.queued.push(value);
        }
      } catch (err) {
        if ((err as Error)?.name !== 'ProcessExitError') throw err;
      }
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const msg of this.queued) this.emit('message', msg);
    this.queued = [];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unref();
    this.emit('close');
    if (this.partner) {
      const p = this.partner;
      this.partner = null;
      if (!p.closed) queueMicrotask(() => p.close());
    }
  }

  /** The tracker of the runtime that called ref(); see refableMessageChannel. */
  private pinnedBy: WorkerHandleTracker | null = null;

  ref(): void {
    if (this.closed || this.pinnedBy || !handleTracker) return;
    this.pinnedBy = handleTracker;
    this.pinnedBy.addHandle(this);
  }

  unref(): void {
    this.pinnedBy?.removeHandle(this);
    this.pinnedBy = null;
  }

  override on(event: string, fn: (...args: unknown[]) => void): this {
    if (event === 'message') {
      this.hasMessageListener = true;
      this.start();
    }
    return super.on(event, fn);
  }
}

function createPair(): [EmulatedPort, EmulatedPort] {
  const a = new EmulatedPort();
  const b = new EmulatedPort();
  a.partner = b;
  b.partner = a;
  return [a, b];
}

class MessageChannel {
  readonly port1: EmulatedPort;
  readonly port2: EmulatedPort;
  constructor() {
    const [a, b] = createPair();
    this.port1 = a;
    this.port2 = b;
  }
}

/**
 * The global `MessageChannel` as guest modules see it: the host's own, with
 * `port.ref()` and `port.unref()` deciding whether the guest process stays
 * alive, as in Node.
 *
 * A browser's ports have no `ref`. emnapi refs one for as long as a wasm
 * addon has work on its pool threads, and skips the call when it is missing,
 * so a process whose only pending work was rolldown's looked idle and was
 * ended after the grace period: on a busy machine `vite` 8 "exited" with
 * code 0 before its server was listening, and its output was lost.
 */
export function refableMessageChannel(
  native: typeof globalThis.MessageChannel, tracker: WorkerHandleTracker,
): typeof globalThis.MessageChannel {
  type Port = MessagePort & { ref?(): void; unref?(): void };
  return new Proxy(native, {
    construct(target, args, newTarget) {
      const channel = Reflect.construct(target, args, newTarget) as globalThis.MessageChannel;
      const ports = [channel.port1, channel.port2] as Port[];
      const run = asyncContextRunner();
      if (run) for (const port of ports) runListenersIn(port, run);
      const unpin = ports.map((port) => {
        const own = { ref: port.ref, unref: port.unref, close: port.close };
        let pinned = false;
        let closed = false;
        const drop = () => { if (pinned) { pinned = false; tracker.removeHandle(port); } };
        const define = (name: string, value: () => void) =>
          Object.defineProperty(port, name, { value, writable: true, configurable: true, enumerable: false });
        define('ref', () => {
          own.ref?.call(port);
          if (!pinned && !closed) { pinned = true; tracker.addHandle(port); }
        });
        define('unref', () => { own.unref?.call(port); drop(); });
        define('close', () => { own.close.call(port); for (const u of unpin) u(); });
        return () => { closed = true; drop(); };
      });
      return channel;
    },
  });
}

/**
 * In Node a MessagePort's 'message' listeners run in the async context its
 * channel was created in (it is an async resource), whatever context posted
 * the message. A native port runs them in whatever store is current when the
 * event loop delivers it, which after run() has returned is none.
 */
function runListenersIn(port: MessagePort, run: (fn: Function, self: unknown, args: unknown[]) => unknown): void {
  let proto: object | null = Object.getPrototypeOf(port);
  let own: PropertyDescriptor | undefined;
  while (proto && !(own = Object.getOwnPropertyDescriptor(proto, 'onmessage'))) proto = Object.getPrototypeOf(proto);
  if (own?.set && own.get) {
    const { get, set } = own;
    let handler: unknown = null;
    Object.defineProperty(port, 'onmessage', {
      configurable: true, enumerable: true,
      get: () => (get.call(port) === null ? null : handler),
      set(value: unknown) {
        handler = typeof value === 'function' ? value : null;
        const fn = handler as Function | null;
        set.call(port, fn && function (this: unknown, event: unknown) { return run(fn, this, [event]); });
      },
    });
  }
  const wrappers = new WeakMap<Function, EventListener>();
  const add = port.addEventListener, remove = port.removeEventListener;
  const wrapped = (type: string, listener: unknown): unknown => {
    if (type !== 'message' && type !== 'messageerror') return listener;
    if (typeof listener !== 'function') return listener;
    let w = wrappers.get(listener);
    if (!w) {
      w = function (this: unknown, event: Event) { run(listener, this, [event]); };
      wrappers.set(listener, w);
    }
    return w;
  };
  Object.defineProperty(port, 'addEventListener', {
    configurable: true, writable: true, enumerable: false,
    value(this: MessagePort, type: string, listener: unknown, options?: unknown) {
      return add.call(this, type, wrapped(type, listener) as EventListener, options as AddEventListenerOptions);
    },
  });
  Object.defineProperty(port, 'removeEventListener', {
    configurable: true, writable: true, enumerable: false,
    value(this: MessagePort, type: string, listener: unknown, options?: unknown) {
      const w = typeof listener === 'function' ? wrappers.get(listener) ?? listener : listener;
      return remove.call(this, type, w as EventListener, options as EventListenerOptions);
    },
  });
}

interface WorkerOptions {
  workerData?: unknown;
  eval?: boolean;
  env?: Record<string, string>;
  argv?: unknown[];
  execArgv?: string[];
}

/**
 * A "worker" that runs its code in the SAME event loop as the caller —
 * there is no OS-level parallelism. Heavy synchronous work inside will
 * block the main thread. Use for message-driven coordination only.
 *
 * The user-supplied filename/code is evaluated with a local `parentPort`
 * / `workerData` / `isMainThread=false` module scope.
 */
class Worker extends EventEmitter {
  /** True once unref() released this worker's event-loop pin. */
  private unrefed = false;

  readonly threadId: number;
  private parentSide: EmulatedPort;
  private workerSide: EmulatedPort;
  private terminated = false;
  private exited = false;
  /** Marker used by the runtime's handle tracker to identify this
   *  Worker in logs. */
  readonly __kind = 'worker_threads.Worker';

  constructor(source: string, options: WorkerOptions = {}) {
    super();
    this.threadId = ++threadCounter;
    const [parentSide, workerSide] = createPair();
    this.parentSide = parentSide;
    this.workerSide = workerSide;

    // Register as an active handle so the runtime's exit-grace window
    // doesn't terminate the script while a Worker is still running.
    // Without this, a script that does `new Worker(...)` then returns
    // from top-level evaluation hits the 250ms grace timer before its
    // 'exit' handler fires for the Worker — see node-runtime.ts.
    if (handleTracker) handleTracker.addHandle(this);

    // Forward message events from the parent-facing port up to the Worker
    parentSide.on('message', (msg: unknown) => this.emit('message', msg));
    parentSide.on('close', () => {
      if (!this.exited) {
        this.exited = true;
        if (handleTracker) handleTracker.removeHandle(this);
        queueMicrotask(() => this.emit('exit', 0));
      }
    });

    // File mode on a real thread: its own realm and event loop,
    // the kernel shared over the sync bridge. Falls through to the
    // cooperative path when no spawner is registered.
    const proc = (globalThis as { process?: { env?: Record<string, string>; cwd?: () => string; execArgv?: string[] } }).process;
    const cwd = typeof proc?.cwd === 'function' ? proc.cwd() : '/';
    if (!options.eval && realFileWorkerSpawner
      && realFileWorkerWanted(options.env, () => readWorkerFile?.(workerEntryPath(source, cwd)) ?? '')) {
      let handle: RealWorkerHandle;
      try {
        handle = realFileWorkerSpawner({
          filename: workerEntryPath(source, cwd),
          workerData: options.workerData ?? null,
          threadId: this.threadId,
          env: { ...(proc?.env ?? {}), ...(options.env ?? {}) },
          argv: (options.argv ?? []).map(String),
          execArgv: options.execArgv ?? proc?.execArgv ?? [],
          cwd,
        });
      } catch (err) {
        this.failToStart(err);
        return;
      }
      this.attachRealHandle(handle);
      return;
    }

    // Phase 6 path: eval-mode + real spawner present → real OS thread.
    // We bypass the EmulatedPort pair entirely for the data channel
    // (kept around purely so terminate() and close events still work
    // for callers that grabbed a reference) and proxy messages to/from
    // the real worker handle.
    if (options.eval && realWorkerSpawner) {
      let realHandle: RealWorkerHandle;
      try {
        realHandle = realWorkerSpawner({
          source,
          workerData: options.workerData ?? null,
          threadId: this.threadId,
        });
      } catch (err) {
        // Spawner refused — this shouldn't normally happen, but we'd rather
        // report it than crash the parent.
        this.failToStart(err);
        return;
      }
      this.attachRealHandle(realHandle);
      return;
    }

    // Cooperative path: same event loop, runtime hook handles eval.
    queueMicrotask(() => {
      if (this.terminated) return;
      try {
        if (options.eval) {
          const fn = new Function(
            'parentPort', 'workerData', 'isMainThread', 'threadId',
            source
          );
          fn(workerSide, options.workerData ?? null, false, this.threadId);
        } else {
          if (!runtimeHook) {
            throw new Error(
              'worker_threads: filename-based workers require registerWorkerFileHook()',
            );
          }
          runtimeHook(source, {
            workerData: options.workerData ?? null,
            port: workerSide,
            threadId: this.threadId,
            env: options.env,
          });
        }
      } catch (err) {
        this.emit('error', err);
        this.exited = true;
        if (handleTracker) handleTracker.removeHandle(this);
        queueMicrotask(() => this.emit('exit', 1));
      }
    });
  }

  private failToStart(err: unknown): void {
    queueMicrotask(() => {
      this.emit('error', err);
      if (!this.exited) {
        this.exited = true;
        if (handleTracker) handleTracker.removeHandle(this);
        queueMicrotask(() => this.emit('exit', 1));
      }
    });
  }

  private attachRealHandle(realHandle: RealWorkerHandle): void {
    this.realHandle = realHandle;
    // Worker → parent: deliver as 'message' on the Worker EE.
    realHandle.on('message', (value: unknown) => {
      if (this.terminated) return;
      this.emit('message', value);
    });
    realHandle.on('error', (err: Error) => {
      this.emit('error', err);
    });
    realHandle.on('online', () => {
      this.emit('online');
    });
    realHandle.on('exit', (code: number) => {
      if (this.exited) return;
      this.exited = true;
      if (handleTracker) handleTracker.removeHandle(this);
      // Close the cooperative ports so any code path watching them
      // (e.g. a guest that did `w.parentSide.on('close', …)` via
      // some internal accessor) still wakes up.
      try { this.parentSide.close(); } catch { /* ignore */ }
      try { this.workerSide.close(); } catch { /* ignore */ }
      queueMicrotask(() => this.emit('exit', code));
    });
  }

  /** When non-null, this Worker is running on a real OS thread and
   *  postMessage/terminate route through the real handle rather than
   *  through the cooperative EmulatedPort pair. */
  private realHandle: RealWorkerHandle | null = null;

  postMessage(value: unknown, transferList?: unknown[]): void {
    if (this.realHandle) {
      this.realHandle.postMessage(value, transferList);
      return;
    }
    this.parentSide.postMessage(value, transferList);
  }

  terminate(): Promise<number> {
    if (this.terminated) return Promise.resolve(0);
    this.terminated = true;
    if (this.realHandle) {
      this.realHandle.terminate();
      // 'exit' will arrive via the realHandle.on('exit') wiring above,
      // which is where handleTracker.removeHandle gets called too.
      return Promise.resolve(1);
    }
    this.parentSide.close();
    this.workerSide.close();
    if (!this.exited) {
      this.exited = true;
      if (handleTracker) handleTracker.removeHandle(this);
      queueMicrotask(() => this.emit('exit', 1));
    }
    return Promise.resolve(1);
  }

  /**
   * Node semantics: an unref'd Worker no longer keeps the event loop alive.
   * These were no-ops while the Worker stayed pinned in the handle tracker,
   * so a process that had finished all its work could never exit.
   *
   * SvelteKit's postbuild is exactly that shape — it calls `worker.unref()`
   * after each forked step resolves. With unref inert, `analyse` and
   * `prerender` both completed and the build STILL hung with exit=null and no
   * adapter output (docs/repros/B15). Refcount so a later ref() re-pins.
   */
  unref(): void {
    if (this.unrefed) return;
    this.unrefed = true;
    if (handleTracker) handleTracker.removeHandle(this);
  }

  ref(): void {
    if (!this.unrefed) return;
    this.unrefed = false;
    if (handleTracker && !this.exited) handleTracker.addHandle(this);
  }
}

export function createWorkerThreadsModule(tracker?: WorkerHandleTracker) {
  // Tracker may be undefined when called from tests or older callers;
  // a null tracker means "no handle pinning" — the cooperative-fallback
  // mode that worked pre-Phase 6.
  handleTracker = tracker ?? null;
  return {
    isMainThread: true,
    parentPort: null as EmulatedPort | null,
    workerData: null as unknown,
    threadId: 0,
    Worker,
    MessageChannel,
    MessagePort: EmulatedPort,
    // Node exports these helpers too; keep them close to the real API
    moveMessagePortToContext: (port: EmulatedPort) => port,
    receiveMessageOnPort: (port: EmulatedPort) => {
      // Not exposing the internal queue; return undefined to mean "no message"
      void port;
      return undefined;
    },
    getEnvironmentData: (_key: unknown) => undefined,
    setEnvironmentData: (_key: unknown, _value: unknown) => {},
    SHARE_ENV: Symbol('nodejs.worker_threads.SHARE_ENV'),
    // Node ≥22.15/23: marks an object as not structured-cloneable so a later
    // postMessage of it throws DataCloneError instead of cloning. undici 8.9
    // destructures this at import time (lib/web/webidl/index.js:5) and assigns
    // it into webidl.util unconditionally; with the export absent the
    // destructure yielded undefined and CacheStorage's constructor died with
    // 'webidl.util.markAsUncloneable is not a function' (P13c/qwik, measured
    // 2026-07-31). A no-op keeps the import-time contract; our emulated ports
    // do not deep-clone via the structured-clone algorithm, so the marking has
    // nothing to influence.
    markAsUncloneable: (_obj: unknown) => {},
  };
}
