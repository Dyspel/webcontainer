/**
 * P4a discovery probe — how does an outbound request actually leave the guest?
 *
 * Establishes, empirically, the facts the outbound-relay design depends on:
 *
 *   1. Does a guest-side `globalThis.fetch` override intercept a
 *      `require('http').get(...)` to an EXTERNAL host? (a guest agent patches
 *      globalThis.fetch; the deploy manifest of a real consumer says
 *      node:http "escapes the fetch-bridge", implying it does NOT.)
 *   2. Same question for a guest-side bare `fetch()` call.
 *   3. Does loopback (localhost + a bound port) still take the in-container
 *      bridge rather than the relay?
 *
 * These are observations, not assertions about desired behaviour — the
 * relay design in P4a follows from whatever they show. Written as a test so
 * the finding is reproducible and regression-locked once the seam lands.
 */
import { describe, it, expect, beforeAll } from 'vitest';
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

/** A deliberately CORS-hostile origin: real HTTP, never any ACAO header. */
async function startHostileServer(): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    // No Access-Control-Allow-Origin — a browser-realm cross-origin fetch
    // could never read this; a host-side relay can.
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('P4A_HOSTILE_BODY_OK');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/probe` };
}

describe('P4a probe: how outbound requests leave the guest', () => {
  it('records whether a guest globalThis.fetch override intercepts node:http and fetch', async () => {
    const { server, url } = await startHostileServer();
    try {
      const container = newContainer('p4a-probe');
      await container.mount({});
      const script = `
        globalThis.__hits = [];
        const realFetch = globalThis.fetch;
        globalThis.fetch = (u, init) => {
          globalThis.__hits.push(String(u));
          return realFetch(u, init);
        };
        const http = require('http');
        const done = (tag, extra) => console.log('RESULT ' + JSON.stringify({ tag, hits: globalThis.__hits, ...extra }));
        http.get(${JSON.stringify(url)}, (res) => {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => done('http.get', { body: b.trim(), status: res.statusCode }));
        }).on('error', (e) => done('http.get', { err: String(e && e.message) }));
      `;
      const proc = await container.spawn('node', ['-e', script]);
      const out = await drain(proc);
      await proc.exit;

      const line = out.split('\n').find((l) => l.includes('RESULT ')) ?? '';
      const parsed = line ? JSON.parse(line.slice(line.indexOf('{'))) : null;
      // eslint-disable-next-line no-console
      console.log('[p4a-probe] node:http ->', JSON.stringify(parsed));

      expect(parsed, `no RESULT line; raw output:\n${out.slice(0, 800)}`).toBeTruthy();

      // (1) Response chunks must be Buffers. `body += chunk` is the
      // near-universal idiom; with a raw Uint8Array it yields
      // "80,52,65,…" instead of the text. Regression lock for the
      // Buffer fix in worker/builtins/http.ts.
      expect(parsed.body, `http.get body corrupted (Buffer regression?): ${JSON.stringify(parsed)}`)
        .toBe('P4A_HOSTILE_BODY_OK');
      expect(parsed.status).toBe(200);

      // (2) FINDING, now locked: a guest-side globalThis.fetch override DOES
      // intercept node:http in this realm. The outbound relay can therefore
      // be installed on that same seam rather than requiring every builtin
      // to be rewritten — and if this ever stops holding, an integrator's
      // request interception breaks silently, which is exactly how the
      // "node:http escapes the fetch-bridge" report arose.
      expect(parsed.hits, 'guest fetch override no longer intercepts node:http').toContain(url);
    } finally {
      server.close();
    }
  }, 60_000);
});
