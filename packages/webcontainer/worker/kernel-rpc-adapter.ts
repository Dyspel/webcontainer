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
 * P15a instrument — REQ/RESP brackets around every kernel call.
 *
 * The Nuxt HMR dispatch freezes as one synchronous stack that never returns
 * (docs/repros/P14a). Kernel calls here are DIRECT wasm invocations (no
 * Atomics, no cross-thread wait — the "Atomics-gapped" phrasing in the P14a
 * repro was a hypothesis, now corrected), so the non-returning frame is either
 * a wasm call that never returns or a JS loop between calls. A REQ line with
 * no RESP names the exact wasm call; all-RESP puts the loop in JS.
 *
 * Volume control: tracing flips on only while /wc-rpc-trace-on exists in the
 * VFS (checked directly against the kernel every 512 calls — an env flag
 * can't be toggled mid-run and boot-long tracing would be minutes of write
 * overhead). The page creates/removes the marker around the HMR edit.
 */
function traceKernelRpc(kernel: KernelWasm, rpc: KernelRpc): KernelRpc {
  let seq = 0;
  let checkCountdown = 0;
  let on = false;
  const enabled = (): boolean => {
    if (checkCountdown-- <= 0) {
      checkCountdown = 512;
      try { on = kernel.fs_exists('/wc-rpc-trace-on'); } catch { on = false; }
    }
    return on;
  };
  /*
   * Constant-cost design (v3). v1 recursed through the probe writer; v2's
   * per-op APPEND was quadratic (VFS append rewrites the file) and both blew
   * the 600s budget. This OVERWRITES one small state file around every call,
   * directly against the kernel (no wrapped rpc, no probe writer):
   *   REQ #seq method arg     while a call is in flight
   *   RESP #seq method        after it returns
   * If the dispatch freezes inside a kernel call, /wc-rpc-last is left holding
   * the exact REQ that never returned. All-RESP at read time = the frozen loop
   * is in JS between calls. One signal, O(1) per op.
   */
  const mark = (line: string): void => {
    try { kernel.fs_write_file_str('/wc-rpc-last', line); } catch { /* isolated */ }
  };
  const out = {} as Record<string, unknown>;
  for (const key of Object.keys(rpc) as Array<keyof KernelRpc>) {
    const fn = rpc[key];
    if (typeof fn !== 'function') { out[key] = fn; continue; }
    out[key] = (...args: unknown[]) => {
      if (!enabled()) return (fn as (...a: unknown[]) => unknown)(...args);
      const id = ++seq;
      const a0 = typeof args[0] === 'string' ? args[0].slice(0, 120) : '';
      mark(`REQ #${id} ${String(key)} ${a0}`);
      try {
        const r = (fn as (...a: unknown[]) => unknown)(...args);
        mark(`RESP #${id} ${String(key)}`);
        return r;
      } catch (e) {
        mark(`ERR #${id} ${String(key)} ${(e as { code?: string })?.code ?? ''}`);
        throw e;
      }
    };
  }
  return out as unknown as KernelRpc;
}

/**
 * Create a KernelRpc from a KernelWasm instance (main-thread mode).
 */
export function createKernelRpc(kernel: KernelWasm): KernelRpc {
  return traceKernelRpc(kernel, {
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
