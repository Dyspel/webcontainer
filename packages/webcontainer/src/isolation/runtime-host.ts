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
  SetPreviewScriptPayload,
  FsWatchPayload,
  FsUnwatchPayload,
  PersistWritePayload,
  HttpDispatchPayload,
  SpawnPayload,
  SpawnStdinPayload,
  SpawnKillPayload,
  SpawnResizePayload,
  FsReadPayload,
  FsWritePayload,
  FsOpPayload,
  FsDirEntPayload,
  FsRenamePayload,
  ExportPayload,
  ForkPayload,
  OutboundFetchResult,
  WsOpenPayload,
  ExecPayload,
  PreviewFetchPayload,
  PreviewFetchReply,
} from './wire.js';
import { previewInitFromWire } from '../preview-fetch.js';
import { createIncomingRequestHandler } from '../webcontainer.js';
import type { WebContainer } from '../webcontainer.js';
import type { KernelWasm } from '../kernel-bridge.js';
import type { BufferEncoding, ExecResult, IFSWatcher, PreviewScriptOptions, SnapshotOptions, WebContainerProcess } from '../types.js';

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
/** The guest end of an upgraded socket (NetworkBridge.dispatchUpgrade). */
interface UpgradePeerLike {
  send(data: string | Uint8Array): void;
  close(): void;
  onMessage(cb: (data: string | Uint8Array) => void): void;
  onClose(cb: () => void): void;
}

