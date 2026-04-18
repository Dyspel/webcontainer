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
 * Create a KernelRpc from a KernelWasm instance (main-thread mode).
 */
export function createKernelRpc(kernel: KernelWasm): KernelRpc {
  return {
    nodeResolve(specifier: string, fromDir: string) {
      const json = kernel.node_resolve(specifier, fromDir);
      return JSON.parse(json) as { type: 'builtin' | 'file' | 'notFound'; path: string; error?: string };
    },

    fsReadFile(path: string): Uint8Array {
      return kernel.fs_read_file(path);
    },

    fsReadFileUtf8(path: string): string {
      return kernel.fs_read_file_utf8(path);
    },

    fsWriteFile(path: string, data: Uint8Array): void {
      kernel.fs_write_file(path, data);
    },

    fsWriteFileStr(path: string, data: string): void {
      kernel.fs_write_file_str(path, data);
    },

    fsExists(path: string): boolean {
      return kernel.fs_exists(path);
    },

    fsMkdir(path: string, recursive: boolean): void {
      kernel.fs_mkdir(path, recursive);
    },

    fsReaddir(path: string): string {
      return kernel.fs_readdir(path);
    },

    fsReaddirWithTypes(path: string): string {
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
  };
}
