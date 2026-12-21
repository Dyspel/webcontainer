import type {
  BufferEncoding,
  DirEnt,
  FileSystemAPI,
  FSWatchCallback,
  FSWatchOptions,
  IFSWatcher,
} from './types.js';
import type { KernelWasm } from './kernel-bridge.js';
import { resolveFsPath } from './workdir-path.js';

interface WatcherEntry {
  path: string;
  recursive: boolean;
  listener: FSWatchCallback;
  encodeFilename: (s: string) => string | Uint8Array;
}

/**
 * Implements the FileSystemAPI backed by the WASM kernel VFS.
 *
 * The overload set mirrors @webcontainer/api's FileSystemAPI exactly,
 * including the 'buffer' encoding for readdir. We don't actually need a
 * different storage path for buffer mode — the kernel always returns
 * UTF-8 — we just convert at the boundary so the typed return is right.
 */
/** `scope` is the container's kernel: subscribers ignore other containers' events. */
type FsChangeEvent = { path: string; eventType: 'rename' | 'change'; scope?: object };

export class FileSystem implements FileSystemAPI {
  private watchers = new Map<number, WatcherEntry>();
  private nextWatcherId = 1;
  private encoder = new TextEncoder();
  /**
   * Our subscriber on the cross-realm `__wcFsWatcherBridge`. A guest
   * process (`spawn('node', ['-e', "fs.writeFileSync(...)"])`) mutates the
   * VFS through worker/builtins/fs.ts, which publishes onto this bridge.
   * Subscribing here is what makes a REAL kernel write — not just a
   * host-side container.fs.* call — fire host `fs.watch` listeners.
   */
  private readonly bridgeSubscriber: (e: FsChangeEvent) => void;

  /** Set by dispose(): every call after the container's teardown rejects. */
  private disposed = false;

  /** Public paths are rooted at the workdir, as upstream (see workdir-path.ts). */
  private abs(path: string): string {
    return resolveFsPath(this.kernel.workdir, path);
  }

  private assertLive(): void {
    if (this.disposed) {
      throw new Error('This WebContainer instance has been torn down. Boot a new instance.');
    }
  }

  constructor(private kernel: KernelWasm) {
    this.bridgeSubscriber = (e) => {
      if (e.scope && e.scope !== this.kernel) return;   // another container's write
      this.notifyWatchers(e.path, e.eventType, /* fromBridge= */ true);
    };
    const g = globalThis as { __wcFsWatcherBridge?: Set<(e: FsChangeEvent) => void> };
    if (!g.__wcFsWatcherBridge) g.__wcFsWatcherBridge = new Set();
    g.__wcFsWatcherBridge.add(this.bridgeSubscriber);
  }

  /**
   * Detach from the cross-realm watch bridge. Called from
   * WebContainer.teardown() so a torn-down container's watchers don't
   * keep firing on a successor container's guest writes.
   */
  dispose(): void {
    this.disposed = true;
    this.watchers.clear();
    const g = globalThis as { __wcFsWatcherBridge?: Set<(e: FsChangeEvent) => void> };
    g.__wcFsWatcherBridge?.delete(this.bridgeSubscriber);
  }

  // -- readFile --

  async readFile(path: string, encoding?: null): Promise<Uint8Array>;
  async readFile(path: string, encoding: BufferEncoding): Promise<string>;
  async readFile(
    path: string,
    encoding?: BufferEncoding | null,
  ): Promise<Uint8Array | string> {
    this.assertLive();
    path = this.abs(path);
    if (!encoding) return this.kernel.fs_read_file(path);
    const enc = encoding.toLowerCase();
    // utf8 has a fast kernel path; every other BufferEncoding decodes the raw
    // bytes (upstream returns the bytes IN that encoding — the old code always
    // returned utf8, which was wrong for hex/base64 and threw on binary).
    if (enc === 'utf8' || enc === 'utf-8') return this.kernel.fs_read_file_utf8(path);
    return decodeBytes(this.kernel.fs_read_file(path), enc);
  }

