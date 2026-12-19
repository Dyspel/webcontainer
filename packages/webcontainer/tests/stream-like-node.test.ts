/**
 * The stream module against real Node: backpressure, object mode, paused
 * reading, encodings, pipeline, destroy order, operators and web streams.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const stream = require('stream');
const { Readable, Writable, Duplex, Transform, PassThrough, pipeline, finished } = stream;
const { EventEmitter } = require('events');
const out = {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = (p) => Promise.race([p, tick(1500).then(() => 'NEVER')]);
const log = (s, events) => { const seen = []; for (const e of events) s.on(e, (v) => seen.push(v instanceof Error ? e + ':' + (v.code || v.message) : e)); return seen; };
const text = async (r) => { let t = ''; for await (const c of r) t += c; return t; };
const cases = {
  backpressure: async () => { let running = 0, max = 0; const w = new Writable({ highWaterMark: 4, write(c, e, cb) { running++; max = Math.max(max, running); setTimeout(() => { running--; cb(); }, 1); } }); const ret = [w.write('ab'), w.write('cd'), w.write('e'), w.writableLength, w.writableNeedDrain]; await new Promise((r) => w.on('drain', r)); return [ret, max, w.writableLength]; },
  pipeWaits: async () => { let pushed = 0; const r = new Readable({ highWaterMark: 2, read() { this.push(pushed < 20 ? String(pushed++ % 10) : null); } }); const w = new Writable({ highWaterMark: 2, write(c, e, cb) { setTimeout(cb, 2); } }); r.pipe(w); await tick(6); const early = pushed < 20; await new Promise((d) => w.on('finish', d)); return [early, pushed]; },
  strings: async () => { const got = []; const w = new Writable({ write(c, e, cb) { got.push([Buffer.isBuffer(c), e, String(c)]); cb(); } }); w.write('é'); w.write('ff', 'hex'); w.end(Buffer.from('x')); await new Promise((r) => w.on('finish', r)); return got; },
  keepStrings: async () => { const got = []; const w = new Writable({ decodeStrings: false, defaultEncoding: 'latin1', write(c, e, cb) { got.push([c, e]); cb(); } }); w.write('a'); w.end('b', 'utf8'); await new Promise((r) => w.on('finish', r)); return got; },
  objects: async () => { const got = []; const t = new Transform({ objectMode: true, transform(o, e, cb) { cb(null, { n: o.n * 2 }); } }); t.on('data', (o) => got.push(o)); t.write({ n: 1 }); t.end({ n: 2 }); await new Promise((r) => t.on('end', r)); return got; },
  typedChunks: async () => { const got = []; const w = new Writable({ write(c, e, cb) { got.push([Buffer.isBuffer(c), c.length]); cb(); } }); w.write(new Uint16Array(2)); w.write(new DataView(new ArrayBuffer(3))); const r = new Readable({ read() {} }); r.push(new Float32Array(1)); r.push(null); w.end(); await new Promise((d) => w.on('finish', d)); return [got, (await r.toArray())[0].length]; },
  badChunk: () => { const w = new Writable({ write(c, e, cb) { cb(); } }); return [5, {}, null].map((v) => { try { w.write(v); return 'ok'; } catch (e) { return e.code; } }); },
  paused: async () => { const r = new Readable({ read() {} }); const got = []; r.on('readable', () => { let c; while ((c = r.read(2)) !== null) got.push(String(c)); }); r.push('abc'); r.push('de'); await tick(); r.push(null); await new Promise((d) => r.on('end', d)); return got; },
  encoding: async () => { const r = new Readable({ read() {} }); r.setEncoding('utf8'); const b = Buffer.from('é€'); for (const x of b) r.push(Buffer.from([x])); r.push(null); return text(r); },
  unshift: async () => { const r = new Readable({ read() {} }); r.push('b'); r.unshift('a'); r.push(null); return text(r); },
  unpipe: async () => { const got = []; const r = new Readable({ read() {} }); const w = new Writable({ write(c, e, cb) { got.push(String(c)); cb(); } }); r.pipe(w); r.push('a'); await tick(); r.unpipe(w); r.push('b'); await tick(); return [got, r.readableFlowing]; },
  cork: async () => { const got = []; const w = new Writable({ writev(cs, cb) { got.push(cs.map((c) => String(c.chunk))); cb(); } }); w.cork(); w.write('a'); w.write('b'); w.uncork(); w.end('c'); await new Promise((r) => w.on('finish', r)); return got; },
  events: async () => { const t = new PassThrough(); const seen = log(t, ['end', 'finish', 'close', 'prefinish']); t.resume(); t.end('x'); await tick(5); return seen; },
  destroyed: async () => { const r = new Readable({ read() {}, destroy(e, cb) { seen.push('_destroy'); cb(e); } }); const seen = log(r, ['error', 'close', 'end']); r.destroy(new Error('why')); await tick(5); return [seen, r.destroyed, r.errored && r.errored.message, r.closed]; },
  writeError: async () => { const w = new Writable({ write(c, e, cb) { cb(new Error('bad')); } }); const seen = log(w, ['error', 'close', 'finish']); w.write('a', (e) => seen.push('cb:' + e.message)); await tick(5); return seen; },
  afterEnd: async () => { const w = new Writable({ write(c, e, cb) { cb(); } }); const seen = log(w, ['error', 'close', 'finish']); w.end(); w.write('x', (e) => seen.push('cb:' + e.code)); await tick(5); return seen; },
  construct: async () => { const seen = []; const w = new Writable({ construct(cb) { seen.push('construct'); setTimeout(cb, 2); }, write(c, e, cb) { seen.push('write'); cb(); }, final(cb) { seen.push('final'); cb(); } }); w.end('a'); await new Promise((r) => w.on('close', r)); return seen; },
  pipeline: async () => { const got = []; const err = await new Promise((r) => pipeline(Readable.from(['a', 'b']), new Transform({ transform(c, e, cb) { cb(null, String(c).toUpperCase()); } }), new Writable({ write(c, e, cb) { got.push(String(c)); cb(); } }), r)); return [err === undefined, got]; },
  pipelineError: async () => { const last = new PassThrough(); const err = await new Promise((r) => pipeline(new Readable({ read() { this.destroy(new Error('src')); } }), last, r)); return [err.message, last.destroyed]; },
  pipelineGenerators: async () => { let t = ''; await stream.promises.pipeline(['a', 'b'], async function* (s) { for await (const c of s) yield c + '!'; }, async (s) => { for await (const c of s) t += c; }); return t; },
  finished: async () => { const r = new Readable({ read() {} }); const p = new Promise((d) => finished(r, (e) => d(e && e.code))); r.destroy(); return p; },
  halfOpen: async () => { const d = new Duplex({ read() {}, write(c, e, cb) { cb(); } }); const seen = log(d, ['finish', 'end', 'close']); d.resume(); d.end(); await tick(5); const before = seen.slice(); d.push(null); await tick(5); return [before, seen]; },
  operators: async () => [await Readable.from([1, 2, 3, 4]).filter((n) => n % 2).map((n) => n * 10).toArray(), await Readable.from([1, 2, 3]).reduce((a, b) => a + b, 0), await Readable.from([1, 2, 3]).take(2).toArray()],
  signal: async () => { const ac = new AbortController(); const r = stream.addAbortSignal(ac.signal, new Readable({ read() {} })); const seen = log(r, ['error', 'close']); ac.abort(); await tick(5); return seen; },
  compose: async () => text(stream.compose(Readable.from(['a', 'b']), new Transform({ transform(c, e, cb) { cb(null, c + '-'); } }))),
  legacy: () => { const Old = function () { stream.call(this); }; require('util').inherits(Old, stream); const o = new Old(); return [o instanceof stream, o instanceof EventEmitter, typeof o.pipe, new Writable() instanceof stream, new Duplex() instanceof Writable, new Writable() instanceof Readable]; },
  defaults: () => [stream.getDefaultHighWaterMark(false), stream.getDefaultHighWaterMark(true), new Readable().readableHighWaterMark, new Writable({ objectMode: true }).writableHighWaterMark],
  fromWeb: async () => text(Readable.fromWeb(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('we')); c.enqueue(new TextEncoder().encode('b')); c.close(); } }))),
  fromWebError: async () => { try { await text(Readable.fromWeb(new ReadableStream({ start(c) { c.error(new Error('remote')); } }))); return 'no error'; } catch (e) { return e.message; } },
  fromWebCancel: async () => { let cancelled = false; const r = Readable.fromWeb(new ReadableStream({ cancel() { cancelled = true; } })); r.on('error', () => {}); r.destroy(); await tick(5); return cancelled; },
  toWeb: async () => new Response(Readable.toWeb(Readable.from([Buffer.from('to'), Buffer.from('web')]))).text(),
  toWebError: async () => { try { await new Response(Readable.toWeb(new Readable({ read() { this.destroy(new Error('local')); } }))).text(); return 'no error'; } catch (e) { return e.message; } },
  writableFromWeb: async () => { const got = []; const w = Writable.fromWeb(new WritableStream({ write(c) { got.push(String(c)); }, close() { got.push('close'); } })); w.write('a'); w.end('b'); await new Promise((r) => w.on('finish', r)); return got.length; },
  writableToWeb: async () => { const got = []; const n = new Writable({ write(c, e, cb) { got.push(String(c)); cb(); } }); const w = Writable.toWeb(n).getWriter(); await w.write('a'); await w.close(); return [got, n.writableFinished]; },
  duplexFromWeb: async () => { const t = new TransformStream({ transform(c, k) { k.enqueue(Buffer.from(String(c).toUpperCase())); } }); const d = Duplex.fromWeb(t); d.end('abc'); return text(d); },
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) { try { out[name] = await until(Promise.resolve(fn())); } catch (e) { out[name] = 'THROW ' + (e.code || e.message); } }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('stream, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(JSON.stringify(real)).not.toMatch(/NEVER|THROW/);
    expect(ours).toEqual(real);
  }, 60_000);
});
