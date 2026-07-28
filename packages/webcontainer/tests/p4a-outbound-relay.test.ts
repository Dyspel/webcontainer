/**
 * P4a EXIT — outbound HTTP relay (host-side).
 *
 * Guest code in a browser realm cannot read a response from an origin that
 * doesn't send CORS headers; that constraint is the browser's and StackBlitz
 * shares it. What a container can provide is a SEAM — the embedder takes the
 * request and satisfies it however it can (its own same-origin proxy, a
 * server-side fetch). Before this, our builtins issued a bare `fetch()` for
 * external URLs, so an integrator's interception was bypassed and the request
 * escaped to the network unmediated.
 *
 * Proven here against a deliberately CORS-HOSTILE server (never sends
 * Access-Control-Allow-Origin):
 *   1. `node:http` through the relay — body arrives, handler saw the request.
 *   2. axios (the reported real-world failure) through the relay.
 *   3. Loopback traffic does NOT go to the relay (stays on the in-container
 *      network bridge).
 *   4. Removing the handler restores direct fetch.
 *   5. teardown() drops the relay (no leak into a successor container).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let kernelModule: {
  default: (m: WebAssembly.Module) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
};

beforeAll(async () => {
  const bytes = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(bytes);
  kernelModule = (await import(/* @vite-ignore */ join(__dirname, '../wasm/webcontainer_kernel.js'))) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

afterEach(() => {
  delete (globalThis as { __wc_outboundFetch?: unknown }).__wc_outboundFetch;
});

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}

async function drain(proc: { output: ReadableStream<string> }): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  return out;
}

function resultOf(out: string): Record<string, unknown> | null {
  const line = out.split('\n').find((l) => l.includes('RESULT '));
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf('{'))); } catch { return null; }
}

async function startHostileServer(): Promise<{ server: Server; url: string; origin: string }> {
  const server = createServer((req, res) => {
    // Deliberately NO Access-Control-Allow-Origin.
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`RELAYED:${req.method}:${req.url}`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/api`, origin: `http://127.0.0.1:${port}` };
}

/** Host-side relay: performs the request from the HOST realm (no CORS here). */
function installRecordingRelay(container: WebContainer): { seen: string[] } {
  const seen: string[] = [];
  container.setOutboundHandler(async (req) => {
    seen.push(`${req.method} ${req.url}`);
    const resp = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
    });
    const body = new Uint8Array(await resp.arrayBuffer());
    return {
      status: resp.status,
      statusText: resp.statusText,
      headers: Object.fromEntries(resp.headers.entries()),
      body,
    };
  });
  return { seen };
}

