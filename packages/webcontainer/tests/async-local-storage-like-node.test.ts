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
  // Where a store set by run() must still be visible: each async boundary
  // a server render crosses (React and Next schedule with all of these).
  const seen = (name, schedule) => new Promise((resolve) => a.run('S:' + name, () => schedule(() => resolve(a.getStore()))));
  const { Readable, PassThrough } = require('stream');
  const EE = require('events');
  out.carried = {};
  const boundaries = {
    nextTick: (k) => process.nextTick(k),
    queueMicrotask: (k) => queueMicrotask(k),
    setImmediate: (k) => setImmediate(k),
    setTimeout: (k) => setTimeout(k, 1),
    promiseThen: (k) => Promise.resolve().then(k),
    awaitInAsync: (k) => (async () => { await null; await new Promise((r) => setTimeout(r, 1)); k(); })(),
    messageChannel: (k) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); k(); }; c.port2.postMessage(1); },
    streamData: (k) => { const r = new Readable({ read() {} }); r.on('data', () => k()); r.push('x'); },
    streamCreatedOutside: null,
    pipeThrough: (k) => { const p = new PassThrough(); p.on('data', () => k()); p.write('y'); },
    emitterInTick: (k) => { const e = new EE(); e.on('go', k); process.nextTick(() => e.emit('go')); },
    webStreamRead: (k) => { const rs = new ReadableStream({ start(c) { c.enqueue(1); c.close(); } }); rs.getReader().read().then(() => k()); },
    webStreamPull: (k) => { const rs = new ReadableStream({ pull(c) { c.enqueue(1); c.close(); } }); rs.getReader().read().then(() => k()); },
    fsCallback: (k) => require('fs').stat('.', () => k()),
  };
  const outside = new Readable({ read() {} });
  boundaries.streamCreatedOutside = (k) => { outside.once('data', () => k()); outside.push('z'); };
  for (const [name, schedule] of Object.entries(boundaries)) out.carried[name] = await Promise.race([seen(name, schedule), new Promise((r) => setTimeout(() => r('NEVER'), 500))]);
  // A port's messages run in the context its channel was created in.
  const port = (name, create, listen, post) => new Promise((resolve) => {
    let ch; create(() => { ch = new MessageChannel(); });
    listen(() => ch.port1.addEventListener('message', function on() { ch.port1.removeEventListener('message', on); ch.port1.close(); resolve(a.getStore() ?? 'none'); }));
    ch.port1.start();
    post(() => ch.port2.postMessage(1));
  });
  const inRun = (s) => (f) => a.run(s, f);
  const plain = (f) => f();
  out.ports = {
    createdInC: await port('c', inRun('C'), plain, inRun('P')),
    createdOutside: await port('o', plain, inRun('L'), inRun('P')),
    onmessageCreatedInC: await new Promise((resolve) => { let ch; a.run('C2', () => { ch = new MessageChannel(); }); ch.port1.onmessage = () => { ch.port1.close(); resolve([a.getStore(), typeof ch.port1.onmessage]); }; a.run('P', () => ch.port2.postMessage(1)); }),
  };
  // Code a direct eval runs from a string literal, as webpack's eval
  // devtools emit every module of a dev bundle (Next.js dev server).
  out.evalAwait = await a.run('E', () => eval("(async () => { await null; await new Promise((r) => setTimeout(r, 1)); return a.getStore(); })()"));
  out.evalTrustedTypes = await a.run('T', () => eval(String("(async () => { await null; return a.getStore(); })()")));
  out.evalNested = await a.run('N', () => eval("eval(\"(async () => { await null; return a.getStore(); })()\")"));
  const webpackModules = { './m.js': (module) => { eval("module.exports = async function m() { await null; await new Promise((r) => setImmediate(r)); return a.getStore(); };\n//# sourceURL=webpack-internal:///./m.js"); } };
  const mod = { exports: {} }; webpackModules['./m.js'](mod);
  out.webpackEvalModule = await a.run('W', () => mod.exports());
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

  for (const name of ['kinds', 'snap', 'after', 'args', 'thrown', 'restored', 'bound', 'async', 'empty', 'sub', 'carried', 'ports', 'evalAwait', 'evalTrustedTypes', 'evalNested', 'webpackEvalModule']) {
    it(name, () => {
      expect(ours[name]).toEqual(real[name]);
    });
  }
});
