/**
 * StackBlitz-parity coverage for container.fs (FileSystemAPI).
 *
 * Methods StackBlitz exposes that downstream code relies on:
 *   - readFile(path, encoding?)
 *   - writeFile(path, contents, options?)
 *   - readdir(path, options?)
 *   - mkdir(path, options?)
 *   - rm(path, options?)
 *   - rename(old, new)
 *   - watch(path, options?, listener)
 *
 * Verified end-to-end via the real WebContainer (kernel loaded manually
 * to bypass boot()'s browser-specific fetch).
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
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}

describe('container.fs.readFile / writeFile', () => {
  it('writeFile then readFile round-trips a string', async () => {
    const c = newContainer('fs-rwstring');
    await c.fs.writeFile('/note.txt', 'hello world');
    const got = await c.fs.readFile('/note.txt', 'utf-8');
    expect(got).toBe('hello world');
  });

  it('readFile without encoding returns a Uint8Array', async () => {
    const c = newContainer('fs-binary');
    await c.fs.writeFile('/bin', new Uint8Array([1, 2, 3, 4]));
    const got = await c.fs.readFile('/bin');
    expect(got).toBeInstanceOf(Uint8Array);
    expect(Array.from(got as Uint8Array)).toEqual([1, 2, 3, 4]);
  });

  it('readFile on a missing path rejects with ENOENT', async () => {
    const c = newContainer('fs-enoent');
    await expect(c.fs.readFile('/does/not/exist', 'utf-8')).rejects.toThrow();
  });
});

describe('container.fs.readdir', () => {
  it('lists children of a mounted directory', async () => {
    const c = newContainer('fs-readdir');
    await c.mount({
      a: { file: { contents: '1' } },
      b: { file: { contents: '2' } },
      sub: { directory: { 'c.txt': { file: { contents: '3' } } } },
    });
    // Mounted tree lands at the workdir (`/home/<workdir>`), not the
    // global root.
    const entries = await c.fs.readdir('/home/fs-readdir');
    expect(entries.sort()).toEqual(['a', 'b', 'sub']);
  });

  it('withFileTypes returns Dirent-like objects', async () => {
    const c = newContainer('fs-readdir-types');
    await c.mount({
      a: { file: { contents: '1' } },
      sub: { directory: {} },
    });
    const entries = await c.fs.readdir('/home/fs-readdir-types', { withFileTypes: true });
    expect(Array.isArray(entries)).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const map = Object.fromEntries((entries as any[]).map((e) => [e.name, { dir: e.isDirectory(), file: e.isFile() }]));
    expect(map['a'].file).toBe(true);
    expect(map['sub'].dir).toBe(true);
  });
});

describe('container.fs.mkdir / rm / rename', () => {
  it('mkdir creates a directory', async () => {
    const c = newContainer('fs-mkdir');
    await c.fs.mkdir('/newdir');
    const entries = await c.fs.readdir('/');
    expect(entries).toContain('newdir');
  });

  it('mkdir({recursive: true}) creates nested directories', async () => {
    const c = newContainer('fs-mkdir-rec');
    await c.fs.mkdir('/a/b/c', { recursive: true });
    const entries = await c.fs.readdir('/a/b');
    expect(entries).toContain('c');
  });

  it('rm deletes a file', async () => {
    const c = newContainer('fs-rm-file');
    await c.fs.writeFile('/tmp.txt', 'x');
    await c.fs.rm('/tmp.txt');
    const entries = await c.fs.readdir('/');
    expect(entries).not.toContain('tmp.txt');
  });

  it('rm({recursive: true}) deletes a non-empty directory', async () => {
    const c = newContainer('fs-rm-recursive');
    await c.fs.mkdir('/d');
    await c.fs.writeFile('/d/a', '1');
    await c.fs.writeFile('/d/b', '2');
    await c.fs.rm('/d', { recursive: true });
    const entries = await c.fs.readdir('/');
    expect(entries).not.toContain('d');
  });

  it('rename moves a file', async () => {
    const c = newContainer('fs-rename');
    await c.fs.writeFile('/old', 'data');
    await c.fs.rename('/old', '/new');
    const entries = await c.fs.readdir('/');
    expect(entries).toContain('new');
    expect(entries).not.toContain('old');
    expect(await c.fs.readFile('/new', 'utf-8')).toBe('data');
  });
});

describe('container.fs.watch', () => {
  it('fires the listener on writeFile of the watched path', async () => {
    const c = newContainer('fs-watch');
    await c.fs.writeFile('/watched.txt', 'before');
    const events: Array<{ event: string; filename: string }> = [];
    const watcher = c.fs.watch('/watched.txt', (event, filename) => {
      events.push({ event: event as string, filename: filename as string });
    });
    try {
      await c.fs.writeFile('/watched.txt', 'after');
      // Give the watcher a tick to flush
      await new Promise((r) => setTimeout(r, 50));
      expect(events.length).toBeGreaterThan(0);
    } finally {
      watcher.close();
    }
  });

  it('returned watcher.close() unsubscribes', async () => {
    const c = newContainer('fs-watch-close');
    let fired = 0;
    const watcher = c.fs.watch('/w', () => { fired++; });
    await c.fs.writeFile('/w', 'first');
    await new Promise((r) => setTimeout(r, 50));
    const baseline = fired;
    watcher.close();
    await c.fs.writeFile('/w', 'second');
    await new Promise((r) => setTimeout(r, 50));
    expect(fired).toBe(baseline);
  });
});
