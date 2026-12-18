/**
 * `http.ServerResponse` against real Node: the program below runs in both,
 * and every case must give the same result on the server side and for the
 * client reading the response.
 *
 * Before 2026-12-18 all of them differed. The ones that bit: end() and
 * write() ignored their callbacks and encodings, several cookies were joined
 * into one, and a body without writeHead() never called it, so `on-headers`
 * (express-session, compression) never ran.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const http = require('http');
const { Readable, pipeline } = require('stream');
const out = {};
const until = (f, ms = 1500) => Promise.race([new Promise(f), new Promise((r) => setTimeout(() => r('NEVER'), ms))]);
const cases = {
  endCb: (q, r, n) => { r.end('x', () => n('called')); },
  endOnlyCb: (q, r, n) => { r.end(() => n('called')); },
  endEncCb: (q, r, n) => { r.end('eHl6', 'base64', () => n('called')); },
  writeCb: (q, r, n) => { r.write('a', () => { r.end('b'); n('called'); }); },
  writeEnc: (q, r, n) => { r.write('636174', 'hex'); r.end(); n('ok'); },
  cookies: (q, r, n) => { r.setHeader('Set-Cookie', ['a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT', 'b=2']); n(r.getHeader('set-cookie')); r.end(); },
  headHeaders: (q, r, n) => { r.writeHead(201, 'Made', { 'X-A': 'one', 'Set-Cookie': ['c=3', 'd=4'] }); r.end(); n([r.statusCode, r.statusMessage, r.headersSent]); },
  headArray: (q, r, n) => { r.writeHead(200, ['X-List', 'v1', 'X-Two', 'v2']); r.end(); n('ok'); },
  numHeader: (q, r, n) => { r.setHeader('X-Num', 5); n([r.getHeader('x-num'), r.getHeaderNames(), JSON.stringify(r.getHeaders())]); r.end(); },
  rawNames: (q, r, n) => { r.setHeader('X-CaSe', 'v'); n(r.getRawHeaderNames()); r.end(); },
  chain: (q, r, n) => { n(r.setHeader('a', 'b') === r); r.end(); },
  afterSent: (q, r, n) => { r.writeHead(200); try { r.setHeader('a', 'b'); n('no error'); } catch (e) { n(e.code); } r.end(); },
  setHeaders: (q, r, n) => { r.setHeaders(new Map([['m1', 'x'], ['m2', 'y']])); n(r.getHeader('m2')); r.end(); },
  badHeader: (q, r, n) => { try { r.setHeader('a', undefined); n('no error'); } catch (e) { n(e.code); } r.end(); },
  endReturns: (q, r, n) => { n(r.end('z') === r); },
  flags: (q, r, n) => { const a = [r.headersSent, r.writableEnded, r.writableFinished, r.finished, r.req === q]; r.end('q'); n([a, [r.headersSent, r.writableEnded, r.finished]]); },
  pipelineBody: (q, r, n) => { pipeline(Readable.from(['p1', 'p2']), r, (e) => n(e ? e.message : 'done')); },
  pipe: (q, r, n) => { r.on('finish', () => n('finish')); Readable.from(['q1', 'q2']).pipe(r); },
  writeAfterEnd: (q, r, n) => { r.on('error', (e) => n(e.code)); r.end('x'); r.write('y'); },
  noContent: (q, r, n) => { r.statusCode = 204; r.end(); n('ok'); },
  implicitHead: (q, r, n) => { const orig = r.writeHead; r.writeHead = function (...a) { this.setHeader('x-late', 'set by a writeHead hook'); return orig.apply(this, a); }; r.end('body'); n(r.hasHeader('x-late')); },
  headerField: (q, r, n) => { const before = r._header; r.write('a'); n([before, typeof r._header, r.headersSent]); r.end(); },
  appendCookies: (q, r, n) => { r.appendHeader('Set-Cookie', 'a=1'); r.appendHeader('set-cookie', ['b=2', 'c=3']); n(r.getHeader('Set-Cookie')); r.end(); },
  fromHeaders: (q, r, n) => { const h = new Headers({ 'x-h': '1' }); h.append('set-cookie', 'a=1'); h.append('set-cookie', 'b=2'); r.setHeaders(h); n(r.getHeader('set-cookie')); r.end(); },
  badName: (q, r, n) => { try { r.setHeader('a b', 'x'); n('no error'); } catch (e) { n(e.code); } r.end(); },
  badChar: (q, r, n) => { try { r.setHeader('a', 'x\ny'); n('no error'); } catch (e) { n(e.code); } r.end(); },
  badStatus: (q, r, n) => { try { r.writeHead(42); n('no error'); } catch (e) { n([e.name, e.code]); } r.end(); },
  badChunk: (q, r, n) => { const codes = []; for (const c of [null, 5, {}]) { try { r.write(c); codes.push('no error'); } catch (e) { codes.push(e.code); } } n(codes); r.end(); },
  removeSent: (q, r, n) => { r.setHeader('a', 'b'); r.flushHeaders(); const codes = []; for (const f of [() => r.removeHeader('a'), () => r.appendHeader('a', 'c'), () => r.writeHead(200)]) { try { f(); codes.push('no error'); } catch (e) { codes.push(e.code); } } n(codes); r.end(); },
  bodyOn204: (q, r, n) => { r.writeHead(204); r.end('dropped'); n('ok'); },
  order: (q, r, n) => { const seen = []; r.on('finish', () => seen.push('finish')); r.on('close', () => { seen.push('close'); n(seen); }); r.write('a', () => seen.push('write')); r.end('b', () => seen.push('end')); seen.push('sync'); },
  endTwice: (q, r, n) => { r.end('once'); r.end(() => n('called')); },
  reuseBuffer: (q, r, n) => { const b = Buffer.from('aaa'); r.write(b, () => { b.fill('b'); r.write(b, () => { r.end(); n('ok'); }); }); },
  statusText: (q, r, n) => { r.statusCode = 404; r.statusMessage = 'Nope'; r.end(); n('ok'); },
  unknownStatus: (q, r, n) => { r.writeHead(299); r.end(); n(r.statusMessage); },
  instance: (q, r, n) => { n([r instanceof http.ServerResponse, typeof http.OutgoingMessage === 'function' && r instanceof http.OutgoingMessage, r instanceof require('stream')]); r.end(); },
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) {
    let note; const noted = until((r) => { note = r; });
    const server = http.createServer((q, r) => { try { fn(q, r, note); } catch (e) { note('THROW ' + e.message); try { r.end(); } catch {} } });
    await new Promise((r) => server.listen(0, r));
    const res = await until((done) => {
      const rq = http.get({ port: server.address().port, host: '127.0.0.1', agent: false }, (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (d) => b += d); res.on('end', () => {
        const h = { ...res.headers }; for (const k of ['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length']) delete h[k];
        done([res.statusCode, res.statusMessage, b, h]); }); });
      rq.on('error', (e) => done('client ' + e.code));
    });
    out[name] = [await noted, res];
    server.close();
  }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('http.ServerResponse, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(Object.keys(real).length).toBeGreaterThan(30);
    expect(ours).toEqual(real);
  }, 120_000);
});
