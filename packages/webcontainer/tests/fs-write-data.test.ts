/**
 * What the file-writing functions put in a file, against real Node.
 *
 * appendFile() read the existing file as text and wrote it back, which
 * destroyed binary files. writeFile() ignored its options, so
 * `writeFileSync('x.png', data, 'base64')` wrote the base64 text itself.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const fs = require('fs'), path = require('path'), os = require('os');
const { Readable } = require('stream');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-'));
const bin = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]);
const out = {};
const f = path.join(dir, 'f');
const code = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code; } };
const cb = (fn) => new Promise((done) => fn((e) => done(e ? e.code : null)));
const stream = (opts, write) => new Promise((done, bad) => { const w = fs.createWriteStream(f, opts); w.on('error', bad); w.on('finish', done); write(w); });
const cases = {
  appendBinary: () => { fs.writeFileSync(f, bin); fs.appendFileSync(f, bin); },
  appendText: () => { fs.writeFileSync(f, bin); fs.appendFileSync(f, 'é'); },
  appendNew: () => { fs.appendFileSync(f, bin); },
  appendHex: () => { fs.writeFileSync(f, 'a'); fs.appendFileSync(f, '62', 'hex'); },
  appendCallback: async () => { fs.writeFileSync(f, bin); await cb((d) => fs.appendFile(f, bin, d)); await cb((d) => fs.appendFile(f, '62', { encoding: 'hex' }, d)); },
  appendPromise: async () => { await fs.promises.writeFile(f, bin); await fs.promises.appendFile(f, bin); await fs.promises.appendFile(f, 'YWJj', 'base64'); },
  base64: () => { fs.writeFileSync(f, bin.toString('base64'), 'base64'); },
  latin1: () => { fs.writeFileSync(f, 'é\xff', { encoding: 'latin1' }); },
  utf16: () => { fs.writeFileSync(f, 'é', 'utf16le'); },
  nullEncoding: () => { fs.writeFileSync(f, 'é', { encoding: null }); },
  callbackHex: async () => { await cb((d) => fs.writeFile(f, 'fffe', 'hex', d)); },
  promiseHex: async () => { await fs.promises.writeFile(f, 'fffe', { encoding: 'hex' }); },
  flagA: () => { fs.writeFileSync(f, 'a'); fs.writeFileSync(f, 'b', { flag: 'a' }); },
  flagWx: () => { const r = code(() => fs.writeFileSync(f, 'a', { flag: 'wx' })); out.wx = [r, code(() => fs.writeFileSync(f, 'b', { flag: 'wx' }))]; },
  flagAx: () => { fs.writeFileSync(f, 'a'); out.ax = code(() => fs.writeFileSync(f, 'b', { flag: 'ax' })); },
  views: () => { const a = new Uint16Array([1, 2, 3, 4]); fs.writeFileSync(f, a.subarray(1, 3)); fs.appendFileSync(f, new DataView(a.buffer, 6, 2)); },
  descriptor: () => { const fd = fs.openSync(f, 'w'); fs.writeFileSync(fd, 'one'); fs.writeFileSync(fd, '74776f', 'hex'); fs.appendFileSync(fd, bin); fs.closeSync(fd); },
  handle: async () => { const h = await fs.promises.open(f, 'w'); await h.writeFile('6f6e65', 'hex'); await h.appendFile(bin); await fs.promises.writeFile(h, 'x'); await h.close(); },
  iterable: async () => { await fs.promises.writeFile(f, ['a', 'é', bin]); },
  asyncIterable: async () => { await fs.promises.writeFile(f, (async function* () { yield 'a'; yield bin; })()); },
  readable: async () => { await fs.promises.writeFile(f, Readable.from(['a', 'b'])); },
  badData: () => { out.bad = [5, {}, null, undefined, new ArrayBuffer(2)].map((v) => [code(() => fs.writeFileSync(f, v)), code(() => fs.appendFileSync(f, v))]); fs.writeFileSync(f, ''); },
  streamEncodings: () => stream(undefined, (w) => { w.write('6162', 'hex'); w.write('é'); w.write(bin); w.end('YWJj', 'base64'); }),
  streamDefault: () => stream('hex', (w) => { w.write('6162'); w.end('63'); }),
  streamOption: () => stream({ encoding: 'latin1' }, (w) => w.end('é')),
  streamAppend: () => { fs.writeFileSync(f, bin); return stream({ flags: 'a' }, (w) => w.end(bin)); },
  streamReuse: () => stream(undefined, (w) => { const b = Buffer.from('aa'); w.write(b, () => { b.fill('b'); w.end(b); }); }),
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) {
    fs.rmSync(f, { force: true });
    try { await fn(); out[name] = fs.readFileSync(f).toString('hex'); } catch (e) { out[name] = 'THROW ' + (e.code || e.message); }
  }
  fs.rmSync(dir, { recursive: true });
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('writing files, checked against real Node', () => {
  it('leaves the same bytes in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(Object.values(real).filter((v) => String(v).startsWith('THROW'))).toEqual([]);
    expect(ours).toEqual(real);
  }, 60_000);
});
