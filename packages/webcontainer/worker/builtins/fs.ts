/** Node.js `fs` module polyfill backed by VFS via kernel RPC. */

import type { KernelRpc } from '../node-runtime.js';

/** Create the `fs` module bound to a kernel RPC interface. */
export function createFsModule(rpc: KernelRpc) {
  function readFileSync(path: string, encoding?: string | { encoding?: string }): string | Uint8Array {
    const enc = typeof encoding === 'string' ? encoding : encoding?.encoding;
    if (enc === 'utf8' || enc === 'utf-8') {
      return rpc.fsReadFileUtf8(path);
    }
    return rpc.fsReadFile(path);
  }

  function writeFileSync(path: string, data: string | Uint8Array): void {
    if (typeof data === 'string') {
      rpc.fsWriteFileStr(path, data);
    } else {
      rpc.fsWriteFile(path, data);
    }
  }

  function existsSync(path: string): boolean {
    return rpc.fsExists(path);
  }

  function mkdirSync(path: string, opts?: { recursive?: boolean }): void {
    rpc.fsMkdir(path, opts?.recursive ?? false);
  }

  function readdirSync(path: string): string[] {
    return JSON.parse(rpc.fsReaddir(path));
  }

  function rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void {
    rpc.fsRm(path, opts?.recursive ?? false);
  }

  function renameSync(oldPath: string, newPath: string): void {
    rpc.fsRename(oldPath, newPath);
  }

  function statSync(path: string) {
    const exists = rpc.fsExists(path);
    if (!exists) {
      const err = new Error(`ENOENT: no such file or directory, stat '${path}'`) as Error & { code?: string };
      err.code = 'ENOENT';
      throw err;
    }
    // Try reading as file to determine type
    try {
      const data = rpc.fsReadFile(path);
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        size: data.length,
        mtime: new Date(),
        atime: new Date(),
        ctime: new Date(),
        birthtime: new Date(),
        mode: 0o644,
        uid: 1000,
        gid: 1000,
      };
    } catch {
      return {
        isFile: () => false,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        size: 0,
        mtime: new Date(),
        atime: new Date(),
        ctime: new Date(),
        birthtime: new Date(),
        mode: 0o755,
        uid: 1000,
        gid: 1000,
      };
    }
  }

  function unlinkSync(path: string): void {
    rpc.fsRm(path, false);
  }

  function copyFileSync(src: string, dest: string): void {
    const data = rpc.fsReadFile(src);
    rpc.fsWriteFile(dest, data);
  }

  // Async wrappers using callbacks
  function readFile(path: string, encoding: unknown, cb?: Function): void {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    try { cb!(null, readFileSync(path, encoding as string)); } catch (e) { cb!(e); }
  }

  function writeFile(path: string, data: string | Uint8Array, encoding: unknown, cb?: Function): void {
    if (typeof encoding === 'function') { cb = encoding; }
    try { writeFileSync(path, data); cb!(null); } catch (e) { cb!(e); }
  }

  function mkdir(path: string, opts: unknown, cb?: Function): void {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    try { mkdirSync(path, opts as { recursive?: boolean }); cb!(null); } catch (e) { cb!(e); }
  }

  function readdir(path: string, opts: unknown, cb?: Function): void {
    if (typeof opts === 'function') { cb = opts; }
    try { cb!(null, readdirSync(path)); } catch (e) { cb!(e); }
  }

  function stat(path: string, cb: Function): void {
    try { cb(null, statSync(path)); } catch (e) { cb(e); }
  }

  function exists(path: string, cb: Function): void {
    cb(existsSync(path));
  }

  function unlink(path: string, cb: Function): void {
    try { unlinkSync(path); cb(null); } catch (e) { cb(e); }
  }

  // Promises API
  const promises = {
    readFile: (path: string, encoding?: string | { encoding?: string }) =>
      Promise.resolve(readFileSync(path, encoding)),
    writeFile: (path: string, data: string | Uint8Array) =>
      Promise.resolve(writeFileSync(path, data)),
    mkdir: (path: string, opts?: { recursive?: boolean }) =>
      Promise.resolve(mkdirSync(path, opts)),
    readdir: (path: string) => Promise.resolve(readdirSync(path)),
    stat: (path: string) => Promise.resolve(statSync(path)),
    unlink: (path: string) => Promise.resolve(unlinkSync(path)),
    rm: (path: string, opts?: { recursive?: boolean }) =>
      Promise.resolve(rmSync(path, opts)),
    rename: (oldPath: string, newPath: string) =>
      Promise.resolve(renameSync(oldPath, newPath)),
    copyFile: (src: string, dest: string) =>
      Promise.resolve(copyFileSync(src, dest)),
    access: (path: string) =>
      existsSync(path) ? Promise.resolve() : Promise.reject(Object.assign(new Error(`ENOENT: '${path}'`), { code: 'ENOENT' })),
  };

  return {
    readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync,
    rmSync, renameSync, statSync, unlinkSync, copyFileSync,
    readFile, writeFile, mkdir, readdir, stat, exists, unlink,
    promises,
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
  };
}
