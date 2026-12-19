/** The zlib module against real Node: streaming, flushing, options, errors. */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const zlib = require('zlib');
const { Readable, Writable, pipeline } = require('stream');
const out = {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = (p) => Promise.race([p, tick(1500).then(() => 'NEVER')]);
const code = (f) => { try { const v = f(); return v === undefined ? 'ok' : v; } catch (e) { return [e.name, e.code, e.errno, e.message]; } };
const ended = (s) => new Promise((r) => s.on('end', r));
const log = (s, names) => { const seen = []; for (const e of names) s.on(e, (v) => seen.push(v instanceof Error ? e + ':' + v.code : e)); return seen; };
const text = async (s) => { const c = []; for await (const d of s) c.push(d); return Buffer.concat(c).toString(); };
const big = Buffer.from(Array.from({ length: 60000 }, (_, i) => (i * 7919) % 251));
const cases = {
  roundTrips: async () => { const r = []; for (const [c, d] of [['gzip', 'gunzip'], ['deflate', 'inflate'], ['deflateRaw', 'inflateRaw'], ['gzip', 'unzip'], ['deflate', 'unzip']]) { const z = zlib[c + 'Sync'](big); r.push(zlib[d + 'Sync'](z).equals(big), await new Promise((k, j) => zlib[c](big, (e, b) => (e ? j(e) : zlib[d](b, (f, o) => (f ? j(f) : k(o.equals(big))))))), (await text(Readable.from([z.subarray(0, 100), z.subarray(100)]).pipe(zlib['create' + d[0].toUpperCase() + d.slice(1)]()))) === big.toString()); } return r; },
  flush: async () => { const g = zlib.createGzip(); const u = zlib.createGunzip(); g.pipe(u); g.write('part'); g.flush(); return until(new Promise((r) => u.once('data', (d) => r(String(d))))); },
  flushOption: async () => { const g = zlib.createDeflate({ flush: zlib.constants.Z_SYNC_FLUSH }); g.write('part'); const u = zlib.createInflate(); g.on('data', (d) => u.write(d)); return until(new Promise((r) => u.once('data', (d) => r(String(d))))); },
  flushCallback: async () => { const g = zlib.createGzip(); g.resume(); const s = []; g.write('a', () => s.push('write')); g.flush(() => s.push('flush')); g.flush(zlib.constants.Z_SYNC_FLUSH, () => s.push('sync')); await tick(10); g.end(); await ended(g); g.flush(() => s.push('late')); await tick(10); return s; },
  outputStreams: async () => { const u = zlib.createGunzip(); let n = 0; u.on('data', () => n++); u.write(zlib.gzipSync(big).subarray(0, -20)); await tick(20); return n > 0; },
  level: () => [0, 1, 9].map((level) => { const z = zlib.deflateSync('abc'.repeat(1000), { level }); return [z.length > 3000, zlib.inflateSync(z).length]; }),
  dictionary: () => { const dictionary = Buffer.from('hello world'); const z = zlib.deflateSync('hello world', { dictionary }); const raw = zlib.deflateRawSync('hello world', { dictionary }); return [zlib.inflateSync(z, { dictionary }).toString(), zlib.inflateRawSync(raw, { dictionary }).toString(), code(() => zlib.inflateSync(z)), code(() => zlib.inflateSync(z, { dictionary: Buffer.from('other') }))]; },
  badInput: async () => [code(() => zlib.gunzipSync(Buffer.from('nope'))), code(() => zlib.inflateSync(Buffer.from('nope'))), code(() => zlib.inflateRawSync(Buffer.from([0xff, 0xff]))), await new Promise((r) => zlib.gunzip(Buffer.from('nope'), (e, b) => r([e.code, e.errno, e.message, b === undefined]))), code(() => zlib.inflateSync(zlib.deflateSync('hello hello').subarray(0, 6))), code(() => zlib.gunzipSync(Buffer.alloc(0)))],
  badCrc: () => { const z = zlib.gzipSync('hello'); z[z.length - 8] ^= 1; return code(() => zlib.gunzipSync(z)); },
  truncatedAllowed: () => zlib.gunzipSync(zlib.gzipSync('hello hello hello').subarray(0, -8), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString(),
  badStream: async () => { const u = zlib.createGunzip(); const s = log(u, ['error', 'close', 'end', 'finish']); u.end('nope'); await tick(20); return [s, u.destroyed]; },
  truncatedStream: async () => { const u = zlib.createGunzip(); const s = log(u, ['error', 'close', 'end']); u.resume(); u.end(zlib.gzipSync('hello').subarray(0, 12)); await tick(20); return s; },
  emptyStream: async () => { const u = zlib.createGunzip(); const s = log(u, ['error', 'close', 'end']); u.resume(); u.end(); await tick(20); return s; },
  members: async () => { const two = Buffer.concat([zlib.gzipSync('a'), zlib.gzipSync('b')]); return [zlib.gunzipSync(two).toString(), await new Promise((r) => zlib.gunzip(two, (e, b) => r(e ? e.code : b.toString()))), await text(Readable.from([two.subarray(0, 24), two.subarray(24)]).pipe(zlib.createGunzip())), zlib.gunzipSync(Buffer.concat([two, Buffer.alloc(8)])).toString()]; },
  maxOutput: async () => { const z = zlib.gzipSync('a'.repeat(1000)); return [code(() => zlib.gunzipSync(z, { maxOutputLength: 10 })), await new Promise((r) => zlib.gunzip(z, { maxOutputLength: 10 }, (e) => r(e.code)))]; },
  bytes: async () => { const g = zlib.createGzip(); g.resume(); g.write('hel'); g.end('lo'); await ended(g); return g.bytesWritten; },
  info: () => { const r = zlib.gzipSync('a', { info: true }); return [Object.keys(r), r.engine instanceof zlib.Gzip, Buffer.isBuffer(r.buffer)]; },
  inputs: () => [code(() => zlib.gzipSync(5)), code(() => zlib.gzipSync()), zlib.gunzipSync(zlib.gzipSync(new Uint16Array([1, 2]))).length, zlib.gunzipSync(zlib.gzipSync(new ArrayBuffer(3))).length].map((v) => (Array.isArray(v) ? v.slice(0, 2) : v)),
  ranges: () => [code(() => zlib.createGzip({ level: 10 })), code(() => zlib.createGzip({ windowBits: 8 })), code(() => zlib.gzipSync('a', { memLevel: 0 })), code(() => zlib.createGzip({ chunkSize: 1 })), code(() => zlib.createGzip({ level: 'x' })).slice(0, 2)],
  noCallback: () => code(() => zlib.gzip('a')).slice(0, 2),
  extended: async () => { class Mine extends zlib.DeflateRaw { constructor(o) { super(o); this.n = 0; } _transform(c, e, cb) { this.n += c.length; super._transform(c, e, cb); } } const m = new Mine(); m.end('hello'); const t = zlib.inflateRawSync(Buffer.concat(await m.toArray())).toString(); return [t, m.n, m instanceof zlib.DeflateRaw, zlib.Gzip() instanceof zlib.Gzip]; },
  called: () => { function Sync(o) { zlib.Inflate.call(this, o); } require('util').inherits(Sync, zlib.Inflate); const s = new Sync({}); return s._processChunk(zlib.deflateSync('sync'), zlib.constants.Z_FINISH).toString(); },
  handle: () => { const Handle = zlib.createInflate()._handle.constructor; const h = new Handle(zlib.constants.INFLATE); const st = new Uint32Array(2); h.init(15, -1, 8, 0, st, () => {}, undefined); const z = zlib.deflateSync('raw handle'); const o = Buffer.alloc(64); h.writeSync(zlib.constants.Z_PARTIAL_FLUSH, z, 0, z.length, o, 0, 64); return [64 - st[0], st[1], o.subarray(0, 64 - st[0]).toString()]; },
  reset: async () => { const g = zlib.createDeflate(); const c = []; g.on('data', (d) => c.push(d)); g.write('old'); g.flush(); await tick(10); c.length = 0; g.reset(); g.end('new'); await ended(g); return zlib.inflateSync(Buffer.concat(c)).toString(); },
  params: async () => { const g = zlib.createDeflate({ level: 9 }); const c = []; g.on('data', (d) => c.push(d)); g.write('one'); await new Promise((r) => g.params(0, zlib.constants.Z_DEFAULT_STRATEGY, r)); g.end('two'); await ended(g); return zlib.inflateSync(Buffer.concat(c)).toString(); },
  close: async () => { const g = zlib.createGzip(); const s = log(g, ['close', 'end']); await until(new Promise((r) => g.close(r))); return [s, g.destroyed, g._handle]; },
  pipeline: async () => { let n = 0; await new Promise((r, j) => pipeline(Readable.from([big, big]), zlib.createGzip(), zlib.createGunzip(), new Writable({ write(c, e, cb) { n += c.length; setTimeout(cb, 0); } }), (e) => (e ? j(e) : r()))); return n; },
  crc: () => [zlib.crc32('hello'), zlib.crc32('lo', zlib.crc32('hel'))],
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) { try { out[name] = await until(Promise.resolve(fn())); } catch (e) { out[name] = 'THROW ' + (e.code || e.message); } }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('zlib, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(JSON.stringify(real)).not.toMatch(/NEVER|THROW/);
    expect(ours).toEqual(real);
  }, 60_000);
});
