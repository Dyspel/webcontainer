/**
 * Phase 6 — real-thread `worker_threads.Worker` postMessage round-trip.
 *
 * This complements `node-real-worker.test.ts` (which proves cross-thread
 * `Atomics.wait/notify` works) by exercising the simpler — and required —
 * spawn + plain-postMessage path. The Phase 6 contract says
 * `new Worker(source, { eval: true })` should:
 *
 *   1. Compile the source on a real OS thread.
 *   2. Expose `parentPort.postMessage(v)` / `parentPort.on('message', fn)`
 *      that round-trip values to/from the parent.
 *   3. Stay opt-in behind `WC_REAL_THREADS=1` — without the flag the
 *      runtime keeps the cooperative-emulation path (see worker_threads.ts).
 *
 * The flag is set in `beforeAll` so the FIRST `bootNode()` here is the
 * one that constructs the real spawner. Mutating it after the kernel has
 * overwritten `globalThis.require` would pick up the wcRequire shim,
 * which in turn returns the EMULATED `worker_threads` — that path
 * recurses through itself on spawn (stack overflow). The single
 * "set flag → boot once → spawn" ordering avoids the trap.
 *
 * Two tests in this file:
 *   • Parent ↔ worker bidirectional postMessage with three pings.
 *     Same `threadId` echoed in each reply proves the messages stayed
 *     in the same realm — they weren't fanned across three new spawns.
 *   • `parentPort.close()` ⇒ clean `exit(0)` event on the parent.
 *
 * Run: `npx vitest run tests/real-worker-threads.test.ts`
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import { realWorkerEnabled } from '../worker/builtins/worker_threads.js';

beforeAll(async () => {
  // The flag MUST be set before precompile so the very first NodeRuntime
  // ctor (which is what registers the real spawner) sees it. Setting it
  // after the first ctor would still register (realSpawnerRegistered is
  // a one-shot latch), but the spawner factory reads through
  // `globalThis.require` which the kernel overrides to its own
  // wcRequire shim — that returns the EMULATED worker_threads and the
  // spawn path then recurses through itself.
  process.env.WC_REAL_THREADS = '1';
  await precompileNodeKernel();
}, 30_000);

describe('Phase 6 — real-thread worker_threads postMessage', () => {
  it('eval-mode Worker on a real thread bounces parent→child→parent payloads', async () => {
    const container = await bootNode();
    try {
      // The spawner is registered lazily on first NodeRuntime
      // construction, which happens inside `container.spawn(...)` —
      // not in `bootNode()`. So we touch the runtime once with a
      // throwaway probe before asserting that registration succeeded.
      const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
      await probe.exit;
      expect(realWorkerEnabled(), 'Phase 6 spawner did not register').toBe(true);

      // Guest script. The worker first sends 'online' via
      // parentPort.postMessage so the parent knows the bootstrap has
      // wired its onmessage handler — then the parent fires three
      // pings and waits for three pongs. Each pong carries the
      // worker's threadId; we assert all three share the same realm.
      const script = `
const { Worker } = require('worker_threads');
const workerSrc = "parentPort.on('message', function(msg){ if (msg && msg.ping !== undefined) { parentPort.postMessage({ pong: msg.ping, threadIdSeen: threadId, isMainThreadInWorker: isMainThread }); } }); parentPort.postMessage({ online: true, threadIdSeen: threadId });";
const w = new Worker(workerSrc, { eval: true });
const replies = [];
let sent = false;
w.on('message', (msg) => {
  if (msg && msg.online) {
    if (sent) return;
    sent = true;
    w.postMessage({ ping: 'first' });
    w.postMessage({ ping: 42 });
    w.postMessage({ ping: { nested: true, arr: [1, 2, 3] } });
    return;
  }
  replies.push(msg);
  if (replies.length === 3) {
    process.stdout.write('___RES___' + JSON.stringify(replies) + '___END___');
    w.terminate();
    setTimeout(() => process.exit(0), 50);
  }
});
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
      const parsed = JSON.parse(m![1]) as Array<{
        pong: unknown;
        threadIdSeen: number;
        isMainThreadInWorker: boolean;
      }>;
      expect(parsed).toHaveLength(3);
      expect(parsed[0].pong).toBe('first');
      expect(parsed[1].pong).toBe(42);
      expect(parsed[2].pong).toEqual({ nested: true, arr: [1, 2, 3] });
      // Each reply must come from the same worker realm: same threadId,
      // and isMainThread=false inside the worker.
      for (const r of parsed) {
        expect(typeof r.threadIdSeen).toBe('number');
        expect(r.threadIdSeen).toBeGreaterThan(0);
        expect(r.isMainThreadInWorker).toBe(false);
      }
      // All three replies must share the same threadId — they ran in
      // the same worker, not three separate spawns.
      expect(parsed[0].threadIdSeen).toBe(parsed[1].threadIdSeen);
      expect(parsed[1].threadIdSeen).toBe(parsed[2].threadIdSeen);
    } finally {
      container.teardown();
    }
  }, 15_000);

  it('worker emits a clean "exit(0)" after parentPort.close()', async () => {
    const container = await bootNode();
    try {
      const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
      await probe.exit;
      expect(realWorkerEnabled()).toBe(true);
      const script = `
const { Worker } = require('worker_threads');
const w = new Worker('parentPort.postMessage("hello"); parentPort.close();', { eval: true });
const events = [];
w.on('message', (m) => { events.push('msg:' + m); });
w.on('exit', (code) => {
  events.push('exit:' + code);
  process.stdout.write('___RES___' + JSON.stringify(events) + '___END___');
  setTimeout(() => process.exit(0), 50);
});
w.on('error', (err) => {
  process.stderr.write('worker-error:' + (err.message || String(err)) + '\\n');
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
      const events = JSON.parse(m![1]) as string[];
      expect(events).toContain('msg:hello');
      // The exit-with-code event must be the last one observed; the
      // 'close' contract is "no events arrive after exit".
      expect(events[events.length - 1]).toBe('exit:0');
    } finally {
      container.teardown();
    }
  }, 15_000);
});
