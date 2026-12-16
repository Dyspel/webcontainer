/**
 * AsyncLocalStorage in a guest: the store survives native awaits, timers
 * and process.nextTick, stays per-request when requests interleave, and does
 * not leak past run(). Before, it was lost at the first native await and in
 * every timer callback (asserted as a known gap in the Node differential).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
}, 30_000);

const STORE_MODULE = `
const { AsyncLocalStorage } = require('node:async_hooks');
module.exports = new AsyncLocalStorage();
`;

// Loaded after the store exists and never names async_hooks itself.
const HANDLER_MODULE = `
const als = require('./store.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = async function handle(tag) {
  const seen = [als.getStore()];
  await null;
  seen.push(als.getStore());
  await sleep(tag === 'a' ? 15 : 5);
  seen.push(als.getStore());
  const nested = await (async () => { await sleep(1); return als.getStore(); })();
  seen.push(nested);
  for (const x of [1, 2]) { await Promise.resolve(x); }
  seen.push(als.getStore());
  return seen;
};
`;

const MAIN = `
const als = require('./store.js');
const handle = require('./handler.js');
(async () => {
  const out = {};
  out.interleaved = await Promise.all([
    als.run({ id: 'a' }, () => handle('a')),
    als.run({ id: 'b' }, () => handle('b')),
  ]);
  out.interleaved = out.interleaved.map((seen) => seen.map((s) => s && s.id));
  out.timer = await als.run('t', () => new Promise((r) => setTimeout(() => r(als.getStore()), 1)));
  out.interval = await als.run('i', () => new Promise((r) => { const h = setInterval(() => { clearInterval(h); r(als.getStore()); }, 1); }));
  out.immediate = await als.run('m', () => new Promise((r) => setImmediate(() => r(als.getStore()))));
  out.nextTick = await als.run('n', () => new Promise((r) => process.nextTick(() => r(als.getStore()))));
  await als.run('x', async () => { await null; });
  out.afterRun = als.getStore() === undefined ? 'undefined' : String(als.getStore());
  out.outsideTimer = await new Promise((r) => setTimeout(() => r(String(als.getStore())), 1));
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('AsyncLocalStorage across awaits and timers in a guest', () => {
  it('keeps each request its own store', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.mount({
        'store.js': { file: { contents: STORE_MODULE } },
        'handler.js': { file: { contents: HANDLER_MODULE } },
        'main.js': { file: { contents: MAIN } },
      });
      const p = await c.spawn('node', ['main.js']);
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      expect(await p.exit).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      expect(line, out).toBeTruthy();
      const r = JSON.parse(line!.slice(7));
      expect(r.interleaved).toEqual([['a', 'a', 'a', 'a', 'a'], ['b', 'b', 'b', 'b', 'b']]);
      expect(r.timer).toBe('t');
      expect(r.interval).toBe('i');
      expect(r.immediate).toBe('m');
      expect(r.nextTick).toBe('n');
      expect(r.afterRun).toBe('undefined');
      expect(r.outsideTimer).toBe('undefined');
    } finally {
      c.teardown();
    }
  });
});
