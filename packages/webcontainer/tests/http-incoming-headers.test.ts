/**
 * A server sees request header names in lowercase, as in Node, whatever
 * spelling the client sent; `rawHeaders` keeps the spelling.
 *
 * Requests from the browser arrive lowercased already (fetch's Headers
 * does that), but one from another in-container client kept its own case:
 * a proxy that forwarded `X-Forwarded-For` left the server unable to read
 * `req.headers['x-forwarded-for']`.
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
const watchdog = setTimeout(() => { console.log('PARTIAL'); process.exit(3); }, 8000);
(async () => {
  const server = http.createServer((req, res) => {
    res.end(JSON.stringify({
      fwd: req.headers['x-forwarded-for'],
      type: req.headers['content-type'],
      mixedKeys: Object.keys(req.headers).filter((k) => k !== k.toLowerCase()),
      raw: req.rawHeaders.filter((h, i) => i % 2 === 0 && /forwarded|content-type/i.test(h)),
    }));
  });
  const port = await new Promise((r, j) => { server.once('error', j); server.listen(0, () => r(server.address().port)); });
  const got = await new Promise((resolve) => {
    const req = http.request({ host: 'localhost', port, path: '/', headers: { 'X-Forwarded-For': '10.0.0.1', 'Content-Type': 'text/plain' } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(JSON.parse(data)));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  });
  await new Promise((r) => server.close(r));
  clearTimeout(watchdog);
  console.log('RESULT ' + JSON.stringify(got));
})();
`;

describe('incoming request header names', () => {
  it('are lowercase in req.headers and as sent in req.rawHeaders', async () => {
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
        fwd: '10.0.0.1',
        type: 'text/plain',
        mixedKeys: [],
        raw: ['X-Forwarded-For', 'Content-Type'],
      });
    } finally {
      c.teardown();
    }
  }, 30_000);
});
