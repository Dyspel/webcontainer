/**
 * IsolatedWebContainer — host-side proxy with the same public API as
 * WebContainer, but every operation is forwarded over a postMessage RPC
 * to a real WebContainer running inside a sandboxed iframe.
 *
 * For callers this should be nearly transparent: `boot()`, `mount()`,
 * `spawn()`, `fs.*`, and `on()` all work the same. The exceptions are
 * explicit: no synchronous access to the underlying kernel, and some
 * APIs that rely on host-only state (persistence backends) are not
 * forwarded — they throw a clear error on attempt.
 */

import { EventEmitter } from '../events.js';
import type { Rpc } from './rpc.js';
import { RPC, EVT } from './wire.js';
import type {
  FileSystemAPI,
  FileSystemTree,
  MountOptions,
  SpawnOptions,
  WebContainerProcess,
  ServerReadyListener,
  PortListener,
  CodeListener,
  ErrorListener,
  XdgOpenListener,
  PreviewMessageListener,
  PreviewScriptOptions,
  ExportOptions,
  BufferEncoding,
} from '../types.js';

export interface IsolatedHandle {
  rpc: Rpc;
  dispose(): void;
}

export class IsolatedWebContainer {
  readonly fs: FileSystemAPI;
  private rpc: Rpc;
  private handle: IsolatedHandle;
  private events = new EventEmitter();
  private tornDown = false;
  private nextSpawnId = 1;
  private spawnStreams = new Map<number, { push(chunk: string): void; close(): void; resolveExit: (code: number) => void }>();

  constructor(handle: IsolatedHandle) {
    this.handle = handle;
    this.rpc = handle.rpc;
    this.fs = this.buildFileSystemProxy();

    // Bridge guest → host events.
    this.rpc.on(EVT.SpawnOutput, (p) => {
      const { id, chunk } = p as { id: number; chunk: string };
      this.spawnStreams.get(id)?.push(chunk);
    });
    this.rpc.on(EVT.SpawnExit, (p) => {
      const { id, code } = p as { id: number; code: number };
      const entry = this.spawnStreams.get(id);
      if (entry) {
        entry.close();
        entry.resolveExit(code);
        this.spawnStreams.delete(id);
      }
    });
    this.rpc.on(EVT.ServerReady, (p) => {
      const { port, url } = p as { port: number; url: string };
      this.events.emit('server-ready', port, url);
    });
    this.rpc.on(EVT.Port, (p) => {
      const { port, state, url } = p as { port: number; state: 'open' | 'close'; url: string };
      this.events.emit('port', port, state, url);
    });
  }

  get workdir(): string {
    // The workdir lives in the guest; for the common case of deriving it
    // we expose a sensible default the host can immediately use. Callers
    // who need the authoritative guest workdir should inspect the first
    // 'server-ready' or call container.fs.readdir('/').
    return '/home/project';
  }

  // -- mount / export -----------------------------------------------------

  async mount(
    tree: FileSystemTree | Uint8Array | ArrayBuffer,
    options?: MountOptions
  ): Promise<void> {
    this.assertLive();
    let treeJson: string;
    if (tree instanceof Uint8Array || tree instanceof ArrayBuffer) {
      const bytes = tree instanceof ArrayBuffer ? new Uint8Array(tree) : tree;
      treeJson = new TextDecoder().decode(bytes);
    } else {
      treeJson = JSON.stringify(tree);
    }
    await this.rpc.send(RPC.Mount, { treeJson, mountPoint: options?.mountPoint });
  }

  async export(path?: string, options?: ExportOptions): Promise<string | Uint8Array> {
    this.assertLive();
    const result = await this.rpc.send<string | Uint8Array>(RPC.Export, {
      path, format: options?.format,
    });
    return result;
  }

  // -- spawn --------------------------------------------------------------

