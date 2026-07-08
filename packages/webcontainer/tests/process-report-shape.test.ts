/**
 * Regression lock (B11): process.report.getReport() must return a
 * Node-shaped object with `.header.glibcVersionRuntime`. rollup's
 * dist/native.js computes libc via
 *   !process.report.getReport().header.glibcVersionRuntime
 * to select its platform binding; the previous stub returned '' (empty
 * string), so `.header` was undefined and rollup threw before it could
 * load — blocking `vite build` entirely.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
let kernel: KernelWasm; let manager: WorkerManager;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const mod = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm;
  };
  await mod.default(compiled);
  kernel = new mod.Kernel('rep'); manager = new WorkerManager(kernel);
}, 30_000);

async function collect(proc: { output: ReadableStream<string> }): Promise<string> {
  const r = proc.output.getReader(); const c: string[] = [];
  try { while (true) { const { done, value } = await r.read(); if (done) break; if (value) c.push(value); } } catch { /**/ }
  try { r.releaseLock(); } catch { /**/ } return c.join('');
}

describe('process.report.getReport() Node-shaped (B11)', () => {
  it('getReport() returns an object with header.glibcVersionRuntime (was empty string)', async () => {
    const script =
      "const r=process.report.getReport();" +
      "console.log('SHAPE '+JSON.stringify({t:typeof r,h:typeof (r&&r.header),g:typeof (r&&r.header&&r.header.glibcVersionRuntime)}));" +
      // rollup's exact isMusl expression must not throw:
      "let threw=false;try{void (!process.report.getReport().header.glibcVersionRuntime);}catch(e){threw=true;}" +
      "console.log('ISMUSL_OK '+(!threw));";
    const proc = manager.spawn('node', ['-e', script], kernel.workdir);
    const out = await collect(proc);
    await proc.exit;
    const m = out.match(/SHAPE (\{.*\})/);
    expect(m, `no SHAPE line:\n${out}`).toBeTruthy();
    const s = JSON.parse(m![1]) as { t: string; h: string; g: string };
    expect(s.t).toBe('object');
    expect(s.h).toBe('object');
    expect(s.g).toBe('string');       // was: undefined (RED)
    expect(out).toContain('ISMUSL_OK true');
  });
});