  // -- writeFile --

  async writeFile(
    path: string,
    data: string | Uint8Array,
    options?: string | { encoding?: string | null } | null,
  ): Promise<void> {
    this.assertLive();
    path = this.abs(path);
    if (typeof data !== 'string') {
      // Bytes: encoding is irrelevant (matches Node — a Buffer/Uint8Array
      // is written verbatim regardless of the encoding option).
      this.kernel.fs_write_file(path, data);
    } else {
      const enc = (typeof options === 'string' ? options : options?.encoding) ?? 'utf8';
      const e = enc.toLowerCase();
      if (e === 'utf8' || e === 'utf-8') {
        this.kernel.fs_write_file_str(path, data);
      } else {
        // Node interprets the string as bytes IN the given encoding
        // (writeFile('f', 'deadbeef', 'hex') writes 4 bytes). Decode then
        // write raw bytes — previously the option was ignored and the
        // literal characters were stored.
        this.kernel.fs_write_file(path, encodeStringToBytes(data, e));
      }
    }
    this.notifyWatchers(path, 'change');
  }

  // -- readdir (mirrors upstream 4 overloads) --

  readdir(
    path: string,
    options: 'buffer' | { encoding: 'buffer'; withFileTypes?: false },
  ): Promise<Uint8Array[]>;
  readdir(
    path: string,
    options?: { encoding?: BufferEncoding | null; withFileTypes?: false } | BufferEncoding | null,
  ): Promise<string[]>;
  readdir(
    path: string,
    options: { encoding: 'buffer'; withFileTypes: true },
  ): Promise<DirEnt<Uint8Array>[]>;
  readdir(
    path: string,
    options: { encoding?: BufferEncoding | null; withFileTypes: true },
  ): Promise<DirEnt<string>[]>;
  async readdir(
    path: string,
    options?:
      | 'buffer'
      | BufferEncoding
      | null
      | { encoding?: BufferEncoding | null | 'buffer'; withFileTypes?: boolean },
  ): Promise<string[] | Uint8Array[] | DirEnt<string>[] | DirEnt<Uint8Array>[]> {
    this.assertLive();
    path = this.abs(path);
    let wantBuffer = false;
    let wantTypes = false;
    if (typeof options === 'string') {
      wantBuffer = options === 'buffer';
    } else if (options && typeof options === 'object') {
      wantBuffer = options.encoding === 'buffer';
      wantTypes = options.withFileTypes === true;
    }

    if (wantTypes) {
      const json = this.kernel.fs_readdir_with_types(path);
      const raw: Array<{ name: string; isFile: boolean; isDirectory: boolean }> = JSON.parse(json);
      const ents = raw.map((e) => ({
        name: wantBuffer ? this.encoder.encode(e.name) : e.name,
        isFile: () => e.isFile,
        isDirectory: () => e.isDirectory,
      }));
      return ents as unknown as DirEnt<string>[] | DirEnt<Uint8Array>[];
    }

    const json = this.kernel.fs_readdir(path);
    const names: string[] = JSON.parse(json);
    if (wantBuffer) return names.map((n) => this.encoder.encode(n));
    return names;
  }

  // -- mkdir --

