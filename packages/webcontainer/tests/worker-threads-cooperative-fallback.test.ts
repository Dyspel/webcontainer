/**
 * Phase 6 — verifies the cooperative-emulation fallback when no
 * real-worker spawner is available.
 *
 * Default-on means the real-thread spawner registers automatically
 * whenever the host can provide one. But some hosts can't:
 *   - browsers without COOP/COEP (no SharedArrayBuffer)
 *   - environments that explicitly set WC_REAL_THREADS=0
 *   - sandboxed contexts where Worker constructor is unavailable
 *
 * In those environments, `new Worker(source, { eval: true })` must
 * fall back to the cooperative-emulation path cleanly: same-event-loop
 * execution, postMessage works, exit fires. This test forces that
 * configuration by explicitly nulling the realWorkerSpawner before
 * the guest constructs its Worker.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import {
  registerRealWorkerSpawner,
  realWorkerEnabled,
} from '../worker/builtins/worker_threads.js';

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

describe('Phase 6 — cooperative-emulation fallback', () => {
  it('Worker.postMessage round-trips cleanly with realWorkerSpawner=null', async () => {
    // Save and clear the spawner; restore in finally so we don't
    // poison other tests in the same vitest worker.
    const container = await bootNode();
    try {
      // Probe once to force initial spawner registration.
      const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
      await probe.exit;
      const initiallyEnabled = realWorkerEnabled();

      // Now explicitly null the spawner. From this point, even
      // eval-mode Workers go through the cooperative path.
      registerRealWorkerSpawner(null);
      expect(realWorkerEnabled()).toBe(false);

      try {
        const script = `
const { Worker } = require('worker_threads');

const workerSrc =
  "parentPort.on('message', (msg) => {"
  + "   parentPort.postMessage({ echo: msg, isMainThreadInWorker: isMainThread });"
  + "   parentPort.close();"
  + " });";

const w = new Worker(workerSrc, { eval: true });
let reply = null;
w.on('message', (m) => { reply = m; });
w.on('exit', (code) => {
  process.stdout.write('___RES___' + JSON.stringify({ reply, code }) + '___END___');
  setTimeout(() => process.exit(0), 30);
});
w.on('error', (err) => {
  process.stderr.write('worker-error:' + (err.message || String(err)) + '\\n');
  process.exit(2);
});
w.postMessage('hello-fallback');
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
        const r = JSON.parse(m![1]) as {
          reply: { echo: string; isMainThreadInWorker: boolean } | null;
          code: number;
        };

        // Cooperative path: message round-trips, exit code 0, and
        // (per worker_threads.ts) isMainThread=false inside the worker.
        expect(r.reply, 'reply').not.toBeNull();
        expect(r.reply!.echo).toBe('hello-fallback');
        expect(r.reply!.isMainThreadInWorker).toBe(false);
        expect(r.code).toBe(0);
      } finally {
        // Re-register if a spawner was originally available, so any
        // tests that share this vitest worker keep their default-on
        // behaviour. Importing the factory lazily so the browser-only
        // path doesn't load in this test.
        if (initiallyEnabled) {
          const { createNodeRealWorkerSpawner } = await import('../worker/real-worker-node.js');
          const spawner = createNodeRealWorkerSpawner();
          if (spawner) registerRealWorkerSpawner(spawner);
        }
      }
    } finally {
      container.teardown();
    }
  }, 15_000);
});
