/**
 * Parity contract — filesystem behavior rows (P0 verification debt).
 * Verifies mount(symlink/empty-dir) + readFile encodings + readdir buffer
 * variant against the real kernel, flipping ◐ rows in docs/PARITY-CONTRACT.md.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const bytes = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(bytes);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}

describe('parity contract: readFile encodings', () => {
  it('readFile honors hex and base64 encodings', async () => {
    const c = newContainer('pc-enc');
    await c.mount({ 'b.bin': { file: { contents: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) } } });
    expect(await c.fs.readFile(`${c.workdir}/b.bin`, 'hex')).toBe('deadbeef');
    expect(await c.fs.readFile(`${c.workdir}/b.bin`, 'base64')).toBe('3q2+7w==');
    const raw = await c.fs.readFile(`${c.workdir}/b.bin`);
    expect(raw).toBeInstanceOf(Uint8Array);
    expect(Array.from(raw as Uint8Array)).toEqual([0xde, 0xad, 0xbe, 0xef]);
  });
});

describe('parity contract: readdir buffer encoding', () => {
  it('readdir({encoding:"buffer"}) returns Uint8Array names', async () => {
    const c = newContainer('pc-rdbuf');
    await c.mount({ 'x.txt': { file: { contents: 'x' } }, 'y.txt': { file: { contents: 'y' } } });
    const names = await c.fs.readdir(c.workdir, { encoding: 'buffer' });
    expect(Array.isArray(names)).toBe(true);
    expect(names.every((n) => n instanceof Uint8Array)).toBe(true);
    const decoded = (names as Uint8Array[]).map((n) => new TextDecoder().decode(n)).sort();
    expect(decoded).toEqual(['x.txt', 'y.txt']);
  });
});

describe('parity contract: mount symlink + empty directory nodes', () => {
  it('mounts an empty directory node', async () => {
    const c = newContainer('pc-empty');
    await c.mount({ 'emptydir': { directory: {} }, 'f.txt': { file: { contents: 'hi' } } });
    const entries = await c.fs.readdir(c.workdir);
    expect(entries).toContain('emptydir');
    expect(entries).toContain('f.txt');
  });

  it('mounts a symlink node and it resolves to its target', async () => {
    const c = newContainer('pc-symlink');
    await c.mount({
      'real.txt': { file: { contents: 'TARGET_CONTENT' } },
      'link.txt': { file: { symlink: 'real.txt' } },
    });
    // Reading through the symlink should yield the target's contents.
    const viaLink = await c.fs.readFile(`${c.workdir}/link.txt`, 'utf8');
    expect(viaLink).toBe('TARGET_CONTENT');
  });
});