export async function startRuntimeHost(container: WebContainer, channelPort?: PortLike): Promise<void> {
  // The boot container is served on the port the iframe bootstrap stashed;
  // a fork (RPC.Fork) on a port of its own.
  const port = channelPort ?? (globalThis as unknown as Window).__webcontainerPort;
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
    const { path, data, isBinary, encoding } = p as FsWritePayload;
    if (isBinary) await container.fs.writeFile(path, base64ToBytes(data));
    else await container.fs.writeFile(path, data, encoding ? { encoding: encoding as BufferEncoding } : undefined);
  });

  rpc.handle(RPC.FsReaddir, async (p) => {
    const { path, withFileTypes } = p as FsOpPayload;
    if (withFileTypes) {
      const entries = await container.fs.readdir(path, { withFileTypes: true });
      return entries.map((e): FsDirEntPayload => ({
        name: e.name,
        isFile: e.isFile(),
        isDirectory: e.isDirectory(),
      }));
    }
    return await container.fs.readdir(path);
  });

  rpc.handle(RPC.FsMkdir, async (p) => {
    const { path, recursive } = p as FsOpPayload;
    if (recursive) return await container.fs.mkdir(path, { recursive: true });
    await container.fs.mkdir(path);
  });

  rpc.handle(RPC.FsRm, async (p) => {
    const { path, recursive, force } = p as FsOpPayload;
    await container.fs.rm(path, { recursive: recursive ?? false, force: force ?? false });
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
    const { path, format, includes, excludes } = p as ExportPayload;
    const options = format || includes || excludes ? { format, includes, excludes } : undefined;
    return await container.export(path, options);
  });

  // ---- spawn + process lifecycle --------------------------------------

  rpc.handle(RPC.Spawn, async (p) => {
    const { id, command, args, cwd, env, terminal, output } = p as SpawnPayload;
    const proc = await container.spawn(command, args, {
      cwd,
      env,
      terminal,
      output,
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

  // ---- exec: run next to the kernel, answer with the ExecResult --------
  // Each run gets a guest-side AbortSignal, so the host can stop it (its
  // own AbortSignal, or the handle of a process exec({ waitForPort }) left
  // running). A left-running process's final result follows as an event.
  const execAborts = new Map<number, AbortController>();
  rpc.handle(RPC.Exec, async (p) => {
    const { id, command, args, options } = p as ExecPayload;
    const abort = new AbortController();
    execAborts.set(id, abort);
    const opts = { ...options, signal: abort.signal };
    let result: ExecResult;
    try {
      result = args === undefined
        ? await container.exec(command, opts)
        : await container.exec(command, args, opts);
    } catch (err) {
      execAborts.delete(id);
      throw err;
    }
    const handle = result.process;
    if (handle) {
      void handle.result.then((final) => {
        execAborts.delete(id);
        rpc.emit(EVT.ExecDone, { id, result: { ...final } });
      });
    } else {
      execAborts.delete(id);
    }
    // Spread: own enumerable fields only, so the handle stays behind.
    return { ...result };
  });
  rpc.handle(RPC.ExecKill, async (p) => {
    execAborts.get((p as { id: number }).id)?.abort();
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

  // ---- preview script --------------------------------------------------

  rpc.handle(RPC.SetPreviewScript, async (p) => {
    const { src, options } = p as SetPreviewScriptPayload;
    await container.setPreviewScript(src, options as PreviewScriptOptions | undefined);
  });

  // ---- fs.watch: forward REAL VFS events -------------------------------
  // The guest-side container.fs.watch is the kernel-backed implementation
  // (notifyWatchers fires on actual VFS mutations), so every event the
  // host receives is a real filesystem event — no polling anywhere.

  const watchers = new Map<number, IFSWatcher>();
  rpc.handle(RPC.FsWatch, async (p) => {
    const { id, path, recursive } = p as FsWatchPayload;
    const watcher = container.fs.watch(
      path,
      { recursive: recursive ?? false },
      (eventType, filename) => {
        rpc.emit(EVT.FsWatch, {
          id,
          eventType,
          filename:
            typeof filename === 'string'
              ? filename
              : new TextDecoder().decode(filename as Uint8Array),
        });
      }
    );
    watchers.set(id, watcher);
  });
  rpc.handle(RPC.FsUnwatch, async (p) => {
    const { id } = p as FsUnwatchPayload;
    watchers.get(id)?.close();
    watchers.delete(id);
  });

  // ---- persistence state access ---------------------------------------
  // Storage itself lives in the HOST origin (the sandbox has no storage
  // APIs); the guest only serves VFS state.

  rpc.handle(RPC.PersistExport, async () => container.exportVfsState());
  rpc.handle(RPC.PersistImport, async (p) => {
    container.importVfsState((p as { json: string }).json);
  });
  rpc.handle(RPC.PersistReadFile, async (p) => {
    const { path } = p as { path: string };
    const data = (await container.fs.readFile(path)) as Uint8Array;
    return bytesToBase64(data);
  });
  rpc.handle(RPC.PersistWriteFile, async (p) => {
    const { path, data } = p as PersistWritePayload;
    await container.fs.writeFile(path, base64ToBytes(data));
  });

  // ---- HTTP dispatch: the host page's Service Worker pumps captured
  // requests here; serving semantics are BYTE-IDENTICAL to same-realm
  // because it's the same createIncomingRequestHandler around this
  // container (preview-script injection included).

  const httpHandler = createIncomingRequestHandler(
    (container as unknown as { kernel: KernelWasm }).kernel,
    container
  );
  rpc.handle(RPC.HttpDispatch, async (p) => httpHandler(p as HttpDispatchPayload));

  // ---- WebSocket upgrades from preview pages. The host's Service Worker
  // bridge hands them over (IsolatedWebContainer.initServiceWorker); they
  // reach the guest's server through the same bridge dispatch same-realm
  // uses, and frames travel over this channel in both directions.
  const wsPeers = new Map<number, UpgradePeerLike>();
  const netBridge = (container as unknown as { _bridge: { dispatchUpgrade(req: unknown): UpgradePeerLike | null } })._bridge;
  rpc.handle(RPC.WsOpen, async (p) => {
    const { wsId, url, port, headers } = p as WsOpenPayload;
    const peer = netBridge.dispatchUpgrade({ id: wsId, method: 'GET', url, headers, port });
    if (!peer) return { ok: false };
    wsPeers.set(wsId, peer);
    peer.onMessage((data) => rpc.emit(EVT.WsMessage, { wsId, data }));
    peer.onClose(() => {
      if (wsPeers.delete(wsId)) rpc.emit(EVT.WsClose, { wsId });
    });
    return { ok: true };
  });
  rpc.handle(RPC.WsSend, async (p) => {
    const { wsId, data } = p as { wsId: number; data: string | Uint8Array };
    wsPeers.get(wsId)?.send(data);
  });
  rpc.handle(RPC.WsClose, async (p) => {
    const { wsId } = p as { wsId: number };
    const peer = wsPeers.get(wsId);
    wsPeers.delete(wsId);
    peer?.close();
  });

  // Outbound relay. The sandboxed guest is an opaque origin, so a request to
  // an external API is a cross-origin fetch it can almost never read. When the
  // HOST has a relay installed it flips this on, and our node:http/https
  // builtins (worker/builtins/http.ts) route external URLs through the global
  // below instead of calling fetch() directly. Loopback traffic never gets
  // here — it stays on the in-container bridge.
  rpc.handle(RPC.SetOutboundRelay, async (p) => {
    const enabled = !!(p as { enabled?: boolean })?.enabled;
    const g = globalThis as { __wc_outboundFetch?: unknown };
    if (!enabled) { delete g.__wc_outboundFetch; return { ok: true }; }
    g.__wc_outboundFetch = async (req: {
      url: string; method: string; headers: Record<string, string>; body?: Uint8Array;
    }) => {
      const res = (await rpc.send(RPC.OutboundFetch, {
        url: req.url,
        method: req.method,
        headers: req.headers,
        bodyB64: req.body && req.body.length > 0 ? bytesToBase64(req.body) : undefined,
      })) as OutboundFetchResult;
      return {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
        body: res.bodyB64 ? base64ToBytes(res.bodyB64) : new Uint8Array(0),
      };
    };
    return { ok: true };
  });

  rpc.handle(RPC.Info, async () => ({ workdir: container.workdir }));

  // ---- checkpoints and forks -------------------------------------------
  // Results are plain JSON, so they cross as they are.

  rpc.handle(RPC.Snapshot, async (p) => container.snapshot(p as SnapshotOptions | undefined));
  rpc.handle(RPC.SnapshotRestore, async (p) => container.restore((p as { id: string }).id));
  rpc.handle(RPC.SnapshotList, async () => container.listSnapshots());
  rpc.handle(RPC.SnapshotDelete, async (p) => container.deleteSnapshot((p as { id: string }).id));
  rpc.handle(RPC.SnapshotDiff, async (p) => {
    const { id, path } = p as { id: string; path?: string };
    return container.diff(id, path === undefined ? undefined : { path });
  });
  rpc.handle(RPC.Fork, async (p) => {
    const { port: forkPort, from } = p as ForkPayload;
    const child = await container.fork(from === undefined ? undefined : { from });
    // Not awaited: the host completes the handshake on its end of the port
    // only after this reply arrives.
    void startRuntimeHost(child, forkPort as unknown as PortLike).catch(() => {
      void child.teardown();
    });
  });

  // fetchPreview(): straight into this container's network bridge. Errors
  // are answered with their code (see PreviewFetchReply).
  rpc.handle(RPC.PreviewFetch, async (p): Promise<PreviewFetchReply> => {
    const { port, path, init } = p as PreviewFetchPayload;
    try {
      return { ok: true, result: await container.fetchPreview(port, path, previewInitFromWire(init)) };
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown };
      return {
        ok: false,
        error: {
          code: typeof e?.code === 'string' ? e.code : 'ERR_PREVIEW_CAPTURE',
          message: typeof e?.message === 'string' ? e.message : String(err),
          ...(typeof port === 'number' ? { port } : {}),
        },
      };
    }
  });

  // ---- teardown --------------------------------------------------------

  rpc.handle(RPC.Teardown, async () => {
    for (const proc of processes.values()) {
      try { proc.kill(); } catch { /* already dead */ }
    }
    processes.clear();
    for (const abort of execAborts.values()) abort.abort();
    execAborts.clear();
    for (const w of watchers.values()) {
      try { w.close(); } catch { /* already closed */ }
    }
    watchers.clear();
    await container.teardown();
    // Close the channel only after this handler's reply has been posted.
    // Closing it here, inside the handler, dropped the reply and left the
    // host's teardown() waiting forever.
    setTimeout(() => rpc.close(), 0);
  });

  // ---- forward container events to host -------------------------------

  container.on('server-ready', (port, url) => {
    rpc.emit(EVT.ServerReady, { port, url });
  });
  container.on('port', (port, state, url) => {
    rpc.emit(EVT.Port, { port, state, url });
  });
  container.on('xdg-open', (text) => {
    rpc.emit(EVT.XdgOpen, { text });
  });
  container.on('code', (type, event) => {
    rpc.emit(EVT.Code, { type, event });
  });
  container.on('error', (error) => {
    rpc.emit(EVT.Error, { message: error.message });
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
