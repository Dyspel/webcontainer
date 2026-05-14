/**
 * Persistence snapshot/restore round-trip (ROADMAP R6).
 *
 * Real users persist a workspace across reloads: serialize the VFS
 * to bytes, store in IndexedDB/OPFS, reload the page, deserialize
 * back into a fresh kernel. This file pins the round-trip invariants
 * at the kernel boundary (`Kernel.export()` ↔ `Kernel.mount()`), so
 * any regression in the Rust tree-export / tree-mount code surfaces
 * before it ships.
 *
 * What's tested:
 *   1. File contents (UTF-8 text + binary) — bit-for-bit identical
 *   2. Symlinks — target path preserved (not dereferenced)
 *   3. Directory structure — depth, naming, order-insensitivity
 *   4. Large file (1 MB) — base64 round-trip doesn't truncate
 *   5. Empty file — `""` round-trips cleanly (not "missing")
 *
 * What's NOT tested in this file:
 *   - The browser-side backend (IndexedDB / OPFS); that's
 *     PersistenceManager.saveSnapshot/.restoreSnapshot, which is
 *     just an async wrapper around export/mount + a storage layer.
 *     The export/mount cycle is the load-bearing primitive.
 *   - Modes / mtimes — the kernel doesn't currently track those
 *     (see worker/builtins/fs.ts comments on synthesized mtimes).
 *     A future commit that adds real mtime persistence should add
 *     the mtime-preservation assertion here.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function mkKernel(workdir: string): KernelWasm {
  return new kernelModule.Kernel(workdir);
}

describe('persistence round-trip (R6)', () => {
  it('plain UTF-8 file: contents preserved', () => {
    const k1 = mkKernel('persist-1');
    k1.fs_write_file_str('/home/persist-1/a.txt', 'hello world\n');
    const snapshot = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);

    const k2 = mkKernel('persist-1');
    (k2 as unknown as { mount: (json: string, mountPoint?: string) => void }).mount(snapshot, k2.workdir);
    const restored = k2.fs_read_file_utf8('/home/persist-1/a.txt');
    expect(restored).toBe('hello world\n');
  });

  it('binary file (Uint8Array): bit-for-bit', () => {
    const k1 = mkKernel('persist-2');
    const original = new Uint8Array([0, 1, 2, 3, 0xff, 0xfe, 0xfd, 0xfc, 0x00, 0x80]);
    k1.fs_write_file('/home/persist-2/bin.dat', original);
    const snapshot = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);

    const k2 = mkKernel('persist-2');
    (k2 as unknown as { mount: (json: string, mountPoint?: string) => void }).mount(snapshot, k2.workdir);
    const restored = k2.fs_read_file('/home/persist-2/bin.dat');
    expect(Array.from(restored)).toEqual(Array.from(original));
  });

  it('symlink: target preserved (not dereferenced into a regular file)', () => {
    const k1 = mkKernel('persist-3');
    k1.fs_write_file_str('/home/persist-3/target.txt', 'real content');
    k1.fs_symlink('target.txt', '/home/persist-3/link.txt');
    const snapshot = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);

    const k2 = mkKernel('persist-3');
    (k2 as unknown as { mount: (json: string, mountPoint?: string) => void }).mount(snapshot, k2.workdir);

    // The symlink should still resolve to target.txt's content.
    const linkContent = k2.fs_read_file_utf8('/home/persist-3/link.txt');
    expect(linkContent).toBe('real content');

    // readlink should report the original (un-dereferenced) target.
    const target = (k2 as unknown as { fs_readlink: (p: string) => string }).fs_readlink('/home/persist-3/link.txt');
    expect(target).toBe('target.txt');
  });

  it('nested directory tree: structure + leaves all preserved', () => {
    const k1 = mkKernel('persist-4');
    const files: Record<string, string> = {
      '/home/persist-4/a/b/c.txt': 'leaf-1',
      '/home/persist-4/a/b/d.txt': 'leaf-2',
      '/home/persist-4/a/e/f.txt': 'leaf-3',
      '/home/persist-4/g.txt': 'top-level',
    };
    // The kernel's fs_write_file_str doesn't auto-create parents,
    // matching real Node's fs.writeFileSync behavior (which throws
    // ENOENT if a parent doesn't exist). Create directories first.
    k1.fs_mkdir('/home/persist-4/a/b', true);
    k1.fs_mkdir('/home/persist-4/a/e', true);
    for (const [path, contents] of Object.entries(files)) {
      k1.fs_write_file_str(path, contents);
    }
    const snapshot = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);

    const k2 = mkKernel('persist-4');
    (k2 as unknown as { mount: (json: string, mountPoint?: string) => void }).mount(snapshot, k2.workdir);
    for (const [path, contents] of Object.entries(files)) {
      expect(k2.fs_read_file_utf8(path), `mismatch at ${path}`).toBe(contents);
    }
  });

  it('1 MB file: base64 encoding round-trips without truncation', () => {
    const k1 = mkKernel('persist-5');
    // 1 MB of pseudo-random bytes — non-text, non-zero, includes the
    // full byte range so the base64 path is exercised end-to-end.
    const size = 1024 * 1024;
    const original = new Uint8Array(size);
    for (let i = 0; i < size; i++) original[i] = (i * 31 + 7) & 0xff;

    k1.fs_write_file('/home/persist-5/big.bin', original);
    const snapshot = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);

    const k2 = mkKernel('persist-5');
    (k2 as unknown as { mount: (json: string, mountPoint?: string) => void }).mount(snapshot, k2.workdir);
    const restored = k2.fs_read_file('/home/persist-5/big.bin');
    expect(restored.byteLength).toBe(size);
    // Spot-check at three offsets and verify the whole-byte sum.
    expect(restored[0]).toBe(original[0]);
    expect(restored[size / 2]).toBe(original[size / 2]);
    expect(restored[size - 1]).toBe(original[size - 1]);
    let sum = 0; for (let i = 0; i < size; i++) sum = (sum + restored[i]) | 0;
    let expectedSum = 0; for (let i = 0; i < size; i++) expectedSum = (expectedSum + original[i]) | 0;
    expect(sum).toBe(expectedSum);
  }, 10_000);

  it('empty file: round-trips as "" (not "file is missing")', () => {
    const k1 = mkKernel('persist-6');
    k1.fs_write_file_str('/home/persist-6/empty.txt', '');
    const snapshot = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);

    const k2 = mkKernel('persist-6');
    (k2 as unknown as { mount: (json: string, mountPoint?: string) => void }).mount(snapshot, k2.workdir);
    expect(k2.fs_exists('/home/persist-6/empty.txt')).toBe(true);
    expect(k2.fs_read_file_utf8('/home/persist-6/empty.txt')).toBe('');
  });

  it('modes + mtimes: POSIX bits and modified-at survive round-trip', () => {
    // Verifies that the persistence layer carries the inode's
    // mode + mtime through the export/mount cycle. The runtime
    // sets defaults at file/directory creation (0o644 / 0o755);
    // the snapshot should record those and bring them back.
    const k1 = mkKernel('persist-modes');
    k1.fs_write_file_str('/home/persist-modes/script.sh', '#!/bin/sh\necho hi');
    k1.fs_mkdir('/home/persist-modes/subdir', true);
    const snapshot = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);

    // The snapshot JSON now carries mode + mtime fields next to
    // each file/directory entry — assert directly on the payload
    // so callers can rely on the wire format.
    const parsed = JSON.parse(snapshot) as Record<string, unknown>;
    const script = parsed['script.sh'] as { file?: { mode?: number; mtime?: number } } | undefined;
    expect(script?.file?.mode, 'script.sh missing mode in snapshot').toBe(0o644);
    expect(typeof script?.file?.mtime, 'script.sh missing mtime in snapshot').toBe('number');
    const subdir = parsed['subdir'] as { directory?: unknown; mode?: number; mtime?: number } | undefined;
    expect(subdir?.mode, 'subdir missing mode in snapshot').toBe(0o755);
    expect(typeof subdir?.mtime, 'subdir missing mtime in snapshot').toBe('number');

    // Round-trip: mount into a fresh kernel, snapshot again, and
    // compare. Without mode/mtime preservation in tree_import, the
    // second snapshot would have the import-time mtime and the
    // restored mode would be the inode default. With preservation,
    // the second snapshot is byte-equivalent to the first
    // (modulo timestamp drift inside a sub-millisecond window).
    const k2 = mkKernel('persist-modes');
    (k2 as unknown as { mount: (json: string, mountPoint?: string) => void }).mount(snapshot, k2.workdir);
    const snapshot2 = (k2 as unknown as { export: (path?: string) => string }).export(k2.workdir);
    const parsed2 = JSON.parse(snapshot2) as Record<string, unknown>;
    const script2 = parsed2['script.sh'] as { file?: { mode?: number; mtime?: number } };
    expect(script2.file?.mode).toBe(0o644);
    expect(script2.file?.mtime).toBe(script?.file?.mtime);
  });

  it('xattrs: get/set/list/remove round-trip on a file', () => {
    // Kernel xattr surface lives at fs_setxattr / fs_getxattr /
    // fs_listxattr / fs_removexattr. The inode struct now carries
    // a HashMap<String, Vec<u8>> for these; this test pins the
    // round-trip semantics so a future refactor can't quietly
    // drop them.
    const k = mkKernel('persist-xattr');
    k.fs_write_file_str('/home/persist-xattr/file.txt', 'data');
    const ks = k as unknown as {
      fs_setxattr: (path: string, name: string, value: string) => void;
      fs_getxattr: (path: string, name: string) => string | undefined;
      fs_listxattr: (path: string) => string;
      fs_removexattr: (path: string, name: string) => boolean;
    };
    ks.fs_setxattr('/home/persist-xattr/file.txt', 'user.tag', 'v1');
    ks.fs_setxattr('/home/persist-xattr/file.txt', 'security.selinux', 'unconfined_u');
    expect(ks.fs_getxattr('/home/persist-xattr/file.txt', 'user.tag')).toBe('v1');
    expect(ks.fs_getxattr('/home/persist-xattr/file.txt', 'security.selinux')).toBe('unconfined_u');
    expect(ks.fs_getxattr('/home/persist-xattr/file.txt', 'missing')).toBeUndefined();
    const names = JSON.parse(ks.fs_listxattr('/home/persist-xattr/file.txt')) as string[];
    expect(names.sort()).toEqual(['security.selinux', 'user.tag']);
    expect(ks.fs_removexattr('/home/persist-xattr/file.txt', 'user.tag')).toBe(true);
    expect(ks.fs_removexattr('/home/persist-xattr/file.txt', 'user.tag')).toBe(false);
    expect(ks.fs_getxattr('/home/persist-xattr/file.txt', 'user.tag')).toBeUndefined();
  });

  it('snapshot is deterministic: same input → same JSON', () => {
    const setup = (workdir: string) => {
      const k = mkKernel(workdir);
      k.fs_write_file_str(`${k.workdir}/a.txt`, 'A');
      k.fs_write_file_str(`${k.workdir}/b.txt`, 'B');
      k.fs_mkdir(`${k.workdir}/sub`, true);
      k.fs_write_file_str(`${k.workdir}/sub/c.txt`, 'C');
      return k;
    };
    const k1 = setup('persist-7a');
    const k2 = setup('persist-7b');
    const json1 = (k1 as unknown as { export: (path?: string) => string }).export(k1.workdir);
    const json2 = (k2 as unknown as { export: (path?: string) => string }).export(k2.workdir);
    // Strip mtimes recursively before comparing — two separate
    // kernel constructions land in slightly different f64 wall-
    // clock ticks. The MODE bits + contents + structure should
    // be byte-identical.
    const stripMtimes = (v: unknown): unknown => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return v.map(stripMtimes);
      const out: Record<string, unknown> = {};
      for (const [k, vv] of Object.entries(v as Record<string, unknown>)) {
        if (k === 'mtime') continue;
        out[k] = stripMtimes(vv);
      }
      return out;
    };
    expect(stripMtimes(JSON.parse(json1))).toEqual(stripMtimes(JSON.parse(json2)));
  });
});