  async spawn(
    command: string,
    argsOrOptions?: string[] | SpawnOptions,
    maybeOptions?: SpawnOptions
  ): Promise<WebContainerProcess> {
    this.assertLive();
    const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
    const opts: SpawnOptions | undefined = Array.isArray(argsOrOptions) ? maybeOptions : argsOrOptions;

    const id = this.nextSpawnId++;
    const cwd = opts?.cwd ?? this.workdir;
    const env = opts?.env
      ? Object.fromEntries(Object.entries(opts.env).map(([k, v]) => [k, String(v)]))
      : undefined;

    // Build output/input streams bridged to the guest via RPC.
    let outPush!: (chunk: string) => void;
    let outClose!: () => void;
    const output = new ReadableStream<string>({
      start(controller) {
        outPush = (chunk) => controller.enqueue(chunk);
        outClose = () => { try { controller.close(); } catch { /* closed */ } };
      },
    });
    const input = new WritableStream<string>({
      write: async (chunk) => {
        await this.rpc.send(RPC.SpawnStdin, { id, data: chunk });
      },
    });

    let resolveExit!: (code: number) => void;
    const exit = new Promise<number>((r) => { resolveExit = r; });
    this.spawnStreams.set(id, { push: outPush, close: outClose, resolveExit });

    await this.rpc.send(RPC.Spawn, { id, command, args, cwd, env, terminal: opts?.terminal });

    // Cast: we attach `getPid` as an augmentation that the public
    // WebContainerProcess doesn't advertise. Inner callers that
    // know about it can narrow via an explicit cast.
    return {
      output,
      input,
      exit,
      kill: () => {
        void this.rpc.send(RPC.SpawnKill, { id }).catch(() => { /* already dead */ });
      },
      resize: ({ cols, rows }: { cols: number; rows: number }) => {
        void this.rpc.send(RPC.SpawnResize, { id, cols, rows }).catch(() => { /* stale */ });
      },
      getPid: () => id,
    } as unknown as WebContainerProcess;
  }

  // -- events -------------------------------------------------------------

  on(event: string, listener: (...args: unknown[]) => void): () => void {
    return this.events.on(event, listener);
  }

  // -- teardown -----------------------------------------------------------

  async teardown(): Promise<void> {
    if (this.tornDown) return;
    this.tornDown = true;
    try { await this.rpc.send(RPC.Teardown); } catch { /* already closing */ }
    this.handle.dispose();
  }

  // -- not forwarded: persistence, setPreviewScript, reloadPreview -------
  // These rely on host-page ownership of state (IndexedDB, iframe DOM).
  // Call out the limitation clearly rather than silently misbehaving.

  getPersistence(): never {
    throw new Error(
      'Persistence is not available in isolation mode: the guest origin ' +
      'cannot access host-page IndexedDB/OPFS. Export/import via ' +
      'container.export() / container.mount() instead.'
    );
  }

  setPreviewScript(_src: string, _options?: PreviewScriptOptions): never {
    throw new Error(
      'setPreviewScript is not available in isolation mode. Inject ' +
      'preview scripts at mount time via the FileSystemTree.'
    );
  }

  async reloadPreview(): Promise<void> {
    // Preview reload relies on same-origin messaging into iframes; the
    // sandboxed guest can't reach them. Fire a no-op so callers don't break.
  }

  // -- internals ----------------------------------------------------------

  private assertLive(): void {
    if (this.tornDown) throw new Error('IsolatedWebContainer has been torn down');
  }

  private buildFileSystemProxy(): FileSystemAPI {
    const rpc = this.rpc;
    const api: FileSystemAPI = {
      async readFile(path: string, encoding?: string) {
        const res = (await rpc.send(RPC.FsReadFile, { path, encoding })) as
          { isBinary: false; data: string } | { isBinary: true; data: string };
        if (!res.isBinary) return res.data;
        // Binary → decode base64 back to Uint8Array.
        const s = atob(res.data);
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out;
      },
      async writeFile(path: string, data: string | Uint8Array, options?: unknown) {
        const isBinary = data instanceof Uint8Array;
        const encoded = isBinary
          ? bytesToBase64(data as Uint8Array)
          : (typeof data === 'string' ? data : String(data));
        void options;
        await rpc.send(RPC.FsWriteFile, { path, data: encoded, isBinary });
      },
      async readdir(path: string, options?: unknown) {
        void options;
        return (await rpc.send(RPC.FsReaddir, { path })) as string[];
      },
      async mkdir(path: string, options?: { recursive?: boolean }) {
        await rpc.send(RPC.FsMkdir, { path, recursive: options?.recursive });
      },
      async rm(path: string, options?: { recursive?: boolean }) {
        await rpc.send(RPC.FsRm, { path, recursive: options?.recursive });
      },
      async rename(oldPath: string, newPath: string) {
        await rpc.send(RPC.FsRename, { oldPath, newPath });
      },
      watch() {
        throw new Error(
          'fs.watch is not available in isolation mode: stream-like ' +
          'subscriptions aren\'t plumbed over RPC yet. Use polling or ' +
          'fs.readdir comparisons as a workaround.'
        );
      },
    } as unknown as FileSystemAPI;
    return api;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

// Ensure encoding type is imported (otherwise TS may tree-shake the re-export).
type _BufferEncodingMarker = BufferEncoding;
