/**
 * Persistence layer for WebContainer VFS.
 *
 * Supports two storage backends:
 * - IndexedDB: broadly supported, async key-value store
 * - OPFS (Origin Private File System): faster, file-based, worker-friendly
 *
 * Provides snapshot/restore for full VFS state, and incremental
 * persistence for individual file changes.
 */

import type { KernelWasm } from './kernel-bridge.js';

/** Persistence backend interface. */
export interface PersistenceBackend {
  /** Save a snapshot of the full VFS state. */
  saveSnapshot(data: Uint8Array): Promise<void>;
  /** Load the most recent snapshot. Returns null if none exists. */
  loadSnapshot(): Promise<Uint8Array | null>;
  /** Save a single file (incremental). */
  saveFile(path: string, data: Uint8Array): Promise<void>;
  /** Delete a single file (incremental). */
  deleteFile(path: string): Promise<void>;
  /** Load a single file. Returns null if not found. */
  loadFile(path: string): Promise<Uint8Array | null>;
  /** List all persisted file paths. */
  listFiles(): Promise<string[]>;
  /** Clear all persisted data. */
  clear(): Promise<void>;
  /** Get total storage usage in bytes. */
  getUsage(): Promise<number>;
}

/** Options for creating a persistence backend. */
export interface PersistenceOptions {
  /** Backend type (default: 'indexeddb') */
  backend?: 'indexeddb' | 'opfs';
  /** Database/directory name (default: 'webcontainer') */
  name?: string;
  /** Max storage in bytes (default: 100MB) */
  maxStorage?: number;
}

// ============================================================
// IndexedDB Backend
// ============================================================

const IDB_STORE_SNAPSHOTS = 'snapshots';
const IDB_STORE_FILES = 'files';

class IndexedDBBackend implements PersistenceBackend {
  private dbName: string;
  private db: IDBDatabase | null = null;
  private maxStorage: number;

  constructor(name: string, maxStorage: number) {
    this.dbName = `webcontainer_${name}`;
    this.maxStorage = maxStorage;
  }

  private async getDb(): Promise<IDBDatabase> {
    if (this.db) return this.db;

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE_SNAPSHOTS)) {
          db.createObjectStore(IDB_STORE_SNAPSHOTS);
        }
        if (!db.objectStoreNames.contains(IDB_STORE_FILES)) {
          db.createObjectStore(IDB_STORE_FILES);
        }
      };

      request.onsuccess = () => {
        this.db = request.result;
        resolve(this.db);
      };

      request.onerror = () => {
        reject(new Error(`Failed to open IndexedDB: ${request.error?.message}`));
      };
    });
  }

  private idbRequest<T>(
    store: IDBObjectStore,
    op: () => IDBRequest<T>
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const req = op();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async saveSnapshot(data: Uint8Array): Promise<void> {
    // Check storage budget
    const usage = await this.getUsage();
    if (usage + data.byteLength > this.maxStorage) {
      throw new Error(
        `Storage quota exceeded: ${usage + data.byteLength} > ${this.maxStorage} bytes`
      );
    }

    const db = await this.getDb();
    const tx = db.transaction(IDB_STORE_SNAPSHOTS, 'readwrite');
    const store = tx.objectStore(IDB_STORE_SNAPSHOTS);
    await this.idbRequest(store, () => store.put(data, 'latest'));
    await this.idbRequest(store, () => store.put(Date.now(), 'timestamp'));
  }

  async loadSnapshot(): Promise<Uint8Array | null> {
    const db = await this.getDb();
    const tx = db.transaction(IDB_STORE_SNAPSHOTS, 'readonly');
    const store = tx.objectStore(IDB_STORE_SNAPSHOTS);
    const data = await this.idbRequest(store, () => store.get('latest'));
    return data instanceof Uint8Array ? data : null;
  }

  async saveFile(path: string, data: Uint8Array): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(IDB_STORE_FILES, 'readwrite');
    const store = tx.objectStore(IDB_STORE_FILES);
    await this.idbRequest(store, () => store.put(data, path));
  }

  async deleteFile(path: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(IDB_STORE_FILES, 'readwrite');
    const store = tx.objectStore(IDB_STORE_FILES);
    await this.idbRequest(store, () => store.delete(path));
  }

  async loadFile(path: string): Promise<Uint8Array | null> {
    const db = await this.getDb();
    const tx = db.transaction(IDB_STORE_FILES, 'readonly');
    const store = tx.objectStore(IDB_STORE_FILES);
    const data = await this.idbRequest(store, () => store.get(path));
    return data instanceof Uint8Array ? data : null;
  }

  async listFiles(): Promise<string[]> {
    const db = await this.getDb();
    const tx = db.transaction(IDB_STORE_FILES, 'readonly');
    const store = tx.objectStore(IDB_STORE_FILES);
    const keys = await this.idbRequest(store, () => store.getAllKeys());
    return keys.filter((k): k is string => typeof k === 'string');
  }

  async clear(): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(
      [IDB_STORE_SNAPSHOTS, IDB_STORE_FILES],
      'readwrite'
    );
    tx.objectStore(IDB_STORE_SNAPSHOTS).clear();
    tx.objectStore(IDB_STORE_FILES).clear();
  }

  async getUsage(): Promise<number> {
    let total = 0;

    const db = await this.getDb();

    // Count snapshots
    const snapTx = db.transaction(IDB_STORE_SNAPSHOTS, 'readonly');
    const snapStore = snapTx.objectStore(IDB_STORE_SNAPSHOTS);
    const snapshot = await this.idbRequest(snapStore, () => snapStore.get('latest'));
    if (snapshot instanceof Uint8Array) {
      total += snapshot.byteLength;
    }

    // Count files
    const fileTx = db.transaction(IDB_STORE_FILES, 'readonly');
    const fileStore = fileTx.objectStore(IDB_STORE_FILES);
    const cursor = fileStore.openCursor();

    return new Promise((resolve) => {
      cursor.onsuccess = () => {
        const result = cursor.result;
        if (result) {
          const val = result.value;
          if (val instanceof Uint8Array) total += val.byteLength;
          result.continue();
        } else {
          resolve(total);
        }
      };
      cursor.onerror = () => resolve(total);
    });
  }
}

