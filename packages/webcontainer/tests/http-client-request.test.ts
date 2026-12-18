/**
 * `http.request` against real Node: the program runs in both and every case
 * must give the same result.
 *
 * Before 2026-12-18 only 2 of the first 23 matched: no setTimeout(), no
 * callbacks on write() and end(), no 'finish' or 'close', destroy() did not
 * stop the request, a URL object lost its path, and a process whose request
 * had no 'response' listener never exited.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const http = require('http');
const out = {};
const until = (f, ms = 1500) => Promise.race([new Promise(f), new Promise((r) => setTimeout(() => r('NEVER'), ms))]);
(async () => {
  const server = http.createServer((q, r) => { if (q.url === '/slow') return void setTimeout(() => r.end('late'), 600); let b = ''; q.on('data', (d) => b += d); q.on('end', () => { r.setHeader('x-a', '1'); r.end(JSON.stringify({ m: q.method, b, h: { num: q.headers['x-num'], list: q.headers['x-list'], cookie: q.headers.cookie, auth: q.headers.authorization, type: q.headers['content-type'] } })); }); });
  await new Promise((r) => server.listen(0, r));
  const base = { host: '127.0.0.1', port: server.address().port, agent: false };
  const body = (rq) => until((done) => { rq.on('error', (e) => done('ERR ' + e.code)); rq.on('response', (s) => { let b = ''; s.on('data', (d) => b += d); s.on('end', () => done(b)); }); });
  const cases = {
    getHeaderCase: async () => { const q = http.request({ ...base, headers: { 'X-Foo': 'a', 'x-num': 5 } }); const v = [q.getHeader('x-foo'), q.getHeader('X-FOO'), q.getHeader('x-num'), q.getRawHeaderNames().includes('X-Foo')]; const b = body(q); q.end(); await b; return v; },
    setTwice: async () => { const q = http.request({ ...base, headers: { 'X-List': 'a' } }); q.setHeader('x-list', 'b'); const b = body(q); q.end(); return b; },
    listHeader: async () => { const q = http.request({ ...base, headers: { 'x-list': ['a', 'b'], cookie: ['a=1', 'b=2'] } }); const b = body(q); q.end(); return b; },
    auth: async () => { const q = http.request({ ...base, auth: 'me:pw' }); const b = body(q); q.end(); return b; },
    writeEnc: async () => { const q = http.request({ ...base, method: 'POST' }); const b = body(q); q.write('636174', 'hex'); q.end('eHl6', 'base64'); return b; },
    callbacks: async () => { const q = http.request({ ...base, method: 'POST' }); const b = body(q); const seen = []; const all = until((done) => q.write('a', () => { seen.push('write'); q.end('b', () => { seen.push('end'); done(seen); }); })); return [await all, await b]; },
    endReturns: async () => { const q = http.request(base); const b = body(q); const v = q.end() === q; await b; return [v, q.setHeader === undefined]; },
    finish: async () => { const q = http.request(base); const b = body(q); const f = until((d) => q.on('finish', () => d('finish'))); q.end(); return [await f, await b]; },
    close: async () => { const q = http.request(base); const f = until((d) => q.on('close', () => d('close'))); const b = body(q); q.end(); await b; return f; },
    afterSent: async () => { const q = http.request({ ...base, method: 'POST' }); const b = body(q); q.write('x'); let v; try { q.setHeader('a', 'b'); v = 'no error'; } catch (e) { v = e.code; } q.end(); await b; return v; },
    noResponseListener: async () => { const q = http.request(base); const f = until((d) => q.on('close', () => d('close'))); q.end(); return f; },
    destroyBefore: async () => { const q = http.request(base); const b = body(q); q.destroy(); return b; },
    destroyDuring: async () => { const q = http.request({ ...base, path: '/slow' }); const b = body(q); q.end(); setTimeout(() => q.destroy(), 50); return b; },
    destroyError: async () => { const q = http.request({ ...base, path: '/slow' }); const b = body(q); q.end(); q.destroy(Object.assign(new Error('mine'), { code: 'MINE' })); return b; },
    abort: async () => { const q = http.request({ ...base, path: '/slow' }); const b = body(q); const a = until((d) => q.on('abort', () => d('abort'))); q.end(); setTimeout(() => q.abort(), 50); return [await a, await b, q.aborted, q.destroyed]; },
    timeout: async () => { const q = http.request({ ...base, path: '/slow' }); const b = body(q); const t = until((d) => { q.setTimeout(100, () => d('timeout')); }); q.end(); return [await t, await b]; },
    timeoutOption: async () => { const q = http.request({ ...base, path: '/slow', timeout: 100 }); const b = body(q); const t = until((d) => q.on('timeout', () => d('timeout'))); q.end(); return [await t, await b]; },
    noTimeout: async () => { const q = http.request({ ...base, timeout: 300 }); const b = body(q); let hit = false; q.on('timeout', () => { hit = true; }); q.end(); await b; await new Promise((r) => setTimeout(r, 500)); return hit; },
    props: async () => { const q = http.request({ ...base, path: '/p?x=1', method: 'post' }); const b = body(q); q.end(); await b; return [q.method, q.path, q.host, q.protocol]; },
    badPath: async () => { try { http.request({ ...base, path: '/a b' }); return 'no error'; } catch (e) { return e.code; } },
    instance: async () => { const q = http.request(base); const b = body(q); q.end(); await b; return [q instanceof http.ClientRequest, q instanceof http.OutgoingMessage, q instanceof require('stream')]; },
    signal: async () => { const ac = new AbortController(); const q = http.request({ ...base, path: '/slow', signal: ac.signal }); const b = until((d) => q.on('error', (e) => d([e.name, e.code]))); q.end(); setTimeout(() => ac.abort(), 50); return b; },
    signalAborted: async () => { const q = http.request({ ...base, signal: AbortSignal.abort() }); const b = until((d) => q.on('error', (e) => d([e.name, e.code]))); q.end(); return b; },
    urlAuth: async () => { const q = http.request('http://us%20er:p%3Aw@127.0.0.1:' + base.port + '/', { agent: false }); const b = body(q); q.end(); return b; },
    arrayHeaders: async () => { const q = http.request({ ...base, headers: ['Host', 'h', 'X-List', 'a', 'X-Num', '7'] }); const b = body(q); q.end(); return b; },
    badMethod: async () => { try { http.request({ ...base, method: 'A B' }); return 'no error'; } catch (e) { return e.code; } },
    undefinedHeader: async () => { try { http.request({ ...base, headers: { a: undefined } }); return 'no error'; } catch (e) { return e.code; } },
    head: async () => { const q = http.request({ ...base, method: 'HEAD' }); const b = body(q); q.end(); return b; },
    resDestroy: async () => { const q = http.request(base); const c = until((d) => q.on('close', () => d('close'))); q.on('error', () => {}); q.on('response', (s) => s.destroy()); q.end(); return c; },
    cbOnce: async () => { let n = 0; await until((d) => http.get(base, (s) => { n++; s.resume(); s.on('end', d); })); return n; },
    refused: async () => { const q = http.request({ host: '127.0.0.1', port: 1, agent: false }); const b = body(q); q.end(); return b; },
    splitUtf8: async () => { const s2 = http.createServer((q, r) => { r.end('é€😀'); }); await new Promise((r) => s2.listen(0, r)); const v = await until((d) => http.get({ ...base, port: s2.address().port }, (s) => { s.setEncoding('utf8'); const t = []; s.on('data', (x) => t.push(typeof x, x)); s.on('end', () => d(t)); })); s2.close(); return v; },
    urlObject: async () => { const q = http.request(new URL('http://127.0.0.1:' + base.port + '/u'), { method: 'PUT', agent: false }); const b = body(q); q.end(); return [q.path, await b]; },
  };
  for (const [k, f] of Object.entries(cases)) { try { out[k] = await f(); } catch (e) { out[k] = 'THROW ' + e.message; } }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('http.request, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(Object.keys(real).length).toBeGreaterThan(30);
    expect(ours).toEqual(real);
  }, 120_000);
});
