/**
 * Regression lock (B12): a process.exit(N) that unwinds through an ASYNC
 * boundary (promise/timer callback) must exit with N, not be clobbered to 1.
 *
 * Found driving `next build`: next's CLI calls process.exit(0) inside an
 * async_hooks-bound callback, so the ProcessExitError escaped executeScript's
 * sync try/catch and hit the unhandled-rejection handler, which called
 * forceExit(1) — turning a SUCCESSFUL build's exit(0) into exit(1).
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
  kernel = new mod.Kernel('asyncexit'); manager = new WorkerManager(kernel);
}, 30_000);

describe('async process.exit(N) honored (B12)', () => {
  it('process.exit(0) from a promise callback exits 0 (was clobbered to 1)', async () => {
    const proc = manager.spawn('node', ['-e', "Promise.resolve().then(() => process.exit(0));"], kernel.workdir);
    const code = await proc.exit;
    expect(code).toBe(0);
  });

  it('process.exit(3) from a promise callback exits 3 (non-zero code honored)', async () => {
    const proc = manager.spawn('node', ['-e', "Promise.resolve().then(() => { process.exit(3); });"], kernel.workdir);
    const code = await proc.exit;
    expect(code).toBe(3);
  });
});
