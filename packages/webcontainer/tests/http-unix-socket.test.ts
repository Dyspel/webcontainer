/**
 * `http.request({ socketPath })` reaches an HTTP server listening on that
 * unix socket path.
 *
 * nuxt's dev server answers every page through this: nitro's dev worker
 * listens on a socket path (nitropack nitro-dev.mjs) and nuxi proxies each
 * request to it with httpxy, which passes `socketPath` to http.request. Our
 * client ignored the option and dialled localhost:80 instead, so the proxy
 * never got an answer: the "requests get no answer within 15 s" wall in the
 * capability matrix's nuxt dev serve row.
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

const MAIN = `
const http = require('http');
const SOCK = '/tmp/wc-http-test.sock';
const out = {};
const watchdog = setTimeout(() => { console.log('PARTIAL ' + JSON.stringify(out)); process.exit(3); }, 8000);
const get = (opts, body) => new Promise((resolve, reject) => {
  const req = http.request(opts, (res) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { data += c; });
    res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], data }));
  });
  req.on('error', (e) => resolve({ error: e.code || e.message }));
  if (body) req.write(body);
  req.end();
});
(async () => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'text/plain');
      res.end(req.method + ' ' + req.url + ' host=' + req.headers.host + (body ? ' body=' + body : ''));
    });
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(SOCK, r); });
  out.get = await get({ socketPath: SOCK, path: '/page?x=1', headers: { host: 'localhost' } });
  out.post = await get({ socketPath: SOCK, path: '/api', method: 'POST', headers: { host: 'localhost' } }, 'hi');
  out.missing = await get({ socketPath: '/tmp/nobody-http.sock', path: '/' });
  await new Promise((r) => server.close(r));
  clearTimeout(watchdog);
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('http over unix socket paths', () => {
  it('http.request({ socketPath }) reaches the server on that path', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.mount({ 'main.js': { file: { contents: MAIN } } });
      const p = await c.spawn('node', ['main.js']);
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      const code = await Promise.race([p.exit, new Promise<string>((r) => setTimeout(() => r('no exit after 12s'), 12_000))]);
      await new Promise((r) => setTimeout(r, 20));
      expect(code, out).toBe(0);
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      expect(line, out).toBeTruthy();
      expect(JSON.parse(line!.slice(7))).toEqual({
        get: { status: 200, type: 'text/plain', data: 'GET /page?x=1 host=localhost' },
        post: { status: 200, type: 'text/plain', data: 'POST /api host=localhost body=hi' },
        missing: { error: 'ENOENT' },
      });
    } finally {
      c.teardown();
    }
  }, 30_000);
});
