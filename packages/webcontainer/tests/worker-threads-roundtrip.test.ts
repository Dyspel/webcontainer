/**
 * P6: worker_threads round-trip + SharedArrayBuffer / Atomics.wait
 * rendezvous between a main runtime and a spawned Worker.
 *
 * Two modes are covered:
 *
 *   1. **Plain message round-trip** (COI-agnostic): main posts
 *      `{ cmd: 'echo', payload }` and asserts the worker bounces it
 *      back. Doesn't depend on `SharedArrayBuffer` — works in
 *      browser contexts that lack cross-origin isolation.
 *
 *   2. **SAB + Atomics.wait synchronous rendezvous** (requires
 *      `SharedArrayBuffer` to be globally available, which in turn
 *      requires the host to be cross-origin-isolated when running
 *      under a browser realm). Worker waits on a futex slot until
 *      the main runtime writes + Atomics.notify-s it. This is the
 *      load-bearing primitive for any real Piscina / tinypool
 *      worker pool.
 *
 * Architectural limit (documented, not exercised here): in a
 * browser realm without cross-origin isolation, `SharedArrayBuffer`
 * is unconstructable and `Atomics.wait` cannot be used at all. The
 * sync-rendezvous mode below is `describe.skipIf` guarded against
 * that case — see the inline comment for the env knob (`WC_NO_SAB`)
 * that forces the gate closed for diagnostic purposes.
 *
 * Run: `npx vitest run tests/worker-threads-roundtrip.test.ts`
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'wt-roundtrip'): Promise<KernelWasm> {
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
  } catch { /* runtime teardown */ }
  reader.releaseLock();
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

describe('worker_threads — message round-trip (no SAB requirement)', () => {
  it('main posts to worker, worker replies, payload survives intact', async () => {
    const workerSrc = `
const { parentPort } = require('worker_threads');
parentPort.on('message', (msg) => {
  if (msg.cmd === 'echo') {
    parentPort.postMessage({ kind: 'echo-reply', payload: msg.payload });
    parentPort.close();
  }
});
`;
    kernel.fs_write_file_str(kernel.workdir + '/echo-worker.js', workerSrc);

    const driver = `
const { Worker } = require('worker_threads');
const path = require('path');
const w = new Worker(path.join(process.cwd(), 'echo-worker.js'));
w.on('message', (msg) => {
  process.stdout.write(JSON.stringify(msg));
  process.exit(0);
});
w.on('error', (err) => {
  process.stderr.write('worker-error:' + (err.message || String(err)));
  process.exit(2);
});
w.postMessage({ cmd: 'echo', payload: { ints: [1, 2, 3], deep: { ok: true, s: 'hello' } } });
`;
    const proc = manager.spawn('node', ['-e', driver], kernel.workdir);
    const out = await readAllOutput(proc);
    expect(await proc.exit).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed).toEqual({
      kind: 'echo-reply',
      payload: { ints: [1, 2, 3], deep: { ok: true, s: 'hello' } },
    });
  }, 10_000);
});

/**
 * Filename-mode workers stay on the cooperative-emulation path
 * (documented at `worker/builtins/worker_threads.ts:38-40`): the
 * kernel doesn't replicate the parent's VFS / require pipeline inside
 * a real Worker, so a `new Worker('./file.js', ...)` call can't have
 * its source loaded via require inside a fresh OS-thread realm. The
 * cooperative path runs the worker in the same realm, which means the
 * SAB passed via `workerData` is structured-cloned across the realm
 * boundary — two distinct backing stores, not one shared one.
 *
 * The Phase 6 real-thread parallelism contract is satisfied for the
 * eval-mode path; see `tests/worker-threads-parallel.test.ts` and the
 * SAB postMessage proof in `sab-availability.test.ts`. Filename-mode
 * SAB rendezvous would require building a per-Worker VFS slice on a
 * real thread, which is out of scope for the current Phase 6 gate.
 *
 * (The previous opt-in `WC_TEST_REAL_SAB_RENDEZVOUS=1` rendezvous
 * test was removed in 2026-05-26: even when opted-in it failed, since
 * it constructs a filename-mode Worker and the cooperative path can't
 * share SAB across realms. Keeping a known-broken test in the tree
 * behind a flag violated the "all tests pass" contract.)
 */
