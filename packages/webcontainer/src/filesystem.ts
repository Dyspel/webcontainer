import type {
  BufferEncoding,
  DirEnt,
  FileSystemAPI,
  FSWatchCallback,
  FSWatchOptions,
  IFSWatcher,
} from './types.js';
import type { KernelWasm } from './kernel-bridge.js';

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
export class FileSystem implements FileSystemAPI {
  private watchers = new Map<number, WatcherEntry>();
  private nextWatcherId = 1;
  private encoder = new TextEncoder();

  constructor(private kernel: KernelWasm) {}

  // -- readFile --

  async readFile(path: string, encoding?: null): Promise<Uint8Array>;
  async readFile(path: string, encoding: BufferEncoding): Promise<string>;
  async readFile(
    path: string,
    encoding?: BufferEncoding | null,
  ): Promise<Uint8Array | string> {
    if (encoding) return this.kernel.fs_read_file_utf8(path);
    return this.kernel.fs_read_file(path);
  }

  // -- writeFile --

  async writeFile(
    path: string,
    data: string | Uint8Array,
    _options?: string | { encoding?: string | null } | null,
  ): Promise<void> {
    if (typeof data === 'string') this.kernel.fs_write_file_str(path, data);
    else this.kernel.fs_write_file(path, data);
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
    const recursive = options?.recursive === true;
    this.kernel.fs_mkdir(path, recursive);
    this.notifyWatchers(path, 'rename');
    if (recursive) return path;
  }

  // -- rm --

  async rm(
    path: string,
    options?: { force?: boolean; recursive?: boolean },
  ): Promise<void> {
    try {
      this.kernel.fs_rm(path, options?.recursive ?? false);
      this.notifyWatchers(path, 'rename');
    } catch (err: unknown) {
      if (options?.force && err instanceof Error && err.message.includes('ENOENT')) return;
      throw err;
    }
  }

  // -- rename --

  async rename(oldPath: string, newPath: string): Promise<void> {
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
    this.watchers.set(id, { path: filename, recursive, listener: finalListener, encodeFilename });

    return { close: () => { this.watchers.delete(id); } };
  }

  /** Notify watchers that match the given path. */
  private notifyWatchers(changedPath: string, eventType: 'rename' | 'change'): void {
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
    const bridge = (globalThis as { __wcFsWatcherBridge?: Set<(e: { path: string; eventType: 'rename' | 'change' }) => void> }).__wcFsWatcherBridge;
    if (bridge && bridge.size > 0) {
      for (const cb of bridge) {
        try { cb({ path: changedPath, eventType }); } catch { /* one bad subscriber doesn't poison the rest */ }
      }
    }
  }
}
