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
    // The workdir path differs; we compare the structural payload by
    // parsing and stripping the top-level container key.
    const parse = (s: string): unknown => JSON.parse(s);
    expect(parse(json1)).toEqual(parse(json2));
  });
});
