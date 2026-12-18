/**
 * Browser spawner for file-mode `worker_threads` on real threads.
 * Design: worker/real-file-workers.md.
 *
 * Each Worker is a Web Worker evaluating the runtime bundle in thread mode
 * (`runtime-entry.ts` exposes `runThreadRuntime` instead of booting a
 * container). That gives the thread the whole runtime — every builtin, the
 * module pipeline, `node:wasi` — in its own realm. The owner (this realm)
 * keeps the kernel and serves the thread's blocking KernelRpc calls whenever
 * the thread signals one.
 *
 * Channels: the worker's own global scope carries control traffic (ready,
 * kernel wake-ups, stdio, exit); a dedicated MessageChannel carries the
 * guest's parentPort traffic, so structured clone moves WebAssembly.Module
 * and shared WebAssembly.Memory exactly as Node's would.
 */
import type { KernelRpc } from './node-runtime.js';
import type { RealWorkerHandle } from './real-worker-spawner.js';
import { hostSupportsRealWorkers } from './real-worker-browser.js';
import { createSyncBridgeBuffers } from './sync-bridge.js';
import { serveKernelRpc, kernelRpcMethodsOf } from './kernel-rpc-bridge.js';
import { registerWaitPump } from './builtins/wasm-main-wait.js';

export interface RealFileWorkerArgs {
  /** Absolute VFS path of the entry file. */
  filename: string;
  workerData: unknown;
  threadId: number;
  env: Record<string, string>;
  argv: string[];
  execArgv: string[];
  cwd: string;
}

export type RealFileWorkerSpawner = (args: RealFileWorkerArgs) => RealWorkerHandle;

export interface FileWorkerOwner {
  rpc: KernelRpc;
  stdout(text: string): void;
  stderr(text: string): void;
}

/**
 * The runtime bundle's source, for the thread to evaluate. The isolated
 * iframe keeps the string it booted from; a same-realm page imports the
 * generated module (inside the guest bundle that import is stubbed to '').
 */
async function threadBootstrapSource(): Promise<string> {
  const stashed = (globalThis as { __webcontainerRuntimeSource?: unknown }).__webcontainerRuntimeSource;
  if (typeof stashed === 'string' && stashed.length > 0) return stashed;
  const mod = await import('../src/isolation/runtime-bundle.generated.js');
  if (!mod.RUNTIME_BUNDLE_SOURCE) throw new Error('real file worker: no runtime bundle source in this realm');
  return mod.RUNTIME_BUNDLE_SOURCE;
}

/**
 * Wraps the bundle. `post` is captured BEFORE the bundle runs: guest code in
 * the thread may replace `self.postMessage` (napi-rs's wasi-worker.mjs does),
 * and control traffic must not go through the guest's version.
 */
function wrapThreadSource(bundle: string): string {
  return `var __wcPost = self.postMessage.bind(self);
self.__wcThreadMode = true;
${bundle}
;(function () {
  var run = self.__wcRunThread;
  self.onmessage = function (e) {
    var d = e.data;
    if (!d || d.__wcThreadInit !== true) return;
    self.onmessage = null;
    if (typeof run !== 'function') { __wcPost({ __wcThread: 'crash', message: 'thread runtime missing from bundle' }); return; }
    run(d.init, {
      port: d.port,
      wakeKernel: function () { __wcPost({ __wcThread: 'rpc' }); },
      stdout: function (t) { __wcPost({ __wcThread: 'out', t: t }); },
      stderr: function (t) { __wcPost({ __wcThread: 'err', t: t }); },
    }).then(
      function (code) { __wcPost({ __wcThread: 'exit', code: code }); },
      function (err) { __wcPost({ __wcThread: 'crash', message: String((err && err.stack) || err) }); }
    );
  };
  __wcPost({ __wcThread: 'ready' });
})();
`;
}

export function createBrowserFileWorkerSpawner(owner: FileWorkerOwner): RealFileWorkerSpawner | null {
  if (!hostSupportsRealWorkers()) return null;
  // Bound now for the same reason as real-worker-browser.ts: guest code in
  // this realm may replace globalThis.Worker later.
  const NativeWorker = (globalThis as unknown as { Worker: typeof Worker }).Worker;
  const methods = kernelRpcMethodsOf(owner.rpc);

  let urlPromise: Promise<string> | null = null;
  const workerUrl = (): Promise<string> => {
    urlPromise ??= threadBootstrapSource().then((src) =>
      URL.createObjectURL(new Blob([wrapThreadSource(src)], { type: 'application/javascript' })));
    return urlPromise;
  };

  return function spawn(args: RealFileWorkerArgs): RealWorkerHandle {
    const listeners: Record<string, Array<(...a: unknown[]) => void>> = { message: [], error: [], exit: [], online: [] };
    const fire = (event: string, ...a: unknown[]) => {
      for (const fn of listeners[event].slice()) { try { fn(...a); } catch { /* listener threw */ } }
    };
    let exited = false;
    let terminated = false;
    let worker: Worker | null = null;
    const buffers = createSyncBridgeBuffers();
    const channel = new MessageChannel();
    channel.port1.onmessage = (ev) => fire('message', ev.data);

    // Wasm on this thread may wait for a lock whose holder is blocked on a
    // kernel call that only this thread can answer.
    const unregisterPump = buffers ? registerWaitPump(() => serveKernelRpc(buffers, owner.rpc)) : () => { /* no bridge */ };

    const fireExit = (code: number) => {
      if (exited) return;
      exited = true;
      unregisterPump();
      try { channel.port1.close(); } catch { /* closed */ }
      try { worker?.terminate(); } catch { /* gone */ }
      fire('exit', code);
    };
    const fail = (err: unknown) => {
      fire('error', err instanceof Error ? err : new Error(String(err)));
      fireExit(1);
    };

    if (!buffers) {
      queueMicrotask(() => fail(new Error('real file worker: SharedArrayBuffer unavailable')));
    } else {
      workerUrl().then((url) => {
        if (terminated) return;
        const w = new NativeWorker(url, { type: 'classic', name: `wc-thread-${args.threadId}` });
        worker = w;
        w.onmessage = (ev: MessageEvent) => {
          const d = ev.data as { __wcThread?: string; t?: string; code?: number; message?: string } | null;
          switch (d?.__wcThread) {
            case 'rpc':
              serveKernelRpc(buffers, owner.rpc);
              break;
            case 'ready':
              w.postMessage({
                __wcThreadInit: true,
                port: channel.port2,
                init: {
                  ...args,
                  kernel: { control: buffers.control, data: buffers.data, methods },
                },
              }, [channel.port2]);
              fire('online');
              break;
            case 'out': owner.stdout(d.t ?? ''); break;
            case 'err': owner.stderr(d.t ?? ''); break;
            case 'exit': fireExit(d.code ?? 0); break;
            case 'crash': fail(new Error(d.message)); break;
            default: break;
          }
        };
        w.onerror = (ev: ErrorEvent) => { ev.preventDefault?.(); fail(new Error(ev.message || 'real file worker failed to start')); };
      }, fail);
    }

    return {
      postMessage(value: unknown, transferList?: unknown[]) {
        if (exited) return;
        channel.port1.postMessage(value, (transferList ?? []) as Transferable[]);
      },
      terminate() {
        terminated = true;
        fireExit(1);
      },
      on(event: string, fn: (...a: never[]) => void) {
        listeners[event]?.push(fn as (...a: unknown[]) => void);
      },
    } as RealWorkerHandle;
  };
}