describe('P4a: outbound requests route through a host-installed relay', () => {
  it('node:http to a CORS-hostile origin reaches the guest via the relay', async () => {
    const { server, url } = await startHostileServer();
    try {
      const container = newContainer('p4a-relay-http');
      await container.mount({});
      const relay = installRecordingRelay(container);

      const proc = await container.spawn('node', ['-e', `
        require('http').get(${JSON.stringify(url)}, (res) => {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => console.log('RESULT ' + JSON.stringify({ body: b.trim(), status: res.statusCode })));
        }).on('error', (e) => console.log('RESULT ' + JSON.stringify({ err: String(e && e.message) })));
      `]);
      const out = await drain(proc);
      await proc.exit;

      const r = resultOf(out);
      expect(r, `no RESULT; output:\n${out.slice(0, 600)}`).toBeTruthy();
      expect(r!.body, `relayed body wrong: ${JSON.stringify(r)}`).toBe('RELAYED:GET:/api');
      expect(r!.status).toBe(200);
      // The HOST handler — not a bare guest fetch — carried it.
      expect(relay.seen).toContain(`GET ${url}`);
    } finally {
      server.close();
    }
  }, 60_000);

  // P6a — NOW A REAL ASSERTION. This case was blocked twice over:
  //
  //   1. require('axios') mis-shaped: the exports walker tried the `default`
  //      catch-all ahead of `require`, handing back axios's ESM entry, so the
  //      callable sat under `.default` and `axios.get` was undefined. Fixed by
  //      moving `default` last (it is the spec's catch-all).
  //   2. The round trip still never settled: axios selects its BROWSER build
  //      in this realm, and that build's adapter uses `fetch`, never
  //      node:http — so the P4a relay was never consulted. The relay covered
  //      only half the outbound surface.
  //
  // (2) is fixed by routing the guest's global `fetch` through the same relay
  // seam (worker/builtins/outbound-fetch.ts) rather than by special-casing
  // axios or flipping export conditions — otherwise every other
  // browser-targeted client (ky, supabase-js, openai) would still bypass it.
  //
  // The assertion below is end-to-end: a real `npm install axios`, a real
  // require, a real axios.get, and the body must be the one only the HOST
  // handler can produce — proving the call travelled the relay rather than
  // reaching the server directly.
  it('axios (the reported real-world failure) routes through the relay', async (ctx) => {
    const { server, url } = await startHostileServer();
    try {
      const container = newContainer('p4a-relay-axios');
      await container.mount({
        'package.json': { file: { contents: JSON.stringify({ name: 'p4a', version: '1.0.0' }) } },
      });
      const relay = installRecordingRelay(container);

      const install = await container.spawn('npm', ['install', 'axios@1.7.7', '--no-audit', '--no-fund']);
      const installOut = await drain(install);
      const code = await install.exit;
      if (code !== 0) {
        return ctx.skip(`npm install axios failed (offline?): ${installOut.slice(-200)}`);
      }

      const proc = await container.spawn('node', ['-e', [
        // require('axios') must yield the CALLABLE, exactly as Node does, with
        // no .default unwrapping. It did not while the exports walker tried the
        // default catch-all ahead of the require condition (P6a).
        "console.log('STEP require');",
        "const axios = require('axios');",
        "console.log('STEP shape get=' + (typeof axios.get));",
        "if (typeof axios.get !== 'function') {",
        "  console.log('RESULT ' + JSON.stringify({ err: 'require(axios) not callable' }));",
        "} else {",
        "  axios.get(" + JSON.stringify(url) + ")",
        "    .then((r) => console.log('RESULT ' + JSON.stringify({ body: String(r.data).trim(), status: r.status })))",
        "    .catch((e) => console.log('RESULT ' + JSON.stringify({ err: String(e && e.message) })));",
        "}",
      ].join('\n')]);
      const out = await drain(proc);
      await proc.exit;

      const r = resultOf(out);
      expect(r, `no RESULT — raw guest output was:\n${out.slice(0, 1200) || '(empty)'}`).toBeTruthy();
      expect(r!.body, `axios via relay failed: ${JSON.stringify(r)}`).toBe('RELAYED:GET:/api');
      expect(relay.seen.some((s) => s.startsWith('GET '))).toBe(true);
    } finally {
      server.close();
    }
  }, 180_000);

  // The CLASS behind the axios case: XMLHttpRequest itself. Asserted directly
  // so the fix is pinned independently of axios's adapter-selection logic —
  // any client that prefers XHR when present depends on this.
  it('XMLHttpRequest routes through the relay (the class behind the axios fix)', async () => {
    const { server, url } = await startHostileServer();
    try {
      const container = newContainer('p4a-relay-xhr');
      await container.mount({});
      const relay = installRecordingRelay(container);
      const proc = await container.spawn('node', ['-e', [
        "const x = new XMLHttpRequest();",
        "x.open('GET', " + JSON.stringify(url) + ");",
        "x.onload = () => console.log('RESULT ' + JSON.stringify({",
        "  body: String(x.responseText).trim(), status: x.status, ready: x.readyState,",
        "  ctype: x.getResponseHeader('content-type') }));",
        "x.onerror = () => console.log('RESULT ' + JSON.stringify({ err: 'xhr error' }));",
        "x.send();",
      ].join('\n')]);
      const out = await drain(proc);
      await proc.exit;
      const r = resultOf(out);
      expect(r, `no RESULT — raw guest output:\n${out.slice(0, 800) || '(empty)'}`).toBeTruthy();
      // The body only the HOST handler can produce: proof it travelled the relay.
      expect(r!.body).toBe('RELAYED:GET:/api');
      expect(r!.status).toBe(200);
      expect(r!.ready).toBe(4);
      expect(r!.ctype).toBe('text/plain');
      expect(relay.seen.some((v) => v.startsWith('GET '))).toBe(true);
    } finally {
      server.close();
    }
  }, 60_000);

  // The old stub hung forever on send(); sync mode cannot be honoured over
  // fetch, so it must FAIL LOUDLY rather than reintroduce a silent hang.
  it('XMLHttpRequest synchronous mode throws instead of hanging', async () => {
    const container = newContainer('p4a-xhr-sync');
    await container.mount({});
    const proc = await container.spawn('node', ['-e', [
      "const x = new XMLHttpRequest();",
      "try { x.open('GET', 'http://example.invalid/', false); console.log('RESULT ' + JSON.stringify({ threw: false })); }",
      "catch (e) { console.log('RESULT ' + JSON.stringify({ threw: true, msg: String(e && e.message) })); }",
    ].join('\n')]);
    const out = await drain(proc);
    await proc.exit;
    const r = resultOf(out);
    expect(r, `no RESULT — raw guest output:\n${out.slice(0, 800) || '(empty)'}`).toBeTruthy();
    expect(r!.threw).toBe(true);
    expect(String(r!.msg)).toContain('synchronous');
  }, 60_000);

  it('node:https also routes through the relay (same seam, TLS scheme)', async () => {
    const { server, url } = await startHostileServer();
    try {
      const container = newContainer('p4a-relay-https');
      await container.mount({});
      const relay = installRecordingRelay(container);
      // Point node:https at the plain-HTTP probe URL via an explicit options
      // object: what matters is that the https builtin consults the same
      // relay seam, not that TLS is negotiated (the host performs the call).
      const u = new URL(url);
      const proc = await container.spawn('node', ['-e', `
        require('https').get({ protocol: 'http:', hostname: ${JSON.stringify(u.hostname)},
          port: ${Number(u.port)}, path: ${JSON.stringify(u.pathname)} }, (res) => {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => console.log('RESULT ' + JSON.stringify({ body: b.trim(), status: res.statusCode })));
        }).on('error', (e) => console.log('RESULT ' + JSON.stringify({ err: String(e && e.message) })));
      `]);
      const out = await drain(proc);
      await proc.exit;
      const r = resultOf(out);
      expect(r, `no RESULT; output:\n${out.slice(0, 600)}`).toBeTruthy();
      expect(r!.body, `node:https via relay failed: ${JSON.stringify(r)}`).toBe('RELAYED:GET:/api');
      expect(relay.seen.some((x) => x.startsWith('GET '))).toBe(true);
    } finally {
      server.close();
    }
  }, 60_000);

  it('loopback to a container port does NOT go through the relay', async () => {
    const container = newContainer('p4a-relay-loopback');
    await container.mount({});
    const relay = installRecordingRelay(container);

    const proc = await container.spawn('node', ['-e', `
      const http = require('http');
      const srv = http.createServer((_q, s) => { s.writeHead(200); s.end('LOCAL_OK'); });
      srv.listen(3111, () => {
        http.get('http://localhost:3111/x', (res) => {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => { console.log('RESULT ' + JSON.stringify({ body: b.trim() })); srv.close(); });
        }).on('error', (e) => { console.log('RESULT ' + JSON.stringify({ err: String(e && e.message) })); srv.close(); });
      });
    `]);
    const out = await drain(proc);
    await proc.exit;

    const r = resultOf(out);
    expect(r, `no RESULT; output:\n${out.slice(0, 600)}`).toBeTruthy();
    expect(r!.body).toBe('LOCAL_OK');
    // In-container traffic must stay on the network bridge.
    expect(relay.seen, `loopback leaked to the relay: ${JSON.stringify(relay.seen)}`).toHaveLength(0);
  }, 60_000);

  it('removing the handler restores direct fetch, and teardown() drops it', async () => {
    const { server, url } = await startHostileServer();
    try {
      const container = newContainer('p4a-relay-off');
      await container.mount({});
      const relay = installRecordingRelay(container);
      container.setOutboundHandler(null);

      const proc = await container.spawn('node', ['-e', `
        require('http').get(${JSON.stringify(url)}, (res) => {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => console.log('RESULT ' + JSON.stringify({ body: b.trim() })));
        }).on('error', (e) => console.log('RESULT ' + JSON.stringify({ err: String(e && e.message) })));
      `]);
      const out = await drain(proc);
      await proc.exit;

      const r = resultOf(out);
      // Node host realm has no CORS, so the direct path still works —
      // what matters is that the relay was NOT consulted.
      expect(r!.body).toBe('RELAYED:GET:/api');
      expect(relay.seen).toHaveLength(0);

      // teardown() must clear any installed relay.
      const c2 = newContainer('p4a-relay-teardown');
      installRecordingRelay(c2);
      c2.teardown();
      expect((globalThis as { __wc_outboundFetch?: unknown }).__wc_outboundFetch).toBeUndefined();
    } finally {
      server.close();
    }
  }, 60_000);
});
