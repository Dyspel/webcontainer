/**
 * SharedArrayBuffer availability and behavior inside the WebContainer.
 *
 * StackBlitz needs the host page to be cross-origin-isolated (COOP +
 * COEP headers) for SAB to be defined; we set those in the demo. This
 * test verifies SAB is reachable from inside guest code and exercises
 * the surface most npm packages use:
 *   - construct/clone SAB
 *   - back a TypedArray with it (Int32Array, Uint8Array)
 *   - Atomics ops (add/load/store/wait/notify)
 *   - postMessage transferList through worker_threads (cooperative
 *     emulation only — true parallelism is documented out)
 *
 * The cooperative-emulation worker_threads CAN exchange SAB via
 * postMessage because the worker is in-process — both sides reference
 * the same buffer. The architectural limit is that there's no real
 * second thread, so Atomics.wait/notify won't unblock from "another
 * thread" because there isn't one. We pin both correct behaviors.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('sab-probe');
  manager = new WorkerManager(kernel);
}, 30_000);

async function runProbe(code: string): Promise<unknown> {
  const proc = manager.spawn('node', ['-e', code], kernel.workdir);
  let out = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  const json = out.match(/___PROBE___(.*)___END___/s);
  if (!json) throw new Error('no probe payload: ' + out.slice(-400));
  return JSON.parse(json[1]);
}

describe('SharedArrayBuffer availability', () => {
  it('SharedArrayBuffer is defined inside guest code', async () => {
    const result = await runProbe(`
      process.stdout.write('___PROBE___' + JSON.stringify({
        defined: typeof SharedArrayBuffer === 'function',
        atomics: typeof Atomics === 'object',
        bigint64: typeof BigInt64Array === 'function',
      }) + '___END___');
    `);
    expect(result).toMatchObject({ defined: true, atomics: true, bigint64: true });
  });

  it('SAB-backed Int32Array supports synchronous Atomics ops', async () => {
    const result = await runProbe(`
      const sab = new SharedArrayBuffer(16);
      const view = new Int32Array(sab);
      Atomics.store(view, 0, 42);
      const loaded = Atomics.load(view, 0);
      Atomics.add(view, 0, 8);
      const after = Atomics.load(view, 0);
      Atomics.compareExchange(view, 1, 0, 99);
      const cas = Atomics.load(view, 1);
      process.stdout.write('___PROBE___' + JSON.stringify({
        loaded, after, cas, length: view.length,
      }) + '___END___');
    `);
    expect(result).toEqual({ loaded: 42, after: 50, cas: 99, length: 4 });
  });

  it('Atomics.wait with timeout=0 returns "timed-out" (no real second thread)', async () => {
    // This is the cooperative-emulation contract: there's no second
    // thread, so wait() with timeout 0 should not deadlock — it should
    // immediately return 'timed-out'.
    const result = await runProbe(`
      const sab = new SharedArrayBuffer(8);
      const view = new Int32Array(sab);
      const r = Atomics.wait(view, 0, 0, 0);
      process.stdout.write('___PROBE___' + JSON.stringify({ result: r }) + '___END___');
    `);
    expect(result).toEqual({ result: 'timed-out' });
  });

  it('SAB survives deep clone via structuredClone (in-realm sharing)', async () => {
    const result = await runProbe(`
      const sab = new SharedArrayBuffer(8);
      const view = new Int32Array(sab);
      view[0] = 1234;
      const cloned = structuredClone({ buffer: sab, view });
      // structuredClone with SAB inside DOES NOT copy — the cloned buffer
      // points at the same memory. Mutate via the original, observe via
      // the clone.
      view[0] = 5678;
      const clonedView = new Int32Array(cloned.buffer);
      process.stdout.write('___PROBE___' + JSON.stringify({
        sameBuffer: cloned.buffer instanceof SharedArrayBuffer,
        observedFromClone: clonedView[0],
      }) + '___END___');
    `);
    expect(result).toEqual({ sameBuffer: true, observedFromClone: 5678 });
  });
});

describe('worker_threads SAB postMessage', () => {
  it('passes a SAB to a worker via postMessage and shares mutations', async () => {
    // Use eval-mode worker so we don't need a real file on disk.
    const result = await runProbe(`
      const { Worker } = require('worker_threads');
      const sab = new SharedArrayBuffer(4);
      const view = new Int32Array(sab);
      view[0] = 1;
      // Our eval-mode worker exposes parentPort/workerData as wrapper
      // arguments, not via require — same shape as new Function(
      // 'parentPort','workerData',...,source).
      const workerSrc = \`
        const v = new Int32Array(workerData.sab);
        Atomics.add(v, 0, 100);
        parentPort.postMessage('done');
      \`;
      const w = new Worker(workerSrc, { eval: true, workerData: { sab } });
      w.on('message', (msg) => {
        process.stdout.write('___PROBE___' + JSON.stringify({
          msg, observed: Atomics.load(view, 0),
        }) + '___END___');
        w.terminate();
      });
    `);
    expect(result).toEqual({ msg: 'done', observed: 101 });
  });
});