  mkdir(path: string, options?: { recursive?: false }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string>;
  async mkdir(
    path: string,
    options?: { recursive?: boolean },
  ): Promise<string | void> {
    this.assertLive();
    const recursive = options?.recursive === true;
    const target = this.abs(path);
    this.kernel.fs_mkdir(target, recursive);
    this.notifyWatchers(target, 'rename');
    if (recursive) return path;
  }

  // -- rm --

  async rm(
    path: string,
    options?: { force?: boolean; recursive?: boolean },
  ): Promise<void> {
    this.assertLive();
    path = this.abs(path);
    try {
      this.kernel.fs_rm(path, options?.recursive ?? false);
      this.notifyWatchers(path, 'rename');
    } catch (err: unknown) {
      // The kernel rejects with a plain string, not an Error, so test the
      // text either way. `force` only forgives a missing path, as in Node.
      const message = err instanceof Error ? err.message : String(err);
      if (options?.force && message.includes('ENOENT')) return;
      throw err;
    }
  }

  // -- rename --

  async rename(oldPath: string, newPath: string): Promise<void> {
    this.assertLive();
    oldPath = this.abs(oldPath);
    newPath = this.abs(newPath);
    this.kernel.fs_rename(oldPath, newPath);
    this.notifyWatchers(oldPath, 'rename');
    this.notifyWatchers(newPath, 'rename');
  }

  // -- watch --

  watch(filename: string, options?: FSWatchOptions, listener?: FSWatchCallback): IFSWatcher;
  watch(filename: string, listener?: FSWatchCallback): IFSWatcher;
  watch(
    filename: string,
    optionsOrListener?: FSWatchOptions | FSWatchCallback,
    maybeListener?: FSWatchCallback,
  ): IFSWatcher {
    let listener: FSWatchCallback | undefined;
    let recursive = false;
    // FSWatchOptions's encoding can be a real BufferEncoding OR the
    // literal 'buffer' OR null. Track 'buffer' as a separate boolean
    // so we don't fight the type system.
    let bufferEncoding = false;

    if (typeof optionsOrListener === 'function') {
      listener = optionsOrListener;
    } else if (typeof optionsOrListener === 'string') {
      bufferEncoding = optionsOrListener === 'buffer';
      listener = maybeListener;
    } else if (optionsOrListener && typeof optionsOrListener === 'object') {
      recursive = optionsOrListener.recursive === true;
      bufferEncoding = optionsOrListener.encoding === ('buffer' as unknown as BufferEncoding | null);
      listener = maybeListener;
    } else {
      listener = maybeListener;
    }

    const noopListener: FSWatchCallback = () => {};
    const finalListener: FSWatchCallback = listener ?? noopListener;
    const encodeFilename: (s: string) => string | Uint8Array = bufferEncoding
      ? (s) => this.encoder.encode(s)
      : (s) => s;

    const id = this.nextWatcherId++;
    this.watchers.set(id, { path: this.abs(filename), recursive, listener: finalListener, encodeFilename });

    return { close: () => { this.watchers.delete(id); } };
  }

  /**
   * Tell watchers about changes made to the VFS without going through this
   * API: a snapshot restore swaps the whole tree at once. Absolute kernel
   * paths. Deletions go first, then additions, then modifications, the way
   * `rm` + write would have reported them; each also reaches running
   * processes' `fs.watch` (dev servers) through the cross-realm bridge.
   * @internal
   */
  notifyChanges(changes: { added: string[]; modified: string[]; deleted: string[] }): void {
    for (const path of changes.deleted) this.notifyWatchers(path, 'rename');
    for (const path of changes.added) this.notifyWatchers(path, 'rename');
    for (const path of changes.modified) this.notifyWatchers(path, 'change');
  }

  /**
   * Notify watchers that match the given path. `fromBridge` is set when the
   * event arrived via the cross-realm bridge (a guest-process write), so we
   * fire local listeners but do NOT re-publish (echo prevention).
   */
  private notifyWatchers(
    changedPath: string,
    eventType: 'rename' | 'change',
    fromBridge = false,
  ): void {
    const filenameStr = changedPath.split('/').pop() ?? changedPath;
    for (const entry of this.watchers.values()) {
      if (changedPath === entry.path) {
        entry.listener(eventType, entry.encodeFilename(filenameStr));
      } else if (changedPath.startsWith(entry.path + '/')) {
        const relative = changedPath.slice(entry.path.length + 1);
        const depth = relative.split('/').length;
        if (depth === 1 || entry.recursive) {
          entry.listener(eventType, entry.encodeFilename(relative));
        }
      }
    }
    // PG-7 fix: bridge to the worker realm's fs.watch subscribers
    // (chokidar inside Vite/Nuxt/etc. lives there). Without this,
    // host-side container.fs.writeFile updates were invisible to
    // guest-side watchers — the HMR test fixture would write the
    // edit through container.fs.writeFile, Vite's chokidar never
    // saw the change, transform cache stayed stale, and the next
    // GET / served the pre-edit source.
    //
    // worker/builtins/fs.ts publishes itself onto the same
    // globalThis.__wcFsWatcherBridge Set at module init. The host
    // and worker share the realm under isolation: 'none' (default),
    // so we can push directly into the bridge — peer subscribers
    // pick the event up synchronously and re-enter their own
    // (microtask-coalesced) fan-out. fromBridge=true on the peer
    // side prevents echo back to us.
    if (fromBridge) return;
    const bridge = (globalThis as { __wcFsWatcherBridge?: Set<(e: FsChangeEvent) => void> }).__wcFsWatcherBridge;
    // P12b: the worker side records REG/FIRE, but the HOST publish was
    // uninstrumented — so "no FIRE for the edited file" could not distinguish
    // "the host never published" from "it published to nobody". Record both
    // the publish and the subscriber count into the same log.
    try {
      const g = globalThis as { __wc_watch_log?: string[] };
      (g.__wc_watch_log ??= []);
      if (g.__wc_watch_log.length < 500) {
        g.__wc_watch_log.push(`HOST-PUB ${eventType} ${changedPath} bridgeSubs=${bridge ? bridge.size : 'none'}`);
      }
    } catch { /* isolated */ }
    if (bridge && bridge.size > 0) {
      for (const cb of bridge) {
        // Skip our own subscriber — we already fired local watchers above;
        // re-entering through it would double-fire host listeners.
        if (cb === this.bridgeSubscriber) continue;
        try { cb({ path: changedPath, eventType, scope: this.kernel }); } catch { /* one bad subscriber doesn't poison the rest */ }
      }
    }
  }
}

function bytesToBase64(bytes: Uint8Array, urlSafe: boolean): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  const b64 = btoa(bin);
  return urlSafe ? b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : b64;
}

