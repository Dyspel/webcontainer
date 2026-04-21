/**
 * Regression tests for filename-based worker_threads.Worker spawn.
 *
 * Vite 5+ tinypool and Piscina spawn workers via
 *   new Worker(new URL('./worker.js', import.meta.url).pathname, {...})
 *
 * The emulation previously threw "filename-based workers require a
 * runtime hook" because the builtin layer had no access to the
 * NodeRuntime's require/eval path.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'project'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const module = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(module);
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
  } catch {}
  reader.releaseLock();
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

describe('worker_threads: filename-based Worker', () => {
  it('spawns a worker from a file path, exchanges messages, exits cleanly', async () => {
    // Write the worker file into the VFS.
    const workerSrc = `
const { parentPort, workerData } = require('worker_threads');
parentPort.on('message', (msg) => {
  if (msg.cmd === 'add') {
    parentPort.postMessage({ result: msg.a + msg.b, init: workerData.seed });
    parentPort.close();
  }
});
`;
    kernel.fs_write_file_str(kernel.workdir + '/add-worker.js', workerSrc);

    const driver = `
const { Worker } = require('worker_threads');
const path = require('path');
const w = new Worker(path.join(process.cwd(), 'add-worker.js'), {
  workerData: { seed: 7 },
});
w.on('message', (msg) => {
  process.stdout.write(JSON.stringify(msg));
  process.exit(0);
});
w.on('error', (err) => {
  process.stderr.write('worker-error:' + (err.message || String(err)));
  process.exit(2);
});
w.postMessage({ cmd: 'add', a: 3, b: 4 });
`;
    const proc = manager.spawn('node', ['-e', driver], kernel.workdir);
    const out = await readAllOutput(proc);
    expect(await proc.exit).toBe(0);
    expect(JSON.parse(out)).toEqual({ result: 7, init: 7 });
  }, 10_000);

  it('worker_threads reports isMainThread=false inside the worker module', async () => {
    const workerSrc = `
const wt = require('worker_threads');
wt.parentPort.postMessage({ isMain: wt.isMainThread, tid: wt.threadId });
wt.parentPort.close();
`;
    kernel.fs_write_file_str(kernel.workdir + '/role-worker.js', workerSrc);

    const driver = `
const { Worker, isMainThread } = require('worker_threads');
const path = require('path');
const w = new Worker(path.join(process.cwd(), 'role-worker.js'));
w.on('message', (msg) => {
  process.stdout.write(JSON.stringify({ mainIsMain: isMainThread, worker: msg }));
  process.exit(0);
});
`;
    const proc = manager.spawn('node', ['-e', driver], kernel.workdir);
    const out = await readAllOutput(proc);
    expect(await proc.exit).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.mainIsMain).toBe(true);
    expect(parsed.worker.isMain).toBe(false);
    expect(typeof parsed.worker.tid).toBe('number');
    expect(parsed.worker.tid).toBeGreaterThan(0);
  }, 10_000);

  it('worker file can require its own relative helpers', async () => {
    kernel.fs_mkdir(kernel.workdir + '/helpers', true);
    kernel.fs_write_file_str(kernel.workdir + '/helpers/double.js', 'module.exports = (n) => n * 2;\n');

    const workerSrc = `
const double = require('./helpers/double');
const { parentPort } = require('worker_threads');
parentPort.on('message', (n) => { parentPort.postMessage(double(n)); parentPort.close(); });
`;
    kernel.fs_write_file_str(kernel.workdir + '/rel-worker.js', workerSrc);

    const driver = `
const { Worker } = require('worker_threads');
const path = require('path');
const w = new Worker(path.join(process.cwd(), 'rel-worker.js'));
w.on('message', (msg) => { process.stdout.write(String(msg)); process.exit(0); });
w.on('error', (err) => { process.stderr.write('err:' + err.message); process.exit(2); });
w.postMessage(21);
`;
    const proc = manager.spawn('node', ['-e', driver], kernel.workdir);
    const out = await readAllOutput(proc);
    expect(await proc.exit).toBe(0);
    expect(out).toBe('42');
  }, 10_000);
});
