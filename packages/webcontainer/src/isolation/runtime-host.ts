/**
 * Runtime-host: the guest-side counterpart to IsolatedWebContainer.
 *
 * This module runs INSIDE the sandboxed iframe. It:
 *   1. Picks up the MessagePort stashed at `window.__webcontainerPort` by
 *      the iframe bootstrap.
 *   2. Negotiates the RPC handshake.
 *   3. Instantiates a real WebContainer (the same class the host would
 *      have used directly) — all WASM loading, VFS, and process state
 *      now live in the iframe's opaque origin.
 *   4. Exposes the wire contract (see ./wire.ts) over the RPC.
 *
 * Because the guest runtime is identical to the in-process runtime, a
 * call like `container.fs.readFile('…')` behaves exactly the same; only
 * the location of the WASM kernel and the JS realm changes.
 */

import { Rpc, negotiate } from './rpc.js';
import type { PortLike } from './rpc.js';
import { RPC, EVT } from './wire.js';
import type {
  MountPayload,
  SpawnPayload,
  SpawnStdinPayload,
  SpawnKillPayload,
  SpawnResizePayload,
  FsReadPayload,
  FsWritePayload,
  FsOpPayload,
  FsRenamePayload,
  ExportPayload,
} from './wire.js';
import type { WebContainer } from '../webcontainer.js';
import type { BufferEncoding, WebContainerProcess } from '../types.js';

declare global {
  interface Window {
    __webcontainerPort?: MessagePort;
    /** Set by tests / bootstraps to inject a WebContainer factory. */
    __webcontainerBoot?: (container: WebContainer) => Promise<void>;
  }
}

/**
 * Entry point. The iframe bootstrap evals this after stashing the port at
 * window.__webcontainerPort and window.__webcontainerBootContainer.
 *
 * The container factory is injected (not imported) so the guest bundle
 * doesn't pull in the full WebContainer source graph if the host never
 * uses isolation — it's fed in at bootstrap time from the already-loaded
 * host module.
 */
export async function startRuntimeHost(container: WebContainer): Promise<void> {
  const port = (globalThis as unknown as Window).__webcontainerPort;
  if (!port) throw new Error('runtime-host: window.__webcontainerPort is missing');

  await negotiate(port as unknown as PortLike, { initiate: false });
  const rpc = new Rpc(port as unknown as PortLike);

  // Track spawned processes by their host-assigned id so subsequent
  // stdin/kill/resize calls can target them.
  const processes = new Map<number, WebContainerProcess>();

  // ---- fs surface ------------------------------------------------------

  rpc.handle(RPC.FsReadFile, async (p) => {
    const { path, encoding } = p as FsReadPayload;
    const data = encoding
      ? await container.fs.readFile(path, encoding as BufferEncoding)
      : await container.fs.readFile(path);
    if (typeof data === 'string') return { isBinary: false, data };
    // Transfer raw bytes as a base64 string so the envelope is structured-clonable
    // without worrying about shared-buffer attachment semantics.
    return { isBinary: true, data: bytesToBase64(data) };
  });

  rpc.handle(RPC.FsWriteFile, async (p) => {
    const { path, data, isBinary } = p as FsWritePayload;
    const payload = isBinary ? base64ToBytes(data) : data;
    await container.fs.writeFile(path, payload);
  });

  rpc.handle(RPC.FsReaddir, async (p) => {
    const { path } = p as FsOpPayload;
    return await container.fs.readdir(path);
  });

  rpc.handle(RPC.FsMkdir, async (p) => {
    const { path, recursive } = p as FsOpPayload;
    if (recursive) await container.fs.mkdir(path, { recursive: true });
    else await container.fs.mkdir(path);
  });

  rpc.handle(RPC.FsRm, async (p) => {
    const { path, recursive } = p as FsOpPayload;
    await container.fs.rm(path, { recursive: recursive ?? false });
  });

  rpc.handle(RPC.FsRename, async (p) => {
    const { oldPath, newPath } = p as FsRenamePayload;
    await container.fs.rename(oldPath, newPath);
  });

  rpc.handle(RPC.FsExists, async (p) => {
    const { path } = p as FsOpPayload;
    // FileSystemAPI doesn't expose exists() publicly — use access() + try/catch.
    try {
      await (container.fs as unknown as { access?: (p: string) => Promise<void> })
        .access?.(path);
      return true;
    } catch {
      return false;
    }
  });

  // ---- mount / export --------------------------------------------------

  rpc.handle(RPC.Mount, async (p) => {
    const { treeJson, mountPoint } = p as MountPayload;
    const tree = JSON.parse(treeJson);
    await container.mount(tree, mountPoint ? { mountPoint } : undefined);
  });

  rpc.handle(RPC.Export, async (p) => {
    const { path, format } = p as ExportPayload;
    return await container.export(path, format ? { format } : undefined);
  });

  // ---- spawn + process lifecycle --------------------------------------

  rpc.handle(RPC.Spawn, async (p) => {
    const { id, command, args, cwd, env, terminal } = p as SpawnPayload;
    const proc = await container.spawn(command, args, {
      cwd,
      env,
      terminal,
    });
    processes.set(id, proc);

    // Pump stdout back as events. Await in a separate task so spawn returns
    // promptly to the host.
    void (async () => {
      const reader = proc.output.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) rpc.emit(EVT.SpawnOutput, { id, chunk: value });
        }
      } catch { /* stream closed */ }
      finally { reader.releaseLock(); }
    })();

    void proc.exit.then((code) => {
      rpc.emit(EVT.SpawnExit, { id, code });
      processes.delete(id);
    });
  });

  rpc.handle(RPC.SpawnStdin, async (p) => {
    const { id, data } = p as SpawnStdinPayload;
    const proc = processes.get(id);
    if (!proc) return;
    const writer = proc.input.getWriter();
    try { await writer.write(data); } finally { writer.releaseLock(); }
  });

  rpc.handle(RPC.SpawnKill, async (p) => {
    const { id } = p as SpawnKillPayload;
    processes.get(id)?.kill();
  });

  rpc.handle(RPC.SpawnResize, async (p) => {
    const { id, cols, rows } = p as SpawnResizePayload;
    processes.get(id)?.resize({ cols, rows });
  });

  // ---- teardown --------------------------------------------------------

  rpc.handle(RPC.Teardown, async () => {
    for (const proc of processes.values()) {
      try { proc.kill(); } catch { /* already dead */ }
    }
    processes.clear();
    await container.teardown();
    rpc.close();
  });

  // ---- forward container events to host -------------------------------

  container.on('server-ready', (port, url) => {
    rpc.emit(EVT.ServerReady, { port, url });
  });
  container.on('port', (port, state, url) => {
    rpc.emit(EVT.Port, { port, state, url });
  });
}

// Base64 helpers — structured clone can transfer ArrayBuffers, but we prefer
// a string payload so the wire format stays simple and debuggable.
function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
