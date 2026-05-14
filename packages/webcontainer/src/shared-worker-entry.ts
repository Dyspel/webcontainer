/**
 * SharedWorker entry — one kernel + WorkerManager shared across all
 * browser tabs in the same origin.
 *
 * Use case: a user opens their project in tab A, starts a dev
 * server, then opens tab B. Without sharing, tab B boots its own
 * fresh container — they collide on ports, double-mount the same
 * files, run two copies of vite. With SharedWorker, tab B attaches
 * to the same kernel and observes tab A's state.
 *
 * Architecture:
 *   - This module is the SharedWorker entry point. It exposes a
 *     `MessagePort`-based RPC interface.
 *   - Each tab opens a `new SharedWorker(this URL).port` and posts
 *     RPC messages. Replies route back to the originating port.
 *   - The kernel + WorkerManager are constructed lazily on the
 *     first connection. Subsequent connections share the same
 *     instances.
 *   - Output streams are fanned out: every connected port receives
 *     the same stdout/stderr deltas.
 *
 * Coverage scope:
 *   This file is the contract scaffolding — the runnable surface
 *   that demonstrates the shape works. The full real-browser
 *   integration (Service Worker handing pages to the right tab,
 *   broadcast channel for visual refresh, cross-tab process
 *   tracking) requires a real-browser harness which we don't have
 *   in this commit. Tests verify the RPC contract here under Node;
 *   the browser story is in docs/PARITY.md §SharedWorker.
 */

import type { KernelWasm } from './kernel-bridge.js';
import { WorkerManager } from './worker-manager.js';

/** Message types in the SharedWorker RPC. */
export type SharedWorkerMessage =
  | { type: 'hello'; tabId: string }
  | { type: 'spawn'; rpcId: number; command: string; args: string[]; cwd: string; env?: Record<string, string> }
  | { type: 'kill'; rpcId: number; pid: number; signal?: string }
  | { type: 'mount'; rpcId: number; treeJson: string; mountPoint?: string }
  | { type: 'fs-read-file'; rpcId: number; path: string }
  | { type: 'fs-write-file'; rpcId: number; path: string; contents: string };

/** Replies the worker sends back to a specific port. */
export type SharedWorkerReply =
  | { type: 'hello-ack'; tabId: string; tabCount: number; instanceId: string }
  | { type: 'rpc-result'; rpcId: number; ok: true; value: unknown }
  | { type: 'rpc-result'; rpcId: number; ok: false; error: string }
  | { type: 'output-chunk'; pid: number; data: string };

interface SharedWorkerState {
  kernel: KernelWasm | null;
  manager: WorkerManager | null;
  instanceId: string;
  connectedPorts: Set<MessagePort>;
  /** Per-port tab IDs for diagnostics. */
  tabIds: WeakMap<MessagePort, string>;
}

/**
 * Build a SharedWorker handler from an injected Kernel constructor.
 *
 * The constructor is parameterized so test code can inject a stub
 * kernel and exercise the RPC routing without booting WASM.
 */
