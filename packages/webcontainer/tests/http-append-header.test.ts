/**
 * `appendHeader()` on outgoing messages (Node 18.3+), on both the client
 * request and the server response.
 *
 * nitro's dev proxy calls `proxyReq.appendHeader('x-forwarded-for', …)` on
 * every request it forwards to its dev worker; ours had no such method, so
 * the call threw inside httpxy's 'proxyReq' event and the nuxt dev request
 * never left the proxy.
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
const out = {};
const watchdog = setTimeout(() => { console.log('PARTIAL ' + JSON.stringify(out)); process.exit(3); }, 8000);
(async () => {
  const server = http.createServer((req, res) => {
    const chained = res.appendHeader('x-res', 'a') === res;
    res.appendHeader('X-Res', ['b', 'c']);
    res.end(JSON.stringify({ fwd: req.headers['x-forwarded-for'], other: req.headers['x-other'], chained }));
  });
  const port = await new Promise((r, j) => { server.once('error', j); server.listen(0, () => r(server.address().port)); });
  out.result = await new Promise((resolve) => {
    const req = http.request({ host: 'localhost', port, path: '/', headers: { 'X-Forwarded-For': '10.0.0.1' } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, xres: res.headers['x-res'], body: JSON.parse(data) }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    out.reqChained = req.appendHeader('x-forwarded-for', '127.0.0.1') === req;
    req.appendHeader('x-other', 'one');
    req.end();
  });
  await new Promise((r) => server.close(r));
  clearTimeout(watchdog);
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('appendHeader on outgoing messages', () => {
  it('adds to a header on the client request and the server response', async () => {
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
        reqChained: true,
        result: {
          status: 200,
          xres: 'a, b, c',
          body: { fwd: '10.0.0.1, 127.0.0.1', other: 'one', chained: true },
        },
      });
    } finally {
      c.teardown();
    }
  }, 30_000);
});
