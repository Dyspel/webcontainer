/**
 * Adapter that bridges the KernelWasm interface to the KernelRpc
 * interface expected by the Node.js runtime.
 *
 * In main-thread execution mode, this wraps direct method calls.
 * In Web Worker mode (future), this would use postMessage RPC.
 */

import type { KernelWasm } from '../src/kernel-bridge.js';
import type { KernelRpc } from './node-runtime.js';

/**
 * VFS write-volume accounting (app-router OOM instrument; see
 * docs/NEXT-APP-ROUTER-OOM-2026-07-03.md). This adapter is the single
 * choke point every runtime's writes traverse — fd flushes, streams,
 * copyFile, writeFileSync alike. Logs cumulative volume every 128MB
 * from the write path itself, so the signal streams out (console +
 * stderr) even while the main thread never yields to observers.
 */
let vfsAccBytes = 0;
let vfsAccDotNext = 0;
let vfsAccMaps = 0;
let vfsAccNextLogAt = 128 * 1024 * 1024;
let vfsReaddirCount = 0;
let vfsReaddirNextLogAt = 2000;
function accountReaddir(path: string): void {
  vfsReaddirCount++;
  if (vfsReaddirCount >= vfsReaddirNextLogAt) {
    vfsReaddirNextLogAt += 2000;
    const m = `[wc-render] readdir-count=${vfsReaddirCount} last=${path.slice(0, 120)}`;
    try {
      (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process?.stderr?.write(m + '\n');
    } catch { /* ignore */ }
  }
}

let vfsAccRead = 0;
let vfsAccReadNextLogAt = 512 * 1024 * 1024;
function accountVfsRead(path: string, bytes: number): void {
  vfsAccRead += bytes;
  if (vfsAccRead >= vfsAccReadNextLogAt) {
    vfsAccReadNextLogAt += 512 * 1024 * 1024;
    const m = `[wc-fs-vol] read=${(vfsAccRead / 1048576) | 0}MB (writes=${(vfsAccBytes / 1048576) | 0}MB)`;
    try { console.log(m); } catch { /* ignore */ }
    try {
      (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process?.stderr?.write(m + '\n');
    } catch { /* ignore */ }
  }
}

function accountVfsWrite(path: string, bytes: number): void {
  vfsAccBytes += bytes;
  if (path.includes('/.next/')) vfsAccDotNext += bytes;
  if (path.endsWith('.map')) vfsAccMaps += bytes;
  if (vfsAccBytes >= vfsAccNextLogAt) {
    vfsAccNextLogAt += 128 * 1024 * 1024;
    const m = `[wc-fs-vol] written=${(vfsAccBytes / 1048576) | 0}MB dotNext=${(vfsAccDotNext / 1048576) | 0}MB maps=${(vfsAccMaps / 1048576) | 0}MB`;
    try { console.log(m); } catch { /* ignore */ }
    try {
      (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process?.stderr?.write(m + '\n');
    } catch { /* ignore */ }
  }
}


/**
 * Create a KernelRpc from a KernelWasm instance (main-thread mode).
 */
export function createKernelRpc(kernel: KernelWasm): KernelRpc {
  return ({
    // Which container this is: fs.watch events carry it, so a container's
    // watchers ignore writes made in another container in the same realm.
    watchScope: kernel,
    nodeResolve(specifier: string, fromDir: string) {
      const json = kernel.node_resolve(specifier, fromDir);
      return JSON.parse(json) as { type: 'builtin' | 'file' | 'notFound'; path: string; error?: string };
    },

    fsReadFile(path: string): Uint8Array {
      const data = kernel.fs_read_file(path);
      accountVfsRead(path, data.byteLength);
      return data;
    },

    fsReadFileUtf8(path: string): string {
      const data = kernel.fs_read_file_utf8(path);
      accountVfsRead(path, data.length);
      return data;
    },

    fsWriteFile(path: string, data: Uint8Array): void {
      kernel.fs_write_file(path, data);
      accountVfsWrite(path, data.byteLength);
    },

    fsWriteFileStr(path: string, data: string): void {
      kernel.fs_write_file_str(path, data);
      accountVfsWrite(path, data.length);
    },

    fsExists(path: string): boolean {
      return kernel.fs_exists(path);
    },

    fsMkdir(path: string, recursive: boolean): void {
      kernel.fs_mkdir(path, recursive);
    },

    fsReaddir(path: string): string {
      accountReaddir(path);
      return kernel.fs_readdir(path);
    },

    fsReaddirWithTypes(path: string): string {
      accountReaddir(path);
      return kernel.fs_readdir_with_types(path);
    },

    fsRm(path: string, recursive: boolean): void {
      kernel.fs_rm(path, recursive);
    },

    fsRename(oldPath: string, newPath: string): void {
      kernel.fs_rename(oldPath, newPath);
    },

    fsSymlink(target: string, linkPath: string): void {
      kernel.fs_symlink(target, linkPath);
    },

    fsReadlink(path: string): string {
      return kernel.fs_readlink(path);
    },
  });
}
