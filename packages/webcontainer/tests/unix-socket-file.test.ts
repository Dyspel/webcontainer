/**
 * A server listening on a unix socket path creates that path in the
 * filesystem, as Node does, and removes it again on close().
 *
 * Code routinely touches the socket file after listen(): nuxt's dev server
 * chmods its vite-node socket, which threw "ENOENT ... chmod" here because
 * listen(path) registered the socket without creating anything on disk, and
 * nuxt's page rendering never started.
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
const fs = require('fs');
const net = require('net');
const http = require('http');
const out = {};
const watchdog = setTimeout(() => { console.log('PARTIAL ' + JSON.stringify(out)); process.exit(3); }, 8000);
const check = async (label, server, path) => {
  await new Promise((r, j) => { server.once('error', j); server.listen(path, r); });
  const r = { exists: fs.existsSync(path) };
  try { fs.chmodSync(path, 0o600); r.chmod = 'ok'; } catch (e) { r.chmod = e.code; }
  await new Promise((res) => server.close(res));
  r.afterClose = fs.existsSync(path);
  out[label] = r;
};
(async () => {
  fs.mkdirSync('/tmp/sockdir', { recursive: true });
  await check('net', net.createServer(), '/tmp/sockdir/net.sock');
  await check('http', http.createServer((q, s) => s.end('x')), '/tmp/sockdir/http.sock');
  clearTimeout(watchdog);
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('unix socket servers create their socket file', () => {
  it('listen(path) creates the path, chmod works, close() removes it', async () => {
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
      const want = { exists: true, chmod: 'ok', afterClose: false };
      expect(JSON.parse(line!.slice(7))).toEqual({ net: want, http: want });
    } finally {
      c.teardown();
    }
  }, 30_000);
});
