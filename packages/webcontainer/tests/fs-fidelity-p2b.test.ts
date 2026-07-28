/**
 * P2b — FileSystemAPI fidelity (three PARITY-CONTRACT `~` rows → `✓`):
 *
 *   1. REAL VFS fs.watch — a write from a spawned GUEST PROCESS
 *      (`node -e "fs.writeFileSync(...)"`) fires a host `container.fs.watch`
 *      listener, via the cross-realm __wcFsWatcherBridge (host now subscribes,
 *      not just publishes). Previously host watchers only saw host-side
 *      container.fs.* calls.
 *   2. writeFile(data:string, {encoding}) honored — hex / base64 strings are
 *      decoded to bytes before storage (was: option ignored, literal stored).
 *   3. export {includes,excludes} real `**` glob over full relative paths.
 *
 * Runs through the real WASM kernel (same manual-boot pattern as
 * stackblitz-parity-api.test.ts).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let kernelModule: {
  default: (m: WebAssembly.Module) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
};

beforeAll(async () => {
  const bytes = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(bytes);
  kernelModule = (await import(/* @vite-ignore */ join(__dirname, '../wasm/webcontainer_kernel.js'))) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('P2b(1): real VFS fs.watch — guest-process writes fire host watchers', () => {
  it('a spawned node writeFileSync fires container.fs.watch', async () => {
    const container = newContainer('p2b-watch');
    await container.mount({ 'seed.txt': { file: { contents: 'seed\n' } } });
    const workdir = container.workdir;
    const target = `${workdir}/guest_written.txt`;

    const events: Array<{ type: string; name: string | Uint8Array }> = [];
    const watcher = container.fs.watch(workdir, (type, name) => {
      events.push({ type, name });
    });

    // Guest process mutates the VFS directly through the kernel (NOT via
    // container.fs.*). Only a real bridge subscription surfaces this.
    const proc = await container.spawn('node', [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(target)}, 'from-guest')`,
    ]);
    const exit = await proc.exit;
    expect(exit).toBe(0);

    // Host fan-out is synchronous at publish time, but give the spawn
    // teardown a tick to settle before asserting.
    for (let i = 0; i < 20 && events.length === 0; i++) await sleep(25);
    watcher.close();

    // The write really landed...
    const readBack = await container.fs.readFile(target, 'utf8');
    expect(readBack).toBe('from-guest');
    // ...and the host watcher saw it.
    expect(events.length, 'host fs.watch never fired for a guest write').toBeGreaterThan(0);
    const names = events.map((e) => String(e.name));
    expect(names.some((n) => n.includes('guest_written.txt'))).toBe(true);
  }, 30_000);
});

describe('P2b(2): writeFile honors the encoding option', () => {
  it('hex string writes decoded bytes; base64 string round-trips to utf8', async () => {
    const container = newContainer('p2b-enc');
    await container.mount({});
    const workdir = container.workdir;

    await container.fs.writeFile(`${workdir}/hex.bin`, 'deadbeef', 'hex');
    const hexBytes = await container.fs.readFile(`${workdir}/hex.bin`);
    expect(Array.from(hexBytes as Uint8Array)).toEqual([0xde, 0xad, 0xbe, 0xef]);

    await container.fs.writeFile(`${workdir}/b64.txt`, 'SGVsbG8=', { encoding: 'base64' });
    const text = await container.fs.readFile(`${workdir}/b64.txt`, 'utf8');
    expect(text).toBe('Hello');

    // Control: default utf8 stores the literal characters.
    await container.fs.writeFile(`${workdir}/plain.txt`, 'deadbeef');
    expect(await container.fs.readFile(`${workdir}/plain.txt`, 'utf8')).toBe('deadbeef');
  }, 20_000);
});

describe('P2b(3): export includes/excludes real `**` glob', () => {
  const nested = {
    'a.json': { file: { contents: '1' } },
    'top.js': { file: { contents: '2' } },
    src: {
      directory: {
        'b.json': { file: { contents: '3' } },
        'c.js': { file: { contents: '4' } },
        deep: { directory: { 'd.json': { file: { contents: '5' } } } },
      },
    },
    node_modules: {
      directory: { pkg: { directory: { 'index.js': { file: { contents: '6' } } } } },
    },
  };

  function paths(tree: Record<string, unknown>, prefix = '', out: string[] = []): string[] {
    for (const [name, node] of Object.entries(tree)) {
      const p = prefix ? `${prefix}/${name}` : name;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (node && (node as any).directory) paths((node as any).directory, p, out);
      else out.push(p);
    }
    return out;
  }

  it('includes `**/*.json` keeps every json at any depth, drops js', async () => {
    const container = newContainer('p2b-glob-1');
    await container.mount(nested);
    const tree = await container.export(undefined, { includes: ['**/*.json'] }) as Record<string, unknown>;
    const files = paths(tree).sort();
    expect(files).toEqual(['a.json', 'src/b.json', 'src/deep/d.json']);
  }, 20_000);

  it('excludes `node_modules/**` drops the whole subtree', async () => {
    const container = newContainer('p2b-glob-2');
    await container.mount(nested);
    const tree = await container.export(undefined, { excludes: ['node_modules/**'] }) as Record<string, unknown>;
    const files = paths(tree).sort();
    expect(files).toEqual(['a.json', 'src/b.json', 'src/c.js', 'src/deep/d.json', 'top.js']);
    expect(tree['node_modules']).toBeUndefined();
  }, 20_000);

  it('includes `src/**` keeps only the src subtree', async () => {
    const container = newContainer('p2b-glob-3');
    await container.mount(nested);
    const tree = await container.export(undefined, { includes: ['src/**'] }) as Record<string, unknown>;
    const files = paths(tree).sort();
    expect(files).toEqual(['src/b.json', 'src/c.js', 'src/deep/d.json']);
  }, 20_000);
});