export function createSharedWorkerHandler(KernelCtor: new (workdir: string) => KernelWasm): {
  onConnect: (port: MessagePort) => void;
  getState: () => Readonly<SharedWorkerState>;
} {
  const state: SharedWorkerState = {
    kernel: null,
    manager: null,
    instanceId: 'wc-' + Math.random().toString(36).slice(2, 10),
    connectedPorts: new Set(),
    tabIds: new WeakMap(),
  };

  function ensureKernel(): { kernel: KernelWasm; manager: WorkerManager } {
    if (!state.kernel || !state.manager) {
      state.kernel = new KernelCtor('shared-' + state.instanceId);
      state.manager = new WorkerManager(state.kernel);
    }
    return { kernel: state.kernel, manager: state.manager };
  }

  function broadcast(msg: SharedWorkerReply, except?: MessagePort): void {
    for (const port of state.connectedPorts) {
      if (port === except) continue;
      try { port.postMessage(msg); } catch { /* port closed */ }
    }
  }

  function reply(port: MessagePort, msg: SharedWorkerReply): void {
    try { port.postMessage(msg); } catch { /* port closed */ }
  }

  function handle(port: MessagePort, msg: SharedWorkerMessage): void {
    switch (msg.type) {
      case 'hello': {
        state.tabIds.set(port, msg.tabId);
        reply(port, {
          type: 'hello-ack',
          tabId: msg.tabId,
          tabCount: state.connectedPorts.size,
          instanceId: state.instanceId,
        });
        return;
      }
      case 'mount': {
        try {
          const { kernel } = ensureKernel();
          (kernel as unknown as { mount: (j: string, m?: string) => void }).mount(
            msg.treeJson,
            msg.mountPoint,
          );
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: true, value: null });
        } catch (e) {
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: false, error: String(e) });
        }
        return;
      }
      case 'fs-read-file': {
        try {
          const { kernel } = ensureKernel();
          const contents = kernel.fs_read_file_utf8(msg.path);
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: true, value: contents });
        } catch (e) {
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: false, error: String(e) });
        }
        return;
      }
      case 'fs-write-file': {
        try {
          const { kernel } = ensureKernel();
          kernel.fs_write_file_str(msg.path, msg.contents);
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: true, value: null });
          // Notify other tabs that a file changed; they may want to
          // invalidate caches / refresh views.
          broadcast({ type: 'output-chunk', pid: -1, data: `fs:write:${msg.path}\n` }, port);
        } catch (e) {
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: false, error: String(e) });
        }
        return;
      }
      case 'spawn': {
        try {
          const { manager } = ensureKernel();
          const proc = manager.spawn(msg.command, msg.args, msg.cwd, msg.env);
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: true, value: { pid: proc.getPid() } });
          // Fan-out: every connected port (including the one that
          // spawned) gets the stdout stream chunks. This is the
          // "tab A's terminal is mirrored in tab B" effect.
          (async () => {
            const reader = proc.output.getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) {
                  broadcast({ type: 'output-chunk', pid: proc.getPid(), data: value });
                }
              }
            } catch { /* stream closed */ }
          })();
        } catch (e) {
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: false, error: String(e) });
        }
        return;
      }
      case 'kill': {
        try {
          const { manager } = ensureKernel();
          manager.kill(msg.pid);
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: true, value: null });
        } catch (e) {
          reply(port, { type: 'rpc-result', rpcId: msg.rpcId, ok: false, error: String(e) });
        }
        return;
      }
    }
  }

  return {
    onConnect(port: MessagePort): void {
      state.connectedPorts.add(port);
      port.addEventListener('message', (ev: MessageEvent) => {
        handle(port, ev.data as SharedWorkerMessage);
      });
      port.start();
    },
    getState: () => state,
  };
}

/**
 * Browser-side entry. Real-browser host code does:
 *   const sw = new SharedWorker('/wc-shared-worker.js', { type: 'module' });
 *   sw.port.start();
 *   const client = makeSharedWorkerClient(sw.port);
 * Then SharedWorker's `connect` event in the worker calls
 * createSharedWorkerHandler(...).onConnect(event.ports[0]).
 *
 * Wire onconnect when running inside a real SharedWorker realm.
 * The kernel module is lazy-loaded so test environments don't pay
 * for WASM compilation when they only want the routing surface.
 */
export async function installSharedWorkerOnConnect(loadKernel: () => Promise<new (workdir: string) => KernelWasm>): Promise<void> {
  const g = globalThis as unknown as { onconnect?: ((ev: MessageEvent) => void) | null };
  const KernelCtor = await loadKernel();
  const handler = createSharedWorkerHandler(KernelCtor);
  g.onconnect = (ev: MessageEvent) => {
    const port = (ev as MessageEvent & { ports?: MessagePort[] }).ports?.[0];
    if (port) handler.onConnect(port);
  };
}
