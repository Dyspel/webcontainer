/**
 * Node.js `worker_threads` built-in — **COOPERATIVE EMULATION, NOT TRUE PARALLELISM.**
 *
 * "Workers" created here run on the same event loop as the caller. CPU-bound
 * work inside a Worker WILL BLOCK the main thread. This is a compatibility
 * shim, not a performance primitive.
 *
 * True parallelism would require spawning a separate Web Worker with the full
 * WASM kernel loaded inside it. That's a significant architectural change —
 * the kernel is currently single-threaded main-thread-only.
 *
 * Works (API-compatible):
 *   - new Worker(filename | source, { workerData, eval })
 *   - parentPort.postMessage / .on('message')
 *   - terminate(), 'exit' / 'error' events
 *   - MessageChannel / MessagePort
 *   - isMainThread, threadId, workerData
 *
 * Does NOT work (architectural):
 *   - Parallel execution (cooperative only — CPU work blocks everyone)
 *   - SharedArrayBuffer transfer between threads (there's no second thread)
 *   - Atomics.wait / Atomics.notify cross-thread coordination
 *   - Blocking synchronous primitives from Node's worker APIs
 *
 * Use this for: message-driven coordination, workerData-based init, packages
 * that import `worker_threads` defensively.
 *
 * Do NOT use this for: offloading heavy computation, parallel pipelines,
 * anything that assumes two OS threads.
 */

import { EventEmitter } from './events.js';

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
  },
) => void;

let threadCounter = 0;
let runtimeHook: WorkerFileHook | null = null;

/** Registered by the runtime after construction to wire filename-based
 *  Worker() into its evalModule pipeline. */
export function registerWorkerFileHook(hook: WorkerFileHook): void {
  runtimeHook = hook;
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
    this.emit('close');
    if (this.partner) {
      const p = this.partner;
      this.partner = null;
      if (!p.closed) queueMicrotask(() => p.close());
    }
  }

  unref(): void {}
  ref(): void {}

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

interface WorkerOptions {
  workerData?: unknown;
  eval?: boolean;
  env?: Record<string, string>;
  argv?: unknown[];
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
  readonly threadId: number;
  private parentSide: EmulatedPort;
  private workerSide: EmulatedPort;
  private terminated = false;
  private exited = false;

  constructor(source: string, options: WorkerOptions = {}) {
    super();
    this.threadId = ++threadCounter;
    const [parentSide, workerSide] = createPair();
    this.parentSide = parentSide;
    this.workerSide = workerSide;

    // Forward message events from the parent-facing port up to the Worker
    parentSide.on('message', (msg: unknown) => this.emit('message', msg));
    parentSide.on('close', () => {
      if (!this.exited) {
        this.exited = true;
        queueMicrotask(() => this.emit('exit', 0));
      }
    });

    // Schedule execution. For eval=true we evaluate the source directly.
    // For filename mode we dispatch to the runtime hook (registered by
    // node-runtime) which handles VFS read + module eval + per-worker
    // worker_threads context swap.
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
          });
        }
      } catch (err) {
        this.emit('error', err);
        this.exited = true;
        queueMicrotask(() => this.emit('exit', 1));
      }
    });
  }

  postMessage(value: unknown): void {
    this.parentSide.postMessage(value);
  }

  terminate(): Promise<number> {
    if (this.terminated) return Promise.resolve(0);
    this.terminated = true;
    this.parentSide.close();
    this.workerSide.close();
    if (!this.exited) {
      this.exited = true;
      queueMicrotask(() => this.emit('exit', 1));
    }
    return Promise.resolve(1);
  }

  unref(): void {}
  ref(): void {}
}

export function createWorkerThreadsModule() {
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
  };
}
