/**
 * A guest HTTP server that proxies to another guest server the way
 * httpxy / http-proxy do: `req.pipe(http.request(…))`, then pipes the
 * upstream response back. nitro's dev server proxies every nuxt request to
 * its dev worker this way.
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
const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => { res.setHeader('x-up', '1'); res.end(req.method + ' ' + req.url + ' ' + JSON.stringify(body)); });
});
const proxy = http.createServer((req, res) => {
  const up = http.request({ host: 'localhost', port: upstream.address().port, method: req.method, path: req.url, headers: req.headers }, (ures) => {
    res.writeHead(ures.statusCode, ures.headers);
    ures.pipe(res);
  });
  up.on('error', (e) => { res.statusCode = 502; res.end('proxy error ' + e.message); });
  req.pipe(up);
});
const call = (method, body) => new Promise((resolve, reject) => {
  const r = http.request({ host: 'localhost', port: proxy.address().port, method, path: '/p?q=1' }, (res) => {
    let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve([res.statusCode, res.headers['x-up'], b]));
  });
  r.on('error', reject);
  const t = setTimeout(() => reject(new Error('timeout ' + method)), 5000);
  r.on('close', () => clearTimeout(t));
  if (body) r.write(body);
  r.end();
});
upstream.listen(0, () => proxy.listen(0, async () => {
  const out = {};
  try {
    out.get = await call('GET');
    out.post = await call('POST', 'hello');
  } catch (e) { out.error = e.message; }
  upstream.close(); proxy.close();
  console.log('RESULT ' + JSON.stringify(out));
}));
`;

describe('HTTP proxying between guest servers', () => {
  it('req.pipe(http.request(...)) forwards GET and POST and returns the response', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.mount({ 'main.js': { file: { contents: MAIN } } });
      const p = await c.spawn('node', ['main.js']);
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      const code = await p.exit;
      expect(code, out).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      expect(line, out).toBeTruthy();
      const r = JSON.parse(line!.slice(7));
      expect(r.error).toBeUndefined();
      expect(r.get).toEqual([200, '1', 'GET /p?q=1 ""']);
      expect(r.post).toEqual([200, '1', 'POST /p?q=1 "hello"']);
    } finally {
      c.teardown();
    }
  }, 30_000);
});
