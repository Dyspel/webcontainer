/**
 * Phase 5 — module invalidation (the require-cache half of HMR).
 *
 * Exit criterion for Phase 5 mentions "edit file → invalidate one
 * module → re-execute → next require sees new contents." This file
 * pins that half. The listener-notification half (ws-backed
 * dev-server → browser client tells the page to fetch the new
 * module) is wired through the upgrade path landed in Phase 4 and
 * remains a dev-server integration detail rather than a runtime
 * primitive.
 *
 * The test keeps a single NodeRuntime alive across two require
 * calls with a VFS mutation in between. We can't use `node -e` for
 * this because each spawn creates a fresh runtime with a fresh
 * module cache — the invalidation primitive only matters inside one
 * long-lived runtime.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'phase5'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const mod = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(mod);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

describe('Phase 5 — HMR: module-cache invalidation', () => {
  it('process._wcInvalidate forces a re-read on the next require', async () => {
    const dir = `${kernel.workdir}/hmr1`;
    kernel.fs_mkdir(dir, true);
    kernel.fs_write_file_str(`${dir}/mod.cjs`, 'module.exports = { v: "v1" };');

    // One long-lived runtime executes the whole sequence. Each
    // spawn creates a new runtime with a fresh cache, which is why
    // this test has to stay inside a single `node -e` call instead
    // of chaining spawns.
    const script = `
const path = '${dir}/mod.cjs';
const fs = require('fs');

const before = require(path);
process.stdout.write('before=' + before.v + '\\n');

fs.writeFileSync(path, 'module.exports = { v: "v2" };');
const cached = require(path);
process.stdout.write('cached=' + cached.v + '\\n');

process._wcInvalidate(path);
const fresh = require(path);
process.stdout.write('fresh=' + fresh.v + '\\n');
`;
    const proc = manager.spawn('node', ['-e', script], dir);
    const out = await readAllOutput(proc);

    expect(out).toContain('before=v1');
    expect(out).toContain('cached=v1');  // cache hides the write
    expect(out).toContain('fresh=v2');   // invalidation re-reads
  });

  it('invalidation only affects the named path; other cache entries stay', async () => {
    // Pins that we aren't accidentally clearing the whole cache.
    const dir = `${kernel.workdir}/hmr2`;
    kernel.fs_mkdir(dir, true);
    kernel.fs_write_file_str(`${dir}/a.cjs`, 'module.exports = "a1";');
    kernel.fs_write_file_str(`${dir}/b.cjs`, 'module.exports = "b1";');

    const script = `
const a = require('${dir}/a.cjs');
const b = require('${dir}/b.cjs');
process.stdout.write('first=' + a + ',' + b + '\\n');

const fs = require('fs');
fs.writeFileSync('${dir}/a.cjs', 'module.exports = "a2";');
fs.writeFileSync('${dir}/b.cjs', 'module.exports = "b2";');
process._wcInvalidate('${dir}/a.cjs');

// a should refresh; b should still be cached.
const a2 = require('${dir}/a.cjs');
const b2 = require('${dir}/b.cjs');
process.stdout.write('second=' + a2 + ',' + b2 + '\\n');
`;
    const proc = manager.spawn('node', ['-e', script], dir);
    const out = await readAllOutput(proc);

    expect(out).toContain('first=a1,b1');
    expect(out).toContain('second=a2,b1');
  });
});