// ============================================================
// OPFS Backend
// ============================================================

class OPFSBackend implements PersistenceBackend {
  private rootName: string;
  private maxStorage: number;

  constructor(name: string, maxStorage: number) {
    this.rootName = `webcontainer_${name}`;
    this.maxStorage = maxStorage;
  }

  private async getRoot(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(this.rootName, { create: true });
  }

  private async getFilesDir(): Promise<FileSystemDirectoryHandle> {
    const root = await this.getRoot();
    return root.getDirectoryHandle('files', { create: true });
  }

  /** Encode a VFS path to a safe OPFS filename. */
  private encodePath(path: string): string {
    return encodeURIComponent(path);
  }

  private decodePath(encoded: string): string {
    return decodeURIComponent(encoded);
  }

  async saveSnapshot(data: Uint8Array): Promise<void> {
    const root = await this.getRoot();
    const handle = await root.getFileHandle('snapshot.bin', { create: true });
    const writable = await handle.createWritable();
    await writable.write(data as unknown as ArrayBuffer);
    await writable.close();
  }

  async loadSnapshot(): Promise<Uint8Array | null> {
    try {
      const root = await this.getRoot();
      const handle = await root.getFileHandle('snapshot.bin');
      const file = await handle.getFile();
      const buffer = await file.arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async saveFile(path: string, data: Uint8Array): Promise<void> {
    const dir = await this.getFilesDir();
    const name = this.encodePath(path);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(data as unknown as ArrayBuffer);
    await writable.close();
  }

  async deleteFile(path: string): Promise<void> {
    try {
      const dir = await this.getFilesDir();
      await dir.removeEntry(this.encodePath(path));
    } catch {
      // File may not exist
    }
  }

  async loadFile(path: string): Promise<Uint8Array | null> {
    try {
      const dir = await this.getFilesDir();
      const handle = await dir.getFileHandle(this.encodePath(path));
      const file = await handle.getFile();
      const buffer = await file.arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async listFiles(): Promise<string[]> {
    const dir = await this.getFilesDir();
    const paths: string[] = [];
    // FileSystemDirectoryHandle async iteration yields [name, handle] pairs
    // TypeScript's lib types don't include the iterator protocol for this API
    for await (const [name] of dir as unknown as AsyncIterable<[string, FileSystemDirectoryHandle]>) {
      paths.push(this.decodePath(name));
    }
    return paths;
  }

  async clear(): Promise<void> {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(this.rootName, { recursive: true });
    } catch {
      // May not exist
    }
  }

  async getUsage(): Promise<number> {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      return est.usage ?? 0;
    }
    return 0;
  }
}

// ============================================================
// Persistence Manager
// ============================================================

/**
 * Manages VFS persistence — snapshot/restore and incremental file saving.
 */
/**
 * Async view of the VFS state a PersistenceManager persists. The direct
 * (same-realm) path wraps the sync kernel; the isolation path implements
 * this over the postMessage RPC so storage can live in the HOST origin
 * (the sandboxed guest has no IndexedDB/OPFS) while state comes from the
 * guest kernel.
 */
export interface PersistenceStateAccess {
  exportState(): Promise<string>;
  importState(json: string): Promise<void>;
  readFileBytes(path: string): Promise<Uint8Array>;
  writeFileBytes(path: string, data: Uint8Array): Promise<void>;
}

function kernelStateAccess(kernel: KernelWasm): PersistenceStateAccess {
  return {
    exportState: async () => kernel.export(),
    importState: async (json) => { kernel.mount(json); },
    readFileBytes: async (path) => kernel.fs_read_file(path),
    writeFileBytes: async (path, data) => { kernel.fs_write_file(path, data); },
  };
}

export class PersistenceManager {
  private backend: PersistenceBackend;
  private state: PersistenceStateAccess;

  constructor(kernel: KernelWasm | PersistenceStateAccess, options?: PersistenceOptions) {
    this.state =
      typeof (kernel as PersistenceStateAccess).exportState === 'function'
        ? (kernel as PersistenceStateAccess)
        : kernelStateAccess(kernel as KernelWasm);

    const name = options?.name ?? 'default';
    const maxStorage = options?.maxStorage ?? 100 * 1024 * 1024; // 100MB

    if (options?.backend === 'opfs' && typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function') {
      this.backend = new OPFSBackend(name, maxStorage);
    } else {
      this.backend = new IndexedDBBackend(name, maxStorage);
    }
  }

  /**
   * Save a full snapshot of the VFS state.
   * The snapshot is the exported JSON tree encoded as UTF-8.
   */
  async saveSnapshot(): Promise<void> {
    const json = await this.state.exportState();
    const data = new TextEncoder().encode(json);
    await this.backend.saveSnapshot(data);
  }

  /**
   * Restore VFS state from the most recent snapshot.
   * Returns true if a snapshot was found and restored.
   */
  async restoreSnapshot(): Promise<boolean> {
    const data = await this.backend.loadSnapshot();
    if (!data) return false;

    const json = new TextDecoder().decode(data);
    await this.state.importState(json);
    return true;
  }

  /**
   * Persist a single file (incremental save).
   */
  async persistFile(path: string): Promise<void> {
    try {
      const data = await this.state.readFileBytes(path);
      await this.backend.saveFile(path, data);
    } catch {
      // File may have been deleted
      await this.backend.deleteFile(path);
    }
  }

  /**
   * Restore a single file from persistence into the VFS.
   */
  async restoreFile(path: string): Promise<boolean> {
    const data = await this.backend.loadFile(path);
    if (!data) return false;
    await this.state.writeFileBytes(path, data);
    return true;
  }

  /**
   * Get a list of all persisted file paths.
   */
  async listPersistedFiles(): Promise<string[]> {
    return this.backend.listFiles();
  }

  /**
   * Clear all persisted data.
   */
  async clear(): Promise<void> {
    await this.backend.clear();
  }

  /**
   * Get storage usage information.
   */
  async getUsage(): Promise<{ bytes: number; formatted: string }> {
    const bytes = await this.backend.getUsage();
    return {
      bytes,
      formatted: formatBytes(bytes),
    };
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Create a persistence backend.
 * Useful for direct backend access without the VFS integration.
 */
export function createPersistenceBackend(
  options?: PersistenceOptions
): PersistenceBackend {
  const name = options?.name ?? 'default';
  const maxStorage = options?.maxStorage ?? 100 * 1024 * 1024;

  if (options?.backend === 'opfs' && typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function') {
    return new OPFSBackend(name, maxStorage);
  }
  return new IndexedDBBackend(name, maxStorage);
}
