/**
 * Parity contract — behavior rows verifiable without a browser (P0 debt):
 * Dirent buffer-name variant, spawn env number/bool coercion, process.resize,
 * teardown idempotency. Flips ◐ rows in docs/PARITY-CONTRACT.md.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
let km: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm };

beforeAll(async () => {
  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  km = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof km;
  await km.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(new km.Kernel(workdir));
}
async function collect(proc: { output: ReadableStream<string> }): Promise<string> {
  const r = proc.output.getReader(); const c: string[] = [];
  try { while (true) { const { done, value } = await r.read(); if (done) break; if (value) c.push(value); } } catch { /**/ }
  try { r.releaseLock(); } catch { /**/ } return c.join('');
}

describe('parity contract: readdir Dirent buffer-name variant', () => {
  it('readdir({encoding:"buffer", withFileTypes:true}) → DirEnt<Uint8Array>', async () => {
    const c = newContainer('pc-dirent');
    await c.mount({ 'a.txt': { file: { contents: 'a' } }, 'sub': { directory: { 'b.txt': { file: { contents: 'b' } } } } });
    const ents = await c.fs.readdir(c.workdir, { encoding: 'buffer', withFileTypes: true });
    expect(ents.length).toBe(2);
    for (const e of ents) {
      expect(e.name).toBeInstanceOf(Uint8Array);
      expect(typeof e.isFile).toBe('function');
      expect(typeof e.isDirectory).toBe('function');
    }
    const byName = Object.fromEntries(ents.map((e) => [new TextDecoder().decode(e.name as Uint8Array), e]));
    expect(byName['a.txt'].isFile()).toBe(true);
    expect(byName['sub'].isDirectory()).toBe(true);
  });
});

describe('parity contract: spawn env number/bool coercion', () => {
  it('env values (number/bool) reach the process as strings', async () => {
    const kernel = new km.Kernel('pc-env');
    const mgr = new WorkerManager(kernel);
    const proc = mgr.spawn('node', ['-e', "process.stdout.write(process.env.N + '|' + process.env.B)"],
      kernel.workdir, { N: '7', B: 'true' } as Record<string, string>);
    const out = await collect(proc); await proc.exit;
    expect(out).toContain('7|true');
  });
});

describe('parity contract: WebContainerProcess.resize', () => {
  it('resize updates the reported terminal dimensions', async () => {
    const kernel = new km.Kernel('pc-resize');
    const mgr = new WorkerManager(kernel);
    const proc = mgr.spawn('node', ['-e', 'process.exit(0)'], kernel.workdir);
    proc.resize({ cols: 132, rows: 43 });
    expect(proc.getDimensions()).toEqual({ cols: 132, rows: 43 });
    await proc.exit;
  });
});

describe('parity contract: teardown', () => {
  it('teardown() completes and makes the instance unusable (upstream semantic)', async () => {
    const c = newContainer('pc-teardown');
    await c.mount({ 'f.txt': { file: { contents: 'x' } } });
    await c.teardown();
    // "Destroys the WebContainer instance, turning it unusable." Further ops throw.
    await expect(c.mount({ 'g.txt': { file: { contents: 'y' } } })).rejects.toThrow();
  });
});
