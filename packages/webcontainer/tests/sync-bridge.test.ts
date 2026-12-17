/**
 * P4b step 1 — the synchronous cross-thread bridge.
 *
 * This is the primitive that unblocks real-fork children: they need
 * `require()` and `fs.*` to be SYNCHRONOUS, but the only channel to the realm
 * that owns the kernel is async postMessage. Proven here against a REAL
 * `node:worker_threads` Worker (not a mock), because the whole point is that
 * one thread blocks while another answers.
 */
import { describe, it, expect } from 'vitest';
import { Worker } from 'node:worker_threads';
import {
  createSyncBridgeBuffers,
  serveSyncRequest,
  SYNC_STATE_REQUEST,
} from '../worker/sync-bridge.js';

/**
 * Child source: uses the bridge inline (it runs in a separate thread, so it
 * cannot import our TS directly — the logic under test is the protocol, which
 * is reproduced here exactly as a real child bootstrap would inline it).
 */
const CHILD_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const ctl = new Int32Array(workerData.control);
const data = workerData.data;

function callSync(request) {
  const bytes = new TextEncoder().encode(JSON.stringify(request));
  new Uint8Array(data).set(bytes);
  Atomics.store(ctl, 1, bytes.length);
  Atomics.store(ctl, 0, 1);            // REQUEST
  Atomics.notify(ctl, 0);
  parentPort.postMessage({ kind: 'sync-request' });
  for (;;) {
    const s = Atomics.load(ctl, 0);
    if (s === 2 || s === 3) break;
    Atomics.wait(ctl, 0, 1, 1000);
  }
  const state = Atomics.load(ctl, 0);
  const len = Atomics.load(ctl, 1);
  const value = len > 0 ? JSON.parse(new TextDecoder().decode(new Uint8Array(data).slice(0, len))) : undefined;
  Atomics.store(ctl, 0, 0);            // IDLE
  if (state === 3) throw new Error('child saw error: ' + (value && value.message));
  return value;
}

try {
  // Several sequential sync calls — each must block and resolve in order.
  const a = callSync({ op: 'readFile', path: '/a.txt' });
  const b = callSync({ op: 'add', x: 2, y: 40 });
  let threw = '';
  try { callSync({ op: 'explode' }); } catch (e) { threw = String(e.message); }
  parentPort.postMessage({ kind: 'done', a, b, threw });
} catch (err) {
  parentPort.postMessage({ kind: 'fail', message: String(err && err.message) });
}
`;

describe('P4b: synchronous cross-thread bridge', () => {
  it('a worker blocks on a request and the parent answers it (incl. errors)', async () => {
    const buffers = createSyncBridgeBuffers(1024 * 64);
    expect(buffers, 'SharedArrayBuffer unavailable in this runtime').toBeTruthy();

    const worker = new Worker(CHILD_SRC, {
      eval: true,
      workerData: { control: buffers!.control, data: buffers!.data },
    });

    const served: unknown[] = [];
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child never finished')), 20_000);
      worker.on('message', (msg: { kind: string } & Record<string, unknown>) => {
        if (msg.kind === 'sync-request') {
          // Parent side: answer whatever the child asked for.
          serveSyncRequest(buffers!, (req) => {
            served.push(req);
            const r = req as { op: string; x?: number; y?: number };
            if (r.op === 'readFile') return { contents: 'FROM_PARENT_VFS' };
            if (r.op === 'add') return { sum: (r.x ?? 0) + (r.y ?? 0) };
            throw new Error('no such op: ' + r.op);
          });
          return;
        }
        clearTimeout(timer);
        if (msg.kind === 'fail') reject(new Error(String(msg.message)));
        else resolve(msg);
      });
      worker.on('error', (e) => { clearTimeout(timer); reject(e); });
    });

    await worker.terminate();

    // Values came back across the thread boundary, synchronously, in order.
    expect((result.a as { contents: string }).contents).toBe('FROM_PARENT_VFS');
    expect((result.b as { sum: number }).sum).toBe(42);
    // A throwing handler surfaces as an exception in the child, not a hang.
    expect(String(result.threw)).toContain('no such op: explode');
    expect(served).toHaveLength(3);
  }, 40_000);

  it('serveSyncRequest is a no-op when nothing is pending', () => {
    const buffers = createSyncBridgeBuffers(1024);
    expect(serveSyncRequest(buffers!, () => 'never')).toBe(false);
  });

  it('rejects a payload larger than the window instead of truncating', () => {
    // A fixed window (max = initial): nothing to grow into.
    const buffers = createSyncBridgeBuffers(1024, 1024);
    const ctl = new Int32Array(buffers!.control);
    Atomics.store(ctl, 0, SYNC_STATE_REQUEST);
    Atomics.store(ctl, 1, 0);
    // Handler returns something far too large for the 1 KB window.
    const servedOk = serveSyncRequest(buffers!, () => 'x'.repeat(5000));
    expect(servedOk).toBe(true);
    // It must have been reported as an ERROR state, not silently cut short.
    expect(Atomics.load(ctl, 0)).toBe(3);
  });

  it('grows the data buffer for a payload past the initial window', () => {
    const buffers = createSyncBridgeBuffers(1024, 4 * 1024 * 1024)!;
    const ctl = new Int32Array(buffers.control);
    Atomics.store(ctl, 0, SYNC_STATE_REQUEST);
    Atomics.store(ctl, 1, 0);
    expect(serveSyncRequest(buffers, () => 'x'.repeat(5000))).toBe(true);
    expect(Atomics.load(ctl, 0)).toBe(2); // RESPONSE, not ERROR
    expect(buffers.data.byteLength).toBeGreaterThanOrEqual(5002);
  });
});
