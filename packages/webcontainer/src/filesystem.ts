import type {
  BufferEncoding,
  DirEnt,
  FileSystemAPI,
  ReaddirOptions,
  Watcher,
  WatchListener,
  WriteFileOptions,
} from './types.js';
import type { KernelWasm } from './kernel-bridge.js';

interface WatcherEntry {
  path: string;
  recursive: boolean;
  listener: WatchListener;
}

/**
 * Implements the FileSystemAPI backed by the WASM kernel VFS.
 */
export class FileSystem implements FileSystemAPI {
  private watchers = new Map<number, WatcherEntry>();
  private nextWatcherId = 1;

  constructor(private kernel: KernelWasm) {}

  async readFile(path: string): Promise<Uint8Array>;
  async readFile(path: string, encoding: BufferEncoding): Promise<string>;
  async readFile(
    path: string,
    encoding?: BufferEncoding | null
  ): Promise<Uint8Array | string> {
    if (encoding) {
      return this.kernel.fs_read_file_utf8(path);
    }
    return this.kernel.fs_read_file(path);
  }

  async writeFile(
    path: string,
    data: string | Uint8Array,
    _options?: string | WriteFileOptions | null
  ): Promise<void> {
    if (typeof data === 'string') {
      this.kernel.fs_write_file_str(path, data);
    } else {
      this.kernel.fs_write_file(path, data);
    }
    this.notifyWatchers(path, 'change');
  }

  async readdir(path: string): Promise<string[]>;
  async readdir(
    path: string,
    options: { withFileTypes: true } & ReaddirOptions
  ): Promise<DirEnt[]>;
  async readdir(
    path: string,
    options?: ReaddirOptions
  ): Promise<string[] | DirEnt[]> {
    if (options?.withFileTypes) {
      const json = this.kernel.fs_readdir_with_types(path);
      const raw: Array<{
        name: string;
        isFile: boolean;
        isDirectory: boolean;
      }> = JSON.parse(json);
      return raw.map((entry) => ({
        name: entry.name,
        isFile: () => entry.isFile,
        isDirectory: () => entry.isDirectory,
      }));
    }
    const json = this.kernel.fs_readdir(path);
    return JSON.parse(json);
  }

  async mkdir(path: string, options: { recursive: true }): Promise<string>;
  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  async mkdir(
    path: string,
    options?: { recursive?: boolean }
  ): Promise<string | void> {
    const recursive = options?.recursive ?? false;
    this.kernel.fs_mkdir(path, recursive);
    this.notifyWatchers(path, 'rename');
    if (recursive) {
      return path;
    }
  }

  async rm(
    path: string,
    options?: { force?: boolean; recursive?: boolean }
  ): Promise<void> {
    try {
      this.kernel.fs_rm(path, options?.recursive ?? false);
      this.notifyWatchers(path, 'rename');
    } catch (err: unknown) {
      if (options?.force && err instanceof Error && err.message.includes('ENOENT')) {
        return;
      }
      throw err;
    }
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    this.kernel.fs_rename(oldPath, newPath);
    this.notifyWatchers(oldPath, 'rename');
    this.notifyWatchers(newPath, 'rename');
  }

  watch(
    path: string,
    optionsOrListener?:
      | { encoding?: BufferEncoding | null; recursive?: boolean }
      | WatchListener,
    listener?: WatchListener
  ): Watcher {
    let actualListener: WatchListener;
    let recursive = false;

    if (typeof optionsOrListener === 'function') {
      actualListener = optionsOrListener;
    } else {
      if (!listener) {
        throw new Error('fs.watch() requires a listener callback');
      }
      actualListener = listener;
      recursive = optionsOrListener?.recursive ?? false;
    }

    const id = this.nextWatcherId++;
    this.watchers.set(id, { path, recursive, listener: actualListener });

    return {
      close: () => {
        this.watchers.delete(id);
      },
    };
  }

  /**
   * Notify watchers that match the given path.
   */
  private notifyWatchers(
    changedPath: string,
    eventType: 'rename' | 'change'
  ): void {
    const filename = changedPath.split('/').pop() ?? changedPath;
    for (const entry of this.watchers.values()) {
      if (changedPath === entry.path) {
        // Direct match — the watched path itself was modified
        entry.listener(eventType, filename);
      } else if (changedPath.startsWith(entry.path + '/')) {
        // Child of watched directory
        const relative = changedPath.slice(entry.path.length + 1);
        const depth = relative.split('/').length;
        if (depth === 1 || entry.recursive) {
          entry.listener(eventType, relative);
        }
      }
    }
  }
}
