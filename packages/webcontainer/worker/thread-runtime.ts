/**
 * A `NodeRuntime` that runs ON a real thread (Web Worker, or a
 * `node:worker_threads` Worker on a Node host), for file-mode
 * `worker_threads`. Design: worker/real-file-workers.md.
 *
 * The thread owns its own realm and event loop, so module state, globals and
 * blocking are its own (a Rust thread parked in `memory.atomic.wait` is fine
 * here and fatal on the page's main thread). It shares only the kernel, reached
 * through a `KernelRpc` proxy that blocks on the sync bridge
 * (kernel-rpc-bridge.ts).
 *
 * Environment-neutral: the caller brings the transport — the port that becomes
 * the guest's `parentPort`, the kernel wake-up, and stdio sinks.
 */
import { EventEmitter } from './builtins/events.js';
import { createKernelRpcProxy } from './kernel-rpc-bridge.js';
import { executeScript } from './node-runtime.js';

/** Web-standard MessagePort surface (browser MessagePort; Node's too). */
export interface MessagePortLike {
  postMessage(value: unknown, transfer?: unknown[]): void;
  addEventListener(type: 'message', fn: (ev: { data: unknown }) => void): void;
  start?(): void;
  close(): void;
}

export interface ThreadInit {
  /** Absolute VFS path of the worker's entry file. */
  filename: string;
  argv: string[];
  execArgv: string[];
  env: Record<string, string>;
  cwd: string;
  workerData: unknown;
  threadId: number;
  kernel: { control: SharedArrayBuffer; data: SharedArrayBuffer; methods: string[] };
}

export interface ThreadIo {
  /** Becomes the guest's `parentPort`. */
  port: MessagePortLike;
  /** Tell the kernel owner a call is pending (it then serves it). */
  wakeKernel(): void;
  stdout(text: string): void;
  stderr(text: string): void;
}

/**
 * The guest's `parentPort`: Node's EventEmitter surface over a real port.
 * A port with a 'message' listener keeps the thread alive until it is closed
 * or unref'd, as in Node — this is what keeps an emnapi pool thread waiting
 * for work instead of exiting after its module body.
 */
export class ThreadParentPort extends EventEmitter {
  readonly __kind = 'worker_threads.parentPort';
  private refed = true;
  private pinned = false;
  private closed = false;
  private handles: { add(h: object): void; remove(h: object): void } | null = null;

  constructor(private readonly port: MessagePortLike) {
    super();
    port.addEventListener('message', (ev) => { this.emit('message', ev.data); });
    port.start?.();
    this.on('newListener', (event: unknown) => {
      if (event === 'message') queueMicrotask(() => this.syncPin());
    });
    this.on('removeListener', (event: unknown) => {
      if (event === 'message') queueMicrotask(() => this.syncPin());
    });
  }

  /** Called once the runtime exists. */
  attachHandles(handles: { add(h: object): void; remove(h: object): void }): void {
    this.handles = handles;
    this.syncPin();
  }

  private syncPin(): void {
    const want = !this.closed && this.refed && this.listenerCount('message') > 0;
    if (want === this.pinned || !this.handles) return;
    this.pinned = want;
    if (want) this.handles.add(this); else this.handles.remove(this);
  }

  postMessage(value: unknown, transferList?: unknown[]): void {
    if (this.closed) return;
    this.port.postMessage(value, transferList as never);
  }

  ref(): this { this.refed = true; this.syncPin(); return this; }
  unref(): this { this.refed = false; this.syncPin(); return this; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.syncPin();
    try { this.port.close(); } catch { /* already closed */ }
    queueMicrotask(() => this.emit('close'));
  }

  start(): void { /* already started */ }
}

/**
 * Node code assigns `globalThis.self` freely (napi-rs's wasi-worker.mjs does
 * `Object.assign(globalThis, { self: globalThis, ... })`). Node has no
 * `self`; a Web Worker's is a getter-only accessor (not [Replaceable] as on
 * Window), so that assignment threw in strict code and the worker never
 * installed its onmessage. Shadow it with a writable own property holding the
 * same value.
 */
export function makeGlobalSelfWritable(g: object = globalThis): void {
  let proto: object | null = g;
  while (proto) {
    const d = Object.getOwnPropertyDescriptor(proto, 'self');
    if (d) {
      if (d.get && !d.set) {
        try {
          Object.defineProperty(g, 'self', { value: d.get.call(g), writable: true, configurable: true, enumerable: true });
        } catch { /* non-configurable own accessor: leave it */ }
      }
      return;
    }
    proto = Object.getPrototypeOf(proto);
  }
}

/**
 * Run the worker's entry file to completion on this thread. Resolves with
 * the exit code once the module body has finished and nothing keeps the
 * loop alive (or `process.exit` was called).
 */
export async function runThreadRuntime(init: ThreadInit, io: ThreadIo): Promise<number> {
  const rpc = createKernelRpcProxy(
    { control: init.kernel.control, data: init.kernel.data },
    io.wakeKernel,
    init.kernel.methods,
  );
  makeGlobalSelfWritable();
  const parentPort = new ThreadParentPort(io.port);
  const result = await executeScript(rpc, init.filename, {
    cwd: init.cwd,
    env: init.env,
    argv: [init.filename, ...init.argv],
    execArgv: init.execArgv,
    onStdout: io.stdout,
    onStderr: io.stderr,
    thread: {
      parentPort,
      workerData: init.workerData,
      threadId: init.threadId,
      onHandles: (h) => parentPort.attachHandles(h),
    },
  });
  return result.exitCode;
}
