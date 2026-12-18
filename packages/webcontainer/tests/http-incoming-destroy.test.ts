/**
 * `IncomingMessage#destroy()`, on a client response and a server request.
 *
 * httpxy (nitro's dev proxy, so every nuxt dev request) destroys the
 * worker's response once it has relayed it: ours had no destroy(), so each
 * proxied request ended in an uncaught "proxyRes.destroy is not a function".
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
    if (req.url === '/destroy-req') {
      const r = req.destroy();
      req.on('close', () => { out.serverReq = { same: r === req, destroyed: req.destroyed }; res.end('ok'); });
      return;
    }
    res.end('hello');
  });
  const port = await new Promise((r, j) => { server.once('error', j); server.listen(0, () => r(server.address().port)); });
  // httpxy's order: read the response to its end, then destroy it.
  out.clientRes = await new Promise((resolve) => {
    http.get({ host: 'localhost', port, path: '/' }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        const r = res.destroy();
        res.on('close', () => resolve({ data, same: r === res, destroyed: res.destroyed, again: res.destroy() === res }));
      });
    });
  });
  // destroy(err) emits the error, then close.
  out.withError = await new Promise((resolve) => {
    http.get({ host: 'localhost', port, path: '/' }, (res) => {
      const seen = [];
      res.on('error', (e) => seen.push('error:' + e.message));
      res.on('close', () => { seen.push('close'); resolve(seen); });
      res.destroy(new Error('boom'));
    });
  });
  await new Promise((r) => http.get({ host: 'localhost', port, path: '/destroy-req' }, (res) => { res.resume(); res.on('end', r); }));
  await new Promise((r) => server.close(r));
  clearTimeout(watchdog);
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('IncomingMessage#destroy', () => {
  it('destroys a client response and a server request as Node does', async () => {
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
        clientRes: { data: 'hello', same: true, destroyed: true, again: true },
        withError: ['error:boom', 'close'],
        serverReq: { same: true, destroyed: true },
      });
    } finally {
      c.teardown();
    }
  }, 30_000);
});
