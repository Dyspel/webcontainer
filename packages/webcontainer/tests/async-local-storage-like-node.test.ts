/**
 * AsyncLocalStorage's statics against real Node. Next 15.5 calls
 * `AsyncLocalStorage.snapshot()` for every request; without it a fresh app's
 * page was a 500 ("maybeGlobalAsyncLocalStorage.snapshot is not a
 * function"). Found by a fresh app that installed 0.1.0-rc.8.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const { AsyncLocalStorage, AsyncResource } = require('async_hooks');
const a = new AsyncLocalStorage(), b = new AsyncLocalStorage();
const out = {};
const code = (f) => { try { return f(); } catch (e) { return ['THROW', e.name, e.message]; } };
(async () => {
  out.kinds = [typeof AsyncLocalStorage.snapshot, typeof AsyncLocalStorage.bind, typeof AsyncResource.bind];
  const snap = a.run(1, () => b.run('x', () => AsyncLocalStorage.snapshot()));
  out.snap = a.run(2, () => snap(() => [a.getStore(), b.getStore()]));
  out.after = [a.getStore(), b.getStore()];
  out.args = snap((p, q) => [p, q, a.getStore()], 'p', 'q');
  out.thrown = code(() => snap(() => { throw new Error('inner'); }));
  out.restored = a.getStore();
  const bound = a.run(3, () => AsyncLocalStorage.bind(function (x) { return [x, a.getStore(), this && this.tag]; }));
  out.bound = [bound('q'), bound.call({ tag: 't' }, 'r')];
  out.async = await a.run(4, () => { const s = AsyncLocalStorage.snapshot(); return new Promise((r) => setTimeout(() => r(s(() => a.getStore())), 5)); });
  out.empty = AsyncLocalStorage.snapshot()(() => a.getStore());
  class Mine extends AsyncLocalStorage {}
  out.sub = [typeof Mine.snapshot, new Mine() instanceof AsyncLocalStorage];
  console.log('@@' + JSON.stringify(out));
})();
`;

describe('AsyncLocalStorage statics, as in Node', () => {
  let real: Record<string, unknown>;
  let ours: Record<string, unknown>;
  beforeAll(async () => {
    await loadKernel();
    ({ real, ours } = await runInBoth(PROGRAM));
  }, 120_000);

  for (const name of ['kinds', 'snap', 'after', 'args', 'thrown', 'restored', 'bound', 'async', 'empty', 'sub']) {
    it(name, () => {
      expect(ours[name]).toEqual(real[name]);
    });
  }
});
