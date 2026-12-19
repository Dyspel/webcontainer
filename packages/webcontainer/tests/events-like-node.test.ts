/** The events module against real Node. */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const events = require('events');
const { EventEmitter } = events;
const out = {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = (p) => Promise.race([p, tick(1500).then(() => 'NEVER')]);
const code = (f) => { try { const v = f(); return v === undefined ? 'ok' : v; } catch (e) { return [e.name, e.code, e.message]; } };
const abort = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
const cases = {
  symbols: () => { const e = new EventEmitter(); const k = Symbol('k'); let n = 0; e.on(k, () => n++); return [e.emit(k), n, e.eventNames().length, e.listenerCount(k), e.emit(Symbol('k'))]; },
  namesAfterRemoval: () => { const e = new EventEmitter(); const f = () => {}; e.on('a', f); e.on('b', f); e.off('a', f); return e.eventNames(); },
  prepend: () => { const e = new EventEmitter(); const s = []; e.on('a', () => s.push(1)); e.prependListener('a', () => s.push(0)); e.prependOnceListener('a', () => s.push('o')); e.emit('a'); e.emit('a'); return s; },
  badListener: () => ['on', 'once', 'off', 'prependListener', 'prependOnceListener'].map((m) => code(() => { new EventEmitter()[m]('a', undefined); })),
  unhandled: () => [code(() => new EventEmitter().emit('error', new Error('m'))), code(() => new EventEmitter().emit('error', 'str'))],
  removeDuring: () => { const e = new EventEmitter(); const s = []; const b = () => s.push('b'); e.on('a', () => { s.push('a'); e.off('a', b); }); e.on('a', b); e.emit('a'); e.emit('a'); return s; },
  removesLast: () => { const e = new EventEmitter(); const s = []; const f = () => s.push('f'); e.on('a', f); e.on('a', () => s.push('g')); e.on('a', f); e.off('a', f); e.emit('a'); return s; },
  unwrapped: () => { const e = new EventEmitter(); const f = () => {}; e.once('a', f); return [e.listeners('a')[0] === f, e.rawListeners('a')[0] === f, e.rawListeners('a')[0].listener === f, e.listenerCount('a', f), e.listenerCount('a', () => {})]; },
  meta: () => { const e = new EventEmitter(); const s = []; const f = () => {}; e.on('newListener', function (n, l) { s.push(['new', n, l === f, this === e]); }); e.on('removeListener', function (n, l) { s.push(['gone', n, l === f, this === e]); }); e.once('a', f); e.off('a', f); e.on('b', f); e.on('b', f); e.removeAllListeners('b'); e.on('c', f); e.removeAllListeners(); return [s, e.eventNames()]; },
  maxListeners: () => [new EventEmitter().getMaxListeners(), new EventEmitter().setMaxListeners(3).getMaxListeners(), code(() => new EventEmitter().setMaxListeners(-1))[1], code(() => new EventEmitter().setMaxListeners('1'))[1]],
  once: async () => { const e = new EventEmitter(); setTimeout(() => e.emit('a', 1, 2), 1); return [await events.once(e, 'a'), e.eventNames()]; },
  onceError: async () => { const e = new EventEmitter(); setTimeout(() => e.emit('error', new Error('bad')), 1); try { await events.once(e, 'a'); } catch (x) { return [x.message, e.eventNames()]; } },
  onceOnError: async () => { const e = new EventEmitter(); setTimeout(() => e.emit('error', new Error('bad')), 1); return (await events.once(e, 'error'))[0].message; },
  onceSignal: async () => { const e = new EventEmitter(); try { await events.once(e, 'a', { signal: abort(2) }); } catch (x) { return [x.name, x.code, x.message, e.eventNames()]; } },
  onceAborted: async () => { try { await events.once(new EventEmitter(), 'a', { signal: AbortSignal.abort() }); } catch (x) { return x.name; } },
  onceTarget: async () => { const t = new EventTarget(); setTimeout(() => t.dispatchEvent(new Event('x')), 1); return (await events.once(t, 'x'))[0].type; },
  on: async () => { const e = new EventEmitter(); setTimeout(() => { e.emit('a', 1); e.emit('a', 2, 3); }, 1); const got = []; for await (const v of events.on(e, 'a')) { got.push(v); if (got.length === 2) break; } return [got, e.eventNames()]; },
  onIgnoresEnd: async () => { const e = new EventEmitter(); setTimeout(() => { e.emit('end'); e.emit('a', 1); }, 1); for await (const v of events.on(e, 'a')) return v; return 'ended'; },
  onClose: async () => { const e = new EventEmitter(); setTimeout(() => { e.emit('a', 1); e.emit('bye'); }, 1); const got = []; for await (const v of events.on(e, 'a', { close: ['bye'] })) got.push(v); return got; },
  onError: async () => { const e = new EventEmitter(); setTimeout(() => { e.emit('a', 1); e.emit('error', new Error('bad')); }, 1); const got = []; try { for await (const v of events.on(e, 'a')) got.push(v); } catch (x) { got.push(x.message); } return got; },
  onSignal: async () => { const e = new EventEmitter(); try { for await (const v of events.on(e, 'a', { signal: abort(2) })) return v; return 'ended'; } catch (x) { return [x.name, e.eventNames()]; } },
  capture: async () => { const e = new EventEmitter({ captureRejections: true }); const p = new Promise((r) => e.on('error', (x) => r(x.message))); e.on('a', async () => { throw new Error('rej'); }); e.emit('a'); return p; },
  captureCalled: async () => { function Old() { EventEmitter.call(this, { captureRejections: true }); } require('util').inherits(Old, EventEmitter); const e = new Old(); const p = new Promise((r) => e.on('error', (x) => r(x.message))); e.on('a', async () => { throw new Error('rej'); }); e.emit('a'); return p; },
  captureSymbol: async () => { const e = new EventEmitter({ captureRejections: true }); const p = new Promise((r) => { e[Symbol.for('nodejs.rejection')] = (x, n, ...a) => r([x.message, n, a]); }); e.on('a', async () => { throw new Error('rej'); }); e.emit('a', 7); return p; },
  captureGlobal: async () => { EventEmitter.captureRejections = true; try { const e = new EventEmitter(); const p = new Promise((r) => e.on('error', (x) => r(x.message))); e.on('a', async () => { throw new Error('rej'); }); e.emit('a'); return [await p, EventEmitter.captureRejections]; } finally { EventEmitter.captureRejections = false; } },
  statics: () => [EventEmitter.EventEmitter === EventEmitter, events === EventEmitter, EventEmitter.defaultMaxListeners, typeof EventEmitter.once, typeof EventEmitter.on, typeof EventEmitter.errorMonitor, EventEmitter.captureRejections],
  monitor: () => { const e = new EventEmitter(); const s = []; e.on(events.errorMonitor, (x) => s.push(x.message)); return [code(() => e.emit('error', new Error('m')))[2], s]; },
  abortListener: async () => { const s = []; const c = new AbortController(); const d = events.addAbortListener(c.signal, () => s.push('kept')); const g = events.addAbortListener(c.signal, () => s.push('gone')); g[Symbol.dispose](); c.abort(); events.addAbortListener(c.signal, () => s.push('late')); await tick(1); return [s, typeof d[Symbol.dispose]]; },
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) { try { out[name] = await until(Promise.resolve(fn())); } catch (e) { out[name] = 'THROW ' + (e.code || e.message); } }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('events, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(JSON.stringify(real)).not.toMatch(/NEVER|THROW/);
    expect(ours).toEqual(real);
  }, 60_000);
});
