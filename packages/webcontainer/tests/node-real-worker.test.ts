/**
 * Phase 3: prove that `new Worker(src, { eval: true })` from inside a
 * container booted via the Node entrypoint runs on a REAL OS thread
 * (not the cooperative emulator).
 *
 * The discriminator is cross-thread `Atomics.notify`. In cooperative
 * mode the worker shares the parent's event loop — the parent's
 * `Atomics.wait` blocks the whole loop, so the worker's `notify` can
 * never execute and the wait times out. In real-thread mode the worker
 * runs concurrently, `Atomics.notify` fires while the parent is
 * blocked, and `Atomics.wait` returns `'ok'` long before the timeout.
 *
 * We also verify Phase 6's other gate: SAB writes from the worker
 * thread are visible to the parent via `Atomics.load`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import { realWorkerEnabled } from '../worker/builtins/worker_threads.js';

beforeAll(async () => {
  // Phase 6 is opt-in via WC_REAL_THREADS=1; setting it here keeps the
  // existing test exercising the real-thread path. Without the flag the
  // worker_threads builtin stays on cooperative emulation.
  process.env.WC_REAL_THREADS = '1';
  await precompileNodeKernel();
}, 30_000);

describe('node real-worker spawner (Phase 3)', () => {
  it('node:worker_threads spawner registers automatically', async () => {
    const container = await bootNode();
    try {
      // Spawning anything inside the container forces the runtime
      // factory to run, which registers the spawner. A trivial `node -e`
      // is the smallest call that goes through NodeRuntime.
      const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
      await probe.exit;
      // The flag lives on the host realm (worker_threads.ts is a shared
      // singleton), so we can inspect it directly.
      expect(realWorkerEnabled()).toBe(true);
    } finally {
      container.teardown();
    }
  });

  it('Atomics.notify from a worker wakes the parent — proves real threads', async () => {
    const container = await bootNode();
    try {
      // The guest-side script:
      //   - allocates a SAB
      //   - spawns an eval-mode Worker with the SAB in workerData
      //   - waits on slot 0 with a 5s timeout
      //   - the worker stores 42 in slot 0 and Atomics.notify's
      //   - parent reports back the wait result + observed value
      //
      // In cooperative mode the worker can't run while the parent is
      // blocked in Atomics.wait — the wait would time out. We assert
      // the 'ok' return value so this test fails loudly if the
      // real-thread path regresses.
      const script = `
        const { Worker } = require('worker_threads');
        const sab = new SharedArrayBuffer(8);
        const view = new Int32Array(sab);
        const workerSrc = \`
          const v = new Int32Array(workerData.sab);
          // Slight delay so the parent reaches its wait() call first.
          // Atomics.wait without notify still returns 'ok' if the
          // expected value already changed — we want the discriminator
          // to be the notify, not a race on the store.
          setTimeout(() => {
            Atomics.store(v, 0, 42);
            Atomics.notify(v, 0, 1);
          }, 50);
        \`;
        const w = new Worker(workerSrc, { eval: true, workerData: { sab } });
        // wait() on the main loop blocks the event loop in cooperative
        // mode; in real-thread mode the worker's setTimeout still fires.
        const result = Atomics.wait(view, 0, 0, 5000);
        const observed = Atomics.load(view, 0);
        process.stdout.write('___RES___' + JSON.stringify({
          waitResult: result,
          observed,
        }) + '___END___');
        w.terminate();
      `;

      const proc = await container.spawn('node', ['-e', script]);
      const reader = proc.output.getReader();
      let out = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (typeof value === 'string') out += value;
      }
      await proc.exit;

      const m = out.match(/___RES___(.*?)___END___/s);
      expect(m, `no result payload in: ${out.slice(-400)}`).not.toBeNull();
      const parsed = JSON.parse(m![1]);
      expect(parsed.waitResult).toBe('ok');
      expect(parsed.observed).toBe(42);
    } finally {
      container.teardown();
    }
  }, 15_000);
});
