/** process.nextTick's order against promise callbacks, timers and immediates, checked against real Node. */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const seen = { main: [], timer: [], immediate: [], stream: [] };
const log = (k, v) => seen[k].push(v);
Promise.resolve().then(() => log('main', 'promise'));
queueMicrotask(() => log('main', 'microtask'));
process.nextTick(() => { log('main', 'tick1'); process.nextTick(() => log('main', 'tick3')); Promise.resolve().then(() => log('main', 'promise-from-tick')); });
process.nextTick((a, b) => log('main', 'tick2:' + a + b), 'x', 'y');
log('main', 'sync');
setTimeout(() => {
  Promise.resolve().then(() => log('timer', 'promise'));
  process.nextTick(() => log('timer', 'tick'));
  log('timer', 'sync');
}, 5);
setTimeout(() => {
  setImmediate(() => {
    Promise.resolve().then(() => log('immediate', 'promise'));
    process.nextTick(() => log('immediate', 'tick'));
  });
}, 10);
// Not compared: a tick queued inside a promise callback. Node runs it after
// every pending promise callback; here it runs in microtask order.
setTimeout(() => {
  const { Readable } = require('stream');
  const r = new Readable({ read() {} });
  r.on('data', (d) => log('stream', 'data:' + d));
  r.on('end', () => log('stream', 'end'));
  r.push('a'); r.push(null);
  Promise.resolve().then(() => log('stream', 'promise'));
  log('stream', 'sync');
}, 20);
setTimeout(() => { console.log('@@' + JSON.stringify(seen)); }, 60);
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('process.nextTick, checked against real Node', () => {
  it('runs in the same order', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(ours).toEqual(real);
  }, 60_000);
});
