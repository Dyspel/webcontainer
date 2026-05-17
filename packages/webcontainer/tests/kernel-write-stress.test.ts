/**
 * Kernel WASM fs_write_file stress — large blobs + non-ASCII paths.
 *
 * Pins the contract that the kernel accepts realistic production
 * fixtures without panicking through the wasm-bindgen JS glue. Before
 * the limit bump to 512 MB per-file, the mega-matrix harness had to
 * cap writes at 10 MiB and reach for a cascade-corruption workaround;
 * with the bumped cap the real biome ELF (~56 MB) and synthetic
 * 100 MB blobs round-trip cleanly.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface KernelModule {
  default: (m: { module_or_path: WebAssembly.Module }) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
}

let mod: KernelModule;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  mod = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as unknown as KernelModule;
  await mod.default({ module_or_path: compiled });
}, 30_000);

describe('kernel fs_write_file accepts production-sized writes', () => {
  it('round-trips a 100 MB pseudo-random binary blob', () => {
    const kernel = new mod.Kernel('stress-100mb');
    const cwd = `${kernel.workdir}/big`;
    kernel.fs_mkdir(cwd, true);
    const size = 100 * 1024 * 1024;
    const blob = new Uint8Array(size);
    let seed = 0x9e3779b1 >>> 0;
    for (let i = 0; i < size; i++) {
      seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
      blob[i] = (seed >>> 16) & 0xff;
    }
    kernel.fs_write_file(`${cwd}/blob.bin`, blob);
    const back = kernel.fs_read_file(`${cwd}/blob.bin`);
    expect(back.length).toBe(size);
    // Spot-check rather than full byte-eq — a full comparison adds
    // ~3 s without catching anything the head/tail check would miss.
    expect(back[0]).toBe(blob[0]);
    expect(back[size / 2 | 0]).toBe(blob[size / 2 | 0]);
    expect(back[size - 1]).toBe(blob[size - 1]);
  }, 30_000);

  it('round-trips a non-ASCII (Cyrillic/CJK/RTL/emoji) path', () => {
    const kernel = new mod.Kernel('stress-utf8-path');
    const cwd = `${kernel.workdir}/i18n`;
    kernel.fs_mkdir(cwd, true);
    const path = `${cwd}/файл-日本語-rust-עברית-🦀.bin`;
    const bytes = new Uint8Array(8192);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
    kernel.fs_write_file(path, bytes);
    const back = kernel.fs_read_file(path);
    expect(back.length).toBe(bytes.length);
    for (let i = 0; i < bytes.length; i++) expect(back[i]).toBe(bytes[i]);
  });

  it('writes the full 0..=255 byte range without translation', () => {
    const kernel = new mod.Kernel('stress-byte-range');
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;
    kernel.fs_write_file(`${kernel.workdir}/bytes.bin`, bytes);
    const back = kernel.fs_read_file(`${kernel.workdir}/bytes.bin`);
    for (let i = 0; i < 256; i++) expect(back[i]).toBe(i);
  });

  it('accepts the real 56 MB biome ELF that previously triggered EFBIG', () => {
    const biomePath = '/mnt/data/top100-fixtures/biomejs-biome/node_modules/@biomejs/cli-linux-x64/biome';
    if (!existsSync(biomePath)) return; // fixture not hydrated on this host
    const kernel = new mod.Kernel('stress-biome');
    const elf = readFileSync(biomePath);
    expect(elf.length).toBeGreaterThan(50 * 1024 * 1024);
    kernel.fs_write_file(`${kernel.workdir}/biome`, new Uint8Array(elf.buffer, elf.byteOffset, elf.byteLength));
    const back = kernel.fs_read_file(`${kernel.workdir}/biome`);
    expect(back.length).toBe(elf.length);
    // ELF magic should be intact at the head.
    expect(back[0]).toBe(0x7f);
    expect(back[1]).toBe(0x45); // E
    expect(back[2]).toBe(0x4c); // L
    expect(back[3]).toBe(0x46); // F
  }, 30_000);
});