/**
 * Encode a string into raw bytes per a Node BufferEncoding — the inverse of
 * decodeBytes, used by writeFile(data:string, {encoding}). Mirrors Node's
 * lenient behaviour (hex/base64 truncate at the first invalid run).
 */
function encodeStringToBytes(str: string, enc: string): Uint8Array {
  switch (enc) {
    case 'hex': {
      const out = new Uint8Array(Math.floor(str.length / 2));
      for (let i = 0; i < out.length; i++) {
        const byte = parseInt(str.substr(i * 2, 2), 16);
        if (Number.isNaN(byte)) return out.subarray(0, i);
        out[i] = byte;
      }
      return out;
    }
    case 'base64':
    case 'base64url': {
      let s = str.replace(/-/g, '+').replace(/_/g, '/');
      while (s.length % 4) s += '=';
      const bin = atob(s);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    case 'latin1':
    case 'binary': {
      const out = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
      return out;
    }
    case 'ascii': {
      const out = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
      return out;
    }
    case 'utf16le':
    case 'ucs2':
    case 'ucs-2': {
      const out = new Uint8Array(str.length * 2);
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        out[i * 2] = c & 0xff;
        out[i * 2 + 1] = (c >> 8) & 0xff;
      }
      return out;
    }
    default:
      return new TextEncoder().encode(str);
  }
}

/** Decode raw bytes into a string per a Node BufferEncoding. */
function decodeBytes(bytes: Uint8Array, enc: string): string {
  switch (enc) {
    case 'hex': {
      let s = '';
      for (const b of bytes) s += b.toString(16).padStart(2, '0');
      return s;
    }
    case 'base64': return bytesToBase64(bytes, false);
    case 'base64url': return bytesToBase64(bytes, true);
    case 'latin1': case 'binary': {
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b);
      return s;
    }
    case 'ascii': {
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b & 0x7f);
      return s;
    }
    case 'utf16le': case 'ucs2': case 'ucs-2':
      return new TextDecoder('utf-16le').decode(bytes);
    default:
      return new TextDecoder('utf-8').decode(bytes);
  }
}
