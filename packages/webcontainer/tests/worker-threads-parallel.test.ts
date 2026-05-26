/**
 * Phase 6 — real-thread `worker_threads.Worker` parallelism proof.
 *
 * The Phase 6 contract (see `docs/ROADMAP.md` R10 and
 * `worker/real-worker-spawner.ts`) is that `new Worker(source, { eval: true })`
 * runs on a real OS thread. The other Phase 6 tests verify spawn +
 * postMessage + Atomics primitives in isolation. This file is the
 * *capability* gate: it proves two CPU-bound workers actually overlap
 * in wall-clock time within ONE kernel process, which is the only
 * outcome you can't fake with cooperative emulation and the only
 * outcome that's possible after the multi-Worker scheduling-race fix
 * (see `worker_threads.ts:Worker` constructor's `handleTracker.addHandle`
 * call — without it the runtime's exit-grace window terminated the
 * script before the second Worker could complete).
 *
 * Three checks in this file:
 *   1. Parallel speedup — two CPU-bound workers complete in roughly
 *      serial_time / 2 wall-clock on a host with ≥2 cores. Tolerance
 *      ±25%: assert `parallel < serial * 0.75`. Both workers live
 *      inside ONE kernel-spawned guest process.
 *   2. SAB round-trip — parent shares a SharedArrayBuffer with a worker;
 *      worker writes via Atomics; parent observes the write through the
 *      same backing store. Proves SAB identity is preserved across the
 *      real-thread boundary.
 *   3. transferList detach — parent posts an ArrayBuffer with the buffer
 *      listed in transferList; assert the sender's reference goes to
 *      byteLength=0, i.e. ownership transferred (not cloned).
 *
 * Default-on: the real-thread spawner registers automatically whenever
 * the host can provide one. The describe block skips only when:
 *   - `WC_REAL_THREADS=0` is explicitly set (opt-out for hosts that
 *     need to force cooperative), or
 *   - the host has <2 vCPUs (parallelism is not measurable).
 *
 * Run: `npx vitest run tests/worker-threads-parallel.test.ts`
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { cpus } from 'node:os';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import { realWorkerEnabled } from '../worker/builtins/worker_threads.js';

const COOP_FORCED = /^(0|false|off)$/i.test(String(process.env.WC_REAL_THREADS ?? ''));
const HAS_PARALLEL_HOST = cpus().length >= 2;

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

describe.skipIf(COOP_FORCED || !HAS_PARALLEL_HOST)(
  'Phase 6 — real-thread parallelism',
  () => {
    it('two CPU-bound workers in ONE kernel process achieve >1.33× parallel speedup', async () => {
      const container = await bootNode();
      try {
        // Touch the runtime once so the lazy spawner registration fires.
        const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
        await probe.exit;
        expect(realWorkerEnabled(), 'Phase 6 spawner did not register').toBe(true);

        // Worker source: ~200ms busy loop. Single-line double-quoted JS
        // string so the outer node -e script (a backtick literal) doesn't
        // need nested-template-literal escaping — the kernel's ESM AST
        // transform pipeline doesn't preserve nested backticks cleanly.
        const workerSrc =
          "const start = Date.now();"
          + " let sum = 0;"
          // Use a SAB so V8 can't deadcode the loop — Atomics.load forces
          // a real memory read each iteration.
          + " const buf = new SharedArrayBuffer(4);"
          + " const i32 = new Int32Array(buf);"
          + " Atomics.store(i32, 0, 1);"
          + " while (Date.now() - start < 200) {"
          + "   for (let i = 0; i < 50000; i++) {"
          + "     sum += Math.sqrt(Atomics.load(i32, 0) * i);"
          + "   }"
          + " }"
          + " parentPort.postMessage({ duration: Date.now() - start, checksum: sum });"
          + " __exit(0);";

        // All four Workers (2 for serial pass + 2 for parallel pass)
        // live inside ONE container.spawn process. This exercises the
        // handle-tracker fix in worker_threads.ts:Worker that keeps the
        // script's runtime alive while any Worker is running. The
        // 'runOne' helper returns a promise that resolves on Worker
        // exit; the script keeps itself alive via the Worker handles.
        const script = `
const { Worker } = require('worker_threads');
const workerSrc = ${JSON.stringify(workerSrc)};

process.on('uncaughtException', (err) => {
  process.stdout.write('___ERR___' + (err && err.stack ? err.stack : String(err)) + '___ENDERR___');
  process.exit(99);
});

function runOne() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const w = new Worker(workerSrc, { eval: true });
    let inner = 0;
    w.on('message', (m) => { if (m && typeof m.duration === 'number') inner = m.duration; });
    w.on('error', (err) => { resolve({ wall: Date.now() - t0, inner: 0, error: String(err && err.message || err) }); });
    w.on('exit', () => resolve({ wall: Date.now() - t0, inner: inner }));
  });
}

async function main() {
  // Serial pass: two workers, one after the other.
  const sStart = Date.now();
  const sA = await runOne();
  const sB = await runOne();
  const serial = Date.now() - sStart;

  // Parallel pass: two workers concurrently.
  const pStart = Date.now();
  const [pA, pB] = await Promise.all([runOne(), runOne()]);
  const parallel = Date.now() - pStart;

  process.stdout.write('___RES___' + JSON.stringify({
    serial, parallel,
    speedup: serial / parallel,
    sA, sB, pA, pB,
  }) + '___END___');
}

main().then(() => setTimeout(() => process.exit(0), 50), (err) => {
  process.stdout.write('___ERR___' + (err && err.stack ? err.stack : String(err)) + '___ENDERR___');
  process.exit(2);
});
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

        const errMatch = out.match(/___ERR___(.*?)___ENDERR___/s);
        const m = out.match(/___RES___(.*?)___END___/s);
        expect(m, `no result payload. err=${errMatch ? errMatch[1] : '<none>'} raw_tail=${JSON.stringify(out.slice(-400))}`).not.toBeNull();
        const r = JSON.parse(m![1]) as {
          serial: number;
          parallel: number;
          speedup: number;
          sA: { wall: number; inner: number };
          sB: { wall: number; inner: number };
          pA: { wall: number; inner: number };
          pB: { wall: number; inner: number };
        };

        // Sanity: every worker did ≥100ms inner CPU work.
        expect(r.sA.inner, `sA.inner=${r.sA.inner}`).toBeGreaterThanOrEqual(100);
        expect(r.sB.inner, `sB.inner=${r.sB.inner}`).toBeGreaterThanOrEqual(100);
        expect(r.pA.inner, `pA.inner=${r.pA.inner}`).toBeGreaterThanOrEqual(100);
        expect(r.pB.inner, `pB.inner=${r.pB.inner}`).toBeGreaterThanOrEqual(100);

        // The real assertion: parallel wall-clock is meaningfully less
        // than serial wall-clock. Cooperative emulation would give
        // speedup ~1.0 and fail this gate by construction.
        expect(r.parallel, `parallel=${r.parallel}ms serial=${r.serial}ms ratio=${r.speedup.toFixed(2)} (need >1.33)`)
          .toBeLessThan(r.serial * 0.75);
      } finally {
        container.teardown();
      }
    }, 30_000);

    it('parentPort.postMessage round-trips a SharedArrayBuffer (parent observes worker writes)', async () => {
      const container = await bootNode();
      try {
        const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
        await probe.exit;
        expect(realWorkerEnabled()).toBe(true);

        const script = `
const { Worker } = require('worker_threads');
const sab = new SharedArrayBuffer(16);
const i32 = new Int32Array(sab);
// Pre-seed slot 1 so we can prove the parent's view is the SAME
// backing store the worker sees (not a structured-clone copy).
Atomics.store(i32, 1, 7);

const workerSrc =
  "const i32 = new Int32Array(workerData.sab);"
  + " const seed = Atomics.load(i32, 1);"
  + " Atomics.store(i32, 0, 1234);"
  + " parentPort.postMessage({ seedSeen: seed, slot0: Atomics.load(i32, 0) });"
  + " __exit(0);";

const w = new Worker(workerSrc, { eval: true, workerData: { sab } });
w.on('message', (msg) => {
  const parentSlot0 = Atomics.load(i32, 0);
  process.stdout.write('___RES___' + JSON.stringify({
    workerMsg: msg,
    parentSlot0,
  }) + '___END___');
});
w.on('exit', () => setTimeout(() => process.exit(0), 30));
w.on('error', (err) => {
  process.stderr.write('worker-error:' + (err.message || String(err)) + '\\n');
  process.exit(2);
});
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
          workerMsg: { seedSeen: number; slot0: number };
          parentSlot0: number;
        };

        expect(r.workerMsg.seedSeen).toBe(7);
        expect(r.workerMsg.slot0).toBe(1234);
        expect(r.parentSlot0).toBe(1234);
      } finally {
        container.teardown();
      }
    }, 15_000);

    it('transferList with an ArrayBuffer detaches the sender (ownership transferred, not cloned)', async () => {
      const container = await bootNode();
      try {
        const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
        await probe.exit;
        expect(realWorkerEnabled()).toBe(true);

        const script = `
const { Worker } = require('worker_threads');

const workerSrc =
  "parentPort.on('message', (msg) => {"
  + "   const view = new Uint8Array(msg.buf);"
  + "   parentPort.postMessage({"
  + "     workerByteLength: msg.buf.byteLength,"
  + "     workerFirstByte: view[0],"
  + "   });"
  + "   __exit(0);"
  + " });";

const w = new Worker(workerSrc, { eval: true });

// Build a real ArrayBuffer, mark it, then transfer.
const ab = new ArrayBuffer(16);
const u8 = new Uint8Array(ab);
u8[0] = 42;
u8[1] = 99;
const beforeByteLength = ab.byteLength;

// Send with transferList — this detaches \`ab\` in the sender realm.
w.postMessage({ buf: ab }, [ab]);

// In Node, the transferred ArrayBuffer's byteLength on the SENDER side
// becomes 0 immediately after postMessage returns.
const afterByteLength = ab.byteLength;

w.on('message', (msg) => {
  process.stdout.write('___RES___' + JSON.stringify({
    beforeByteLength,
    afterByteLength,
    workerByteLength: msg.workerByteLength,
    workerFirstByte: msg.workerFirstByte,
  }) + '___END___');
});
w.on('exit', () => setTimeout(() => process.exit(0), 30));
w.on('error', (err) => {
  process.stderr.write('worker-error:' + (err.message || String(err)) + '\\n');
  process.exit(2);
});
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
          beforeByteLength: number;
          afterByteLength: number;
          workerByteLength: number;
          workerFirstByte: number;
        };

        expect(r.beforeByteLength).toBe(16);
        expect(r.afterByteLength).toBe(0);
        expect(r.workerByteLength).toBe(16);
        expect(r.workerFirstByte).toBe(42);
      } finally {
        container.teardown();
      }
    }, 15_000);
  },
);
