/**
 * Regression tests for node REPL (node with no args).
 * The user reported: "node REPL still doesn't allow typing commands, hangs".
 *
 * These tests run against the real kernel + WorkerManager so we catch
 * plumbing bugs at the boundary between host stdin (proc.input
 * WritableStream) and runtime stdin (process.stdin Readable).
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

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

/** Read output chunks until predicate fires or timeout elapses. */
async function readUntil(
  proc: { output: ReadableStream<string> },
  pred: (acc: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const reader = proc.output.getReader();
  let acc = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const timeRemaining = deadline - Date.now();
      const race = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) =>
          setTimeout(() => r({ done: true, value: undefined }), timeRemaining),
        ),
      ]);
      if (race.done) break;
      if (race.value) acc += race.value;
      if (pred(acc)) return acc;
    }
    return acc;
  } finally {
    reader.releaseLock();
  }
}

describe('node REPL', () => {
  it('prints welcome banner when spawned with no args', async () => {
    const proc = manager.spawn('node', [], kernel.workdir);
    const banner = await readUntil(proc, (s) => s.includes('> '), 5000);
    expect(banner).toMatch(/Welcome to Node\.js \(WebContainer\)/);
    expect(banner).toContain('> ');
    // Clean up so later tests can run
    const writer = proc.input.getWriter();
    await writer.write('.exit\n');
    writer.releaseLock();
    await proc.exit;
  }, 10_000);

  it('evaluates 1+1 and prints 2', async () => {
    const proc = manager.spawn('node', [], kernel.workdir);
    await readUntil(proc, (s) => s.includes('> '), 5000);
    const writer = proc.input.getWriter();
    await writer.write('1 + 1\n');
    const result = await readUntil(
      proc,
      (s) => s.includes('\n> ') && /\b2\b/.test(s.split('\n> ').at(-2) ?? ''),
      5000,
    );
    // The result line appears between the first '> ' and the next '> '.
    // Strip ANSI color codes util.inspect may add.
    const clean = result.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    expect(clean).toMatch(/\b2\b/);
    await writer.write('.exit\n');
    writer.releaseLock();
    expect(await proc.exit).toBe(0);
  }, 10_000);

  it('echoes string literal result', async () => {
    const proc = manager.spawn('node', [], kernel.workdir);
    await readUntil(proc, (s) => s.includes('> '), 5000);
    const writer = proc.input.getWriter();
    await writer.write('"hello"\n');
    const result = await readUntil(
      proc,
      (s) => s.includes('hello') && s.lastIndexOf('> ') > s.indexOf('hello'),
      5000,
    );
    const clean = result.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    expect(clean).toContain('hello');
    await writer.write('.exit\n');
    writer.releaseLock();
    expect(await proc.exit).toBe(0);
  }, 10_000);

  it('.exit cleanly terminates the REPL', async () => {
    const proc = manager.spawn('node', [], kernel.workdir);
    await readUntil(proc, (s) => s.includes('> '), 5000);
    const writer = proc.input.getWriter();
    await writer.write('.exit\n');
    writer.releaseLock();
    const code = await proc.exit;
    expect(code).toBe(0);
  }, 10_000);
});
