/**
 * `KernelRpc` across a real thread boundary.
 *
 * A `NodeRuntime` reaches the container only through `KernelRpc`: 15
 * synchronous methods (`nodeResolve`, `fs*`). That makes the runtime movable
 * to another thread. The thread gets a proxy whose every method blocks on
 * the sync bridge, and the realm that owns the kernel answers it. This is the
 * channel for running file-mode `worker_threads` on real threads (see
 * worker/real-file-workers.md).
 *
 * Errors cross unchanged: the kernel throws bare strings (wasm-bindgen) or
 * Errors with a `code`, and the fs builtin derives Node's error shape from
 * that text, so the proxy re-throws exactly what the kernel threw rather
 * than the bridge's own wrapper.
 */
import type { KernelRpc } from './node-runtime.js';
import {
  callSync,
  serveSyncRequest,
  SYNC_FORMAT_BINARY,
  type SyncBridgeBuffers,
  type SyncRemoteError,
} from './sync-bridge.js';

/** Every method a proxy forwards. Optional ones are forwarded if the server has them. */
export const KERNEL_RPC_METHODS = [
  'nodeResolve',
  'fsReadFile',
  'fsReadFileUtf8',
  'fsWriteFile',
  'fsWriteFileStr',
  'fsExists',
  'fsMkdir',
  'fsReaddir',
  'fsReaddirWithTypes',
  'fsRm',
  'fsRename',
  'fsSymlink',
  'fsReadlink',
] as const;

type Method = typeof KERNEL_RPC_METHODS[number];
const ALLOWED = new Set<string>(KERNEL_RPC_METHODS);

interface Request { m: Method; a: unknown[] }

/**
 * Owner side: answer one pending proxy call, if any. Call it whenever the
 * other thread signals that it has blocked (its `notify`). Returns whether a
 * request was served.
 */
export function serveKernelRpc(buffers: SyncBridgeBuffers, rpc: KernelRpc): boolean {
  return serveSyncRequest(buffers, (raw) => {
    const { m, a } = raw as Request;
    if (!ALLOWED.has(m)) throw new Error(`kernel-rpc-bridge: unknown method ${String(m)}`);
    const fn = (rpc as unknown as Record<string, unknown>)[m];
    if (typeof fn !== 'function') throw new Error(`kernel-rpc-bridge: ${m} is not available`);
    // Wrapped so `undefined` (void methods) survives the JSON frame.
    return { v: (fn as (...x: unknown[]) => unknown).apply(rpc, a) };
  });
}

/**
 * The methods `rpc` actually implements, to hand to the other thread with
 * the buffers. fs feature-detects the optional ones (symlinks, typed
 * readdir) and falls back without them, so a proxy must not claim a method
 * the owner lacks.
 */
export function kernelRpcMethodsOf(rpc: KernelRpc): Method[] {
  const r = rpc as unknown as Record<string, unknown>;
  return KERNEL_RPC_METHODS.filter((m) => typeof r[m] === 'function');
}

function rethrow(err: unknown): never {
  const remote = (err as { remote?: SyncRemoteError } | null)?.remote;
  if (!remote) throw err;
  if (remote.thrown === 'string') throw remote.message;
  const e = new Error(remote.message) as Error & { code?: string };
  if (remote.code) e.code = remote.code;
  throw e;
}

/**
 * Thread side: a `KernelRpc` whose methods block until the owner answers.
 * `notify` must wake the owner (typically `parentPort.postMessage(...)`).
 * `methods` is the owner's {@link kernelRpcMethodsOf}.
 */
export function createKernelRpcProxy(
  buffers: SyncBridgeBuffers,
  notify: () => void,
  methods: readonly string[] = KERNEL_RPC_METHODS,
  timeoutMs = 60_000,
): KernelRpc {
  const call = (m: Method, a: unknown[]): unknown => {
    let reply: { v: unknown };
    try {
      reply = callSync(buffers, { m, a }, notify, timeoutMs, SYNC_FORMAT_BINARY) as { v: unknown };
    } catch (err) {
      rethrow(err);
    }
    return reply.v;
  };
  const proxy: Record<string, unknown> = {};
  for (const m of KERNEL_RPC_METHODS) {
    if (methods.includes(m)) proxy[m] = (...a: unknown[]) => call(m, a);
  }
  return proxy as unknown as KernelRpc;
}
