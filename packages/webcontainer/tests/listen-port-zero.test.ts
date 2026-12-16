/**
 * `listen(0)` (and `listen()` with no port) binds an ephemeral port, as in
 * Node: each server gets its own non-zero port, `address().port` reports it,
 * and requests reach it. Before, port 0 was registered literally, so the
 * second `listen(0)` failed with EADDRINUSE (nuxt's dev server listens on
 * port 0 for its internal nitro worker and died on it).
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
const net = require('net');
const listen = (srv, ...args) => new Promise((resolve, reject) => {
  srv.once('error', reject);
  srv.listen(...args, () => resolve(srv.address().port));
});
const get = (port) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
    let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve(b));
  }).on('error', reject);
});
(async () => {
  const out = {};
  const servers = [];
  const mk = (name) => { const s = http.createServer((req, res) => res.end(name)); servers.push(s); return s; };
  try {
    out.a = await listen(mk('a'), 0);
    out.b = await listen(mk('b'), 0, '127.0.0.1');
    out.c = await listen(mk('c'), { port: 0 });
    out.d = await listen(mk('d'));
    const t = net.createServer((s) => s.end('t')); servers.push(t);
    out.t = await listen(t, 0);
    out.bodies = [await get(out.a), await get(out.b), await get(out.c), await get(out.d)];
  } catch (e) {
    out.error = e.code + ' ' + e.message;
  }
  for (const s of servers) s.close();
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('listen on port 0', () => {
  it('gives every server its own ephemeral port', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.mount({ 'main.js': { file: { contents: MAIN } } });
      const p = await c.spawn('node', ['main.js']);
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      expect(await p.exit, out).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      expect(line, out).toBeTruthy();
      const r = JSON.parse(line!.slice(7));
      expect(r.error).toBeUndefined();
      const ports = [r.a, r.b, r.c, r.d, r.t];
      for (const port of ports) {
        expect(port).toBeGreaterThan(1023);
        expect(port).toBeLessThanOrEqual(65535);
      }
      expect(new Set(ports).size).toBe(5);
      expect(r.bodies).toEqual(['a', 'b', 'c', 'd']);
    } finally {
      c.teardown();
    }
  });
});
