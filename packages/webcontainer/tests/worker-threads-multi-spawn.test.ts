/**
 * Phase 6 — multi-Worker spawn within a single guest process.
 *
 * Before the handle-tracker fix in `worker/builtins/worker_threads.ts`
 * (the `handleTracker.addHandle(this)` call in the Worker constructor),
 * the kernel-runtime's exit-grace window (`node-runtime.ts:809-820`,
 * 250ms after `activeHandles.size === 0`) terminated the script
 * before a Worker's exit fired. A script that spawned more than one
 * Worker would observe the first Worker's events, then the runtime
 * would tear down — every subsequent Worker's exit was swallowed.
 *
 * The fix: Worker participates in the runtime's handle tracking, so
 * the grace window stays open until every Worker has exited. This
 * test pins the behaviour: 4 sequential Workers and 2 concurrent
 * Workers, all created inside ONE `container.spawn` process, with
 * every exit + message observed.
 *
 * Default-on: skips only when `WC_REAL_THREADS=0` is explicitly set,
 * matching the rest of the Phase 6 test suite.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import { realWorkerEnabled } from '../worker/builtins/worker_threads.js';

const COOP_FORCED = /^(0|false|off)$/i.test(String(process.env.WC_REAL_THREADS ?? ''));

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

describe.skipIf(COOP_FORCED)('Phase 6 — multi-Worker spawn within one process', () => {
  it('4 sequential Workers all observe message + exit (no events swallowed by grace window)', async () => {
    const container = await bootNode();
    try {
      const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
      await probe.exit;
      expect(realWorkerEnabled()).toBe(true);

      // Each worker echoes its index back, then exits. Four spawns
      // back-to-back, sequentially awaited — exercises the handle-
      // tracker's cancel-of-pending-exit-timer path on every spawn.
      const script = `
const { Worker } = require('worker_threads');
const workerSrc =
  "parentPort.on('message', (idx) => {"
  + "   parentPort.postMessage({ idx: idx, threadId: threadId });"
  + "   __exit(0);"
  + " });";

function spawnOne(idx) {
  return new Promise((resolve) => {
    const w = new Worker(workerSrc, { eval: true });
    let reply = null;
    w.on('message', (m) => { reply = m; });
    w.on('exit', (code) => resolve({ reply, code }));
    w.on('error', () => resolve({ reply: null, code: -1 }));
    w.postMessage(idx);
  });
}

async function main() {
  const results = [];
  for (let i = 0; i < 4; i++) {
    results.push(await spawnOne(i));
  }
  process.stdout.write('___RES___' + JSON.stringify(results) + '___END___');
}

main().then(() => setTimeout(() => process.exit(0), 30), (err) => {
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
      expect(m, `no result payload. err=${errMatch ? errMatch[1] : '<none>'} raw=${out.slice(-400)}`).not.toBeNull();
      const results = JSON.parse(m![1]) as Array<{ reply: { idx: number; threadId: number } | null; code: number }>;

      expect(results).toHaveLength(4);
      // Every spawn must have observed both message + clean exit(0).
      for (let i = 0; i < 4; i++) {
        expect(results[i].reply, `slot ${i} reply`).not.toBeNull();
        expect(results[i].reply!.idx).toBe(i);
        expect(typeof results[i].reply!.threadId).toBe('number');
        expect(results[i].code).toBe(0);
      }
      // Each worker is a distinct realm — threadIds must differ.
      const ids = results.map(r => r.reply!.threadId);
      expect(new Set(ids).size).toBe(4);
    } finally {
      container.teardown();
    }
  }, 30_000);

  it('2 concurrent Workers in one process both complete (no race in handle-add/remove)', async () => {
    const container = await bootNode();
    try {
      const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
      await probe.exit;
      expect(realWorkerEnabled()).toBe(true);

      const script = `
const { Worker } = require('worker_threads');
const workerSrc =
  "parentPort.on('message', (idx) => {"
  + "   const start = Date.now();"
  + "   while (Date.now() - start < 80) {}"
  + "   parentPort.postMessage({ idx: idx, threadId: threadId, duration: Date.now() - start });"
  + "   __exit(0);"
  + " });";

function spawnOne(idx) {
  return new Promise((resolve) => {
    const w = new Worker(workerSrc, { eval: true });
    let reply = null;
    w.on('message', (m) => { reply = m; });
    w.on('exit', (code) => resolve({ reply, code }));
    w.on('error', () => resolve({ reply: null, code: -1 }));
    w.postMessage(idx);
  });
}

async function main() {
  const [a, b] = await Promise.all([spawnOne(0), spawnOne(1)]);
  process.stdout.write('___RES___' + JSON.stringify([a, b]) + '___END___');
}

main().then(() => setTimeout(() => process.exit(0), 30), (err) => {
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

      const m = out.match(/___RES___(.*?)___END___/s);
      expect(m, `no result payload in: ${out.slice(-400)}`).not.toBeNull();
      const results = JSON.parse(m![1]) as Array<{ reply: { idx: number; threadId: number; duration: number } | null; code: number }>;

      expect(results).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        expect(results[i].reply, `slot ${i} reply`).not.toBeNull();
        expect(results[i].reply!.idx).toBe(i);
        expect(results[i].code).toBe(0);
      }
      // Different realms again — distinct threadIds.
      expect(results[0].reply!.threadId).not.toBe(results[1].reply!.threadId);
    } finally {
      container.teardown();
    }
  }, 15_000);
});
