/**
 * Unix socket / named pipe paths in `net`, served inside the container:
 * `server.listen(path)` and `net.createConnection(path)` (or
 * `new net.Socket().connect({ path })`) talk to each other, `address()`
 * returns the path, a second listen on the same path is EADDRINUSE, and a
 * path with no server is ENOENT. nuxt's dev server talks to its vite-node
 * server over such a socket; connecting used to be refused outright.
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
const net = require('net');
const SOCK = '/tmp/wc-test.sock';
const roundTrip = (sock, msg) => new Promise((resolve, reject) => {
  let got = '';
  sock.on('data', (c) => { got += c; if (got.endsWith('\\n')) { sock.end(); resolve(got.trim()); } });
  sock.on('error', reject);
  sock.write(msg + '\\n');
});
const out = {};
const watchdog = setTimeout(() => { console.log('PARTIAL ' + JSON.stringify(out)); process.exit(3); }, 8000);
(async () => {
  const server = net.createServer((s) => s.on('data', (c) => s.write('echo:' + String(c))));
  await new Promise((r, j) => { server.once('error', j); server.listen(SOCK, r); });
  out.address = server.address();
  out.a = await roundTrip(net.createConnection(SOCK), 'one');
  out.b = await roundTrip(net.connect({ path: SOCK }), 'two');
  out.c = await roundTrip(new net.Socket().connect({ path: SOCK }), 'three');
  out.dup = await new Promise((r) => { const s2 = net.createServer(); s2.once('error', (e) => r(e.code)); s2.listen(SOCK, () => r('listened')); });
  out.missing = await new Promise((r) => { const c = net.createConnection('/tmp/nobody.sock'); c.once('error', (e) => r([e.code, e.syscall])); c.once('connect', () => r('connected')); });
  await new Promise((r) => server.close(r));
  out.afterClose = await new Promise((r) => { const c = net.createConnection(SOCK); c.once('error', (e) => r(e.code)); c.once('connect', () => r('connected')); });
  clearTimeout(watchdog);
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('net over unix socket paths', () => {
  it('connects clients to the server listening on the path', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.mount({ 'main.js': { file: { contents: MAIN } } });
      const p = await c.spawn('node', ['main.js']);
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      const code = await Promise.race([p.exit, new Promise<string>((r) => setTimeout(() => r('no exit after 12s'), 12_000))]);
      expect(code, out).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      expect(line, out).toBeTruthy();
      expect(JSON.parse(line!.slice(7))).toEqual({
        address: '/tmp/wc-test.sock',
        a: 'echo:one',
        b: 'echo:two',
        c: 'echo:three',
        dup: 'EADDRINUSE',
        missing: ['ENOENT', 'connect'],
        afterClose: 'ENOENT',
      });
    } finally {
      c.teardown();
    }
  }, 30_000);
});
