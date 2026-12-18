/**
 * `http.request()` emits 'socket' on the next tick, as Node does.
 *
 * httpxy, which nitro uses to proxy every nuxt dev request to its dev
 * worker, pipes the incoming request into the outgoing one only from the
 * outgoing request's 'socket' handler. Our ClientRequest never emitted
 * 'socket', so the body was never piped, end() was never called, and the
 * proxied request was never sent: nuxt dev's `GET /` had no answer.
 *
 * The proxy below is httpxy's own shape (its web-outgoing path with
 * redirects off), reduced to plain http.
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
const listen = (server) => new Promise((r, j) => { server.once('error', j); server.listen(0, () => r(server.address().port)); });
const call = (port, method, path, body) => new Promise((resolve) => {
  const req = http.request({ host: 'localhost', port, method, path }, (res) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { data += c; });
    res.on('end', () => resolve({ status: res.statusCode, data }));
  });
  req.on('error', (e) => resolve({ error: e.code || e.message }));
  if (body) req.write(body);
  req.end();
});
(async () => {
  const backend = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => res.end(req.method + ' ' + req.url + (body ? ' body=' + body : '')));
  });
  const backendPort = await listen(backend);

  // The 'socket' event: emitted once, after request() returns (so a
  // listener added on the next line still sees it), with a usable socket.
  const probe = http.request({ host: 'localhost', port: backendPort, path: '/probe' });
  let sawSocket = 0, socketInfo = null;
  probe.on('socket', (s) => { sawSocket++; socketInfo = { same: s === probe.socket, pending: s.pending, hasOn: typeof s.on === 'function', setNoDelay: typeof s.setNoDelay === 'function' }; });
  await new Promise((r) => probe.on('response', (res) => { res.resume(); res.on('end', r); }).end());
  out.socket = { count: sawSocket, info: socketInfo };

  // httpxy's shape: pipe the incoming request in from the 'socket' handler.
  const proxy = http.createServer((req, res) => {
    const proxyReq = http.request({ host: 'localhost', port: backendPort, method: req.method, path: req.url, headers: req.headers });
    proxyReq.on('socket', (socket) => {
      if (socket.pending) socket.on('connect', () => req.pipe(proxyReq));
      else req.pipe(proxyReq);
    });
    proxyReq.on('response', (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    proxyReq.on('error', (e) => { res.statusCode = 502; res.end(String(e)); });
  });
  const proxyPort = await listen(proxy);
  out.get = await call(proxyPort, 'GET', '/page?x=1');
  out.post = await call(proxyPort, 'POST', '/api', 'hi');

  await new Promise((r) => proxy.close(r));
  await new Promise((r) => backend.close(r));
  clearTimeout(watchdog);
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('http client socket event', () => {
  it("emits 'socket', so an httpxy-style proxy sends the request", async () => {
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
        socket: { count: 1, info: { same: true, pending: false, hasOn: true, setNoDelay: true } },
        get: { status: 200, data: 'GET /page?x=1' },
        post: { status: 200, data: 'POST /api body=hi' },
      });
    } finally {
      c.teardown();
    }
  }, 30_000);
});
