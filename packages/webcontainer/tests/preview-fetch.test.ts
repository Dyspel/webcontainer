/**
 * fetchPreview(): a route of a guest server, requested from the host
 * through the container's network bridge, answered as JSON.
 *
 * Three layers: the pure helpers (path normalisation, body encoding, the
 * wire form of the options), a same-realm container serving real guest
 * routes, and the isolation proxy against a real guest runtime over a
 * MessageChannel, plus the fallback for a guest bundle that predates the
 * preview.fetch method.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';
import { startRuntimeHost } from '../src/isolation/runtime-host.js';
import { IsolatedWebContainer } from '../src/isolation/isolated-container.js';
import { Rpc, negotiate } from '../src/isolation/rpc.js';
import type { PortLike } from '../src/isolation/rpc.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import {
  normalizePreviewPath, isTextContentType, encodePreviewBody, fetchPreviewViaBridge,
  previewInitToWire, previewInitFromWire, previewErrorFromJSON, PreviewObserveError,
  bytesToBase64, base64ToBytes, type PreviewBridgeLike,
} from '../src/preview-fetch.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('fetchPreview helpers', () => {
  it('normalises paths and preview URLs to the path inside the container', () => {
    expect(normalizePreviewPath(3000)).toBe('/');
    expect(normalizePreviewPath(3000, '')).toBe('/');
    expect(normalizePreviewPath(3000, 'about?x=1')).toBe('/about?x=1');
    expect(normalizePreviewPath(3000, '/a/b#frag')).toBe('/a/b');
    expect(normalizePreviewPath(3000, '?q=1')).toBe('/?q=1');
    expect(normalizePreviewPath(3000, 'https://host.test/_container/3000/x/y?z=1')).toBe('/x/y?z=1');
    expect(normalizePreviewPath(3000, 'https://host.test/_container/3000')).toBe('/');
    expect(normalizePreviewPath(3000, '/_container/3000?a=b')).toBe('/?a=b');
    expect(normalizePreviewPath(3000, 'http://localhost:3000/api')).toBe('/api');
    // Another port's prefix is a real path of this server, not stripped.
    expect(normalizePreviewPath(3000, '/_container/4000/x')).toBe('/_container/4000/x');
  });

  it('tells text bodies from binary ones by content type', () => {
    for (const t of ['text/html; charset=utf-8', 'application/json', 'application/ld+json', 'text/javascript',
      'application/javascript', 'image/svg+xml', 'application/xml', 'application/octet-stream; charset=utf-8']) {
      expect(isTextContentType(t), t).toBe(true);
    }
    for (const t of [undefined, '', 'image/png', 'application/octet-stream', 'font/woff2', 'application/wasm']) {
      expect(isTextContentType(t), String(t)).toBe(false);
    }
  });

  it('encodes text as text, binary as base64, and sniffs UTF-8 without a content type', async () => {
    const text = await encodePreviewBody({ 'content-type': 'text/plain' }, new TextEncoder().encode('héllo'));
    expect(text).toEqual({ bodyEncoding: 'text', body: 'héllo', bodyBytes: 6, truncated: false });
    const bin = await encodePreviewBody({ 'content-type': 'image/png' }, new Uint8Array([0x89, 0x50, 0, 255]));
    expect(bin.bodyEncoding).toBe('base64');
    expect([...base64ToBytes(bin.body)]).toEqual([0x89, 0x50, 0, 255]);
    expect((await encodePreviewBody({}, new TextEncoder().encode('plain'))).bodyEncoding).toBe('text');
    expect((await encodePreviewBody({}, new Uint8Array([0xff, 0xfe, 0x00]))).bodyEncoding).toBe('base64');
  });

  it('cuts long bodies and says so', async () => {
    const r = await encodePreviewBody({ 'content-type': 'text/plain' }, new TextEncoder().encode('abcdefghij'), 4);
    expect(r).toMatchObject({ body: 'abcd', bodyBytes: 10, truncated: true });
    expect(r.notes?.[0]).toMatch(/cut to 4 of 10/);
  });

  it('decodes a gzip-encoded body', async () => {
    const gz = new Uint8Array(await new Response(
      new Blob([new TextEncoder().encode('zipped text')]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer());
    const r = await encodePreviewBody({ 'content-type': 'text/plain', 'content-encoding': 'gzip' }, gz);
    expect(r).toMatchObject({ bodyEncoding: 'text', body: 'zipped text', bodyBytes: 11 });
    expect(r.notes).toEqual(['body decoded from content-encoding: gzip']);
  });

  it('base64 round-trips large inputs', () => {
    const big = new Uint8Array(100_000).map((_, i) => i * 7);
    expect(base64ToBytes(bytesToBase64(big))).toEqual(big);
  });

  it('the options survive their wire form', () => {
    const w = previewInitToWire({ method: 'post', headers: { A: '1' }, body: new Uint8Array([1, 2, 3]), timeoutMs: 5, maxBodyBytes: 9 });
    expect(JSON.parse(JSON.stringify(w))).toEqual(w);
    const back = previewInitFromWire(w);
    expect(back).toMatchObject({ method: 'post', headers: { A: '1' }, timeoutMs: 5, maxBodyBytes: 9 });
    expect([...(back.body as Uint8Array)]).toEqual([1, 2, 3]);
    expect(previewInitFromWire(previewInitToWire({ body: 'txt' })).body).toBe('txt');
  });

  it('errors keep their code through JSON', () => {
    const e = new PreviewObserveError('ERR_PREVIEW_NO_SERVER', 'nothing on 1', 1);
    const back = previewErrorFromJSON(JSON.parse(JSON.stringify(e)));
    expect(back).toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER', message: 'nothing on 1', port: 1 });
    expect(previewErrorFromJSON({ code: 'EVIL', message: 'x' })).toBeNull();
    expect(previewErrorFromJSON('x')).toBeNull();
  });
});

describe('fetchPreview over a bridge', () => {
  const fake = (handler: PreviewBridgeLike['dispatch'], ports = [80]): PreviewBridgeLike => ({
    has: (p) => ports.includes(p),
    dispatch: handler,
  });

  it('rejects a bad port and a port nothing listens on, with codes', async () => {
    const b = fake(async () => { throw new Error('unreachable'); });
    await expect(fetchPreviewViaBridge(b, 0)).rejects.toMatchObject({ code: 'ERR_PREVIEW_BAD_ARGUMENT' });
    await expect(fetchPreviewViaBridge(b, 81)).rejects.toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER', port: 81 });
  });

  it('times out a server that never answers', async () => {
    const b = fake(() => new Promise(() => {}));
    await expect(fetchPreviewViaBridge(b, 80, '/', { timeoutMs: 50 })).rejects.toMatchObject({ code: 'ERR_PREVIEW_TIMEOUT' });
  });

  it('reports a connection the server destroyed', async () => {
    const b = fake(async (r) => ({ id: r.id, status: 0, headers: {}, body: new Uint8Array(0), aborted: true as const }));
    await expect(fetchPreviewViaBridge(b, 80)).rejects.toMatchObject({ code: 'ERR_PREVIEW_ABORTED' });
  });

  it('sends method, headers and body; lower-cases headers; splits set-cookie', async () => {
    let seen: Parameters<PreviewBridgeLike['dispatch']>[0] | null = null;
    const b = fake(async (r) => {
      seen = r;
      return { id: r.id, status: 201, statusText: 'Created', headers: { 'Content-Type': 'text/plain', 'set-cookie': 'a=1, b=2' }, setCookie: ['a=1', 'b=2'], body: new TextEncoder().encode('ok') };
    });
    const r = await fetchPreviewViaBridge(b, 80, 'x?y=1', { method: 'post', headers: { 'X-Test': 'v' }, body: 'payload' });
    expect(seen).toMatchObject({ method: 'POST', url: '/x?y=1', port: 80, headers: { 'x-test': 'v', 'content-length': '7' } });
    expect(new TextDecoder().decode(seen!.body)).toBe('payload');
    expect(r).toMatchObject({
      port: 80, path: '/x?y=1', method: 'POST', status: 201, statusText: 'Created',
      headers: { 'content-type': 'text/plain' }, setCookie: ['a=1', 'b=2'], bodyEncoding: 'text', body: 'ok', truncated: false,
    });
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(typeof r.durationMs).toBe('number');
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  });

  it('HEAD answers carry no body', async () => {
    const b = fake(async (r) => ({ id: r.id, status: 200, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode('ignored') }));
    expect(await fetchPreviewViaBridge(b, 80, '/', { method: 'HEAD' })).toMatchObject({ body: '', bodyBytes: 0 });
  });
});

/** A guest server with one route per kind of answer. */
const SERVER = (port: number) => [
  "const http = require('http');",
  'http.createServer((req, res) => {',
  "  if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><html><head><title>t</title></head><body><h1>héllo</h1></body></html>'); return; }",
  "  if (req.url.startsWith('/data.json')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ url: req.url, host: req.headers.host })); return; }",
  "  if (req.url === '/bytes') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.from([0, 1, 2, 250, 255])); return; }",
  "  if (req.url === '/echo') { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ method: req.method, body: b, x: req.headers['x-test'] })); }); return; }",
  "  if (req.url === '/cookie') { res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT']); res.end('c'); return; }",
  "  if (req.url === '/missing') { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope'); return; }",
  "  if (req.url === '/hang') return;",
  "  res.writeHead(500); res.end('unexpected ' + req.url);",
  `}).listen(${port}, () => process.stdout.write('LISTENING\\n'));`,
].join('\n');

async function startServer(c: { spawn: WebContainer['spawn'] }, port: number) {
  const proc = await c.spawn('node', ['-e', SERVER(port)]);
  const reader = proc.output.getReader();
  let out = '';
  const deadline = Date.now() + 20_000;
  while (!out.includes('LISTENING') && Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  reader.releaseLock();
  proc.output.pipeTo(new WritableStream()).catch(() => {});
  if (!out.includes('LISTENING')) throw new Error('guest server did not start: ' + out);
  return proc;
}

/** The same checks for both modes. */
async function checkRoutes(c: Pick<WebContainer, 'fetchPreview'>, port: number) {
  const html = await c.fetchPreview(port, '/');
  expect(html).toMatchObject({ status: 200, bodyEncoding: 'text', headers: { 'content-type': 'text/html; charset=utf-8' } });
  expect(html.body).toBe('<!doctype html><html><head><title>t</title></head><body><h1>héllo</h1></body></html>');

  const json = await c.fetchPreview(port, `/_container/${port}/data.json?x=1`);
  expect(JSON.parse(json.body)).toEqual({ url: '/data.json?x=1', host: `localhost:${port}` });

  const bytes = await c.fetchPreview(port, '/bytes');
  expect(bytes.bodyEncoding).toBe('base64');
  expect([...base64ToBytes(bytes.body)]).toEqual([0, 1, 2, 250, 255]);

  const echo = await c.fetchPreview(port, '/echo', { method: 'POST', headers: { 'x-test': 'yes' }, body: '{"a":1}' });
  expect(JSON.parse(echo.body)).toEqual({ method: 'POST', body: '{"a":1}', x: 'yes' });

  const cookie = await c.fetchPreview(port, '/cookie');
  expect(cookie.setCookie).toEqual(['a=1; Path=/', 'b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT']);

  expect(await c.fetchPreview(port, '/missing')).toMatchObject({ status: 404, body: 'nope' });
  await expect(c.fetchPreview(port, '/hang', { timeoutMs: 300 })).rejects.toMatchObject({ code: 'ERR_PREVIEW_TIMEOUT' });
  await expect(c.fetchPreview(port + 1, '/')).rejects.toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER' });
  await expect(c.fetchPreview(-1, '/')).rejects.toMatchObject({ code: 'ERR_PREVIEW_BAD_ARGUMENT' });
}

describe('fetchPreview on a same-realm container', () => {
  let c: WebContainer;
  beforeAll(async () => {
    await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
    c = (await WebContainer.boot()) as WebContainer;
  }, 30_000);
  afterAll(() => c?.teardown());

  it('answers every kind of route as JSON', async () => {
    const proc = await startServer(c, 6421);
    try {
      await checkRoutes(c, 6421);
    } finally {
      proc.kill();
    }
  }, 60_000);

  it('rejects after teardown', async () => {
    const other = (await WebContainer.boot()) as WebContainer;
    other.teardown();
    await expect(other.fetchPreview(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_TORN_DOWN' });
  }, 30_000);
});

describe('fetchPreview through the isolation proxy', () => {
  let iso: IsolatedWebContainer;
  let channel: MessageChannel;
  beforeAll(async () => {
    const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
    const km = (await import(join(__dirname, '../wasm/webcontainer_kernel.js'))) as {
      default: (m: WebAssembly.Module) => Promise<void>;
      Kernel: new (w: string) => KernelWasm;
    };
    await km.default(compiled);
    channel = new MessageChannel();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const guest = new (WebContainer as any)(new km.Kernel('preview-fetch-iso'));
    (globalThis as Record<string, unknown>).__webcontainerPort = channel.port1;
    const guestUp = startRuntimeHost(guest);
    await negotiate(channel.port2 as unknown as PortLike, { initiate: true });
    await guestUp;
    const rpc = new Rpc(channel.port2 as unknown as PortLike);
    iso = new IsolatedWebContainer({ rpc, dispose: () => rpc.close() });
  }, 30_000);
  afterAll(() => {
    delete (globalThis as Record<string, unknown>).__webcontainerPort;
    try { channel.port1.close(); } catch { /* closed */ }
    try { channel.port2.close(); } catch { /* closed */ }
  });

  it('answers the same as same-realm, binary bodies included', async () => {
    const proc = await startServer(iso, 6431);
    try {
      await checkRoutes(iso, 6431);
    } finally {
      proc.kill();
    }
  }, 60_000);
});

describe('fetchPreview against a guest bundle without preview.fetch', () => {
  /** An Rpc stand-in that answers like a guest built before the method existed. */
  function oldGuest() {
    const listeners = new Map<string, (p: unknown) => void>();
    const sent: Array<{ method: string; payload: unknown }> = [];
    const rpc = {
      handle() { /* host-side handlers are not exercised */ },
      on(topic: string, fn: (p: unknown) => void) { listeners.set(topic, fn); return () => {}; },
      emit() { /* unused */ },
      close() { /* unused */ },
      async send(method: string, payload: unknown) {
        sent.push({ method, payload });
        if (method === 'preview.fetch') throw new Error('Unknown RPC method: preview.fetch');
        if (method === 'http.dispatch') {
          const p = payload as { path: string; method: string; body: string | null };
          return { status: 200, headers: { 'Content-Type': 'application/json', 'set-cookie': 's=1' }, body: JSON.stringify({ path: p.path, method: p.method, body: p.body }) };
        }
        return undefined;
      },
    };
    return { rpc, listeners, sent };
  }

  it('falls back to http.dispatch for text and says the body crossed as text', async () => {
    const g = oldGuest();
    const iso = new IsolatedWebContainer({ rpc: g.rpc as unknown as Rpc, dispose: () => {} });
    await expect(iso.fetchPreview(7000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER' });
    g.listeners.get('port')?.({ port: 7000, state: 'open', url: 'x' });
    const r = await iso.fetchPreview(7000, '/a?b=1', { method: 'PUT', body: 'B' });
    expect(JSON.parse(r.body)).toEqual({ path: '/a?b=1', method: 'PUT', body: 'B' });
    expect(r).toMatchObject({ status: 200, bodyEncoding: 'text', headers: { 'content-type': 'application/json' }, setCookie: ['s=1'] });
    expect(r.notes?.some((n) => n.includes('predates preview.fetch'))).toBe(true);
    expect(g.sent.map((s) => s.method)).toEqual(['preview.fetch', 'preview.fetch', 'http.dispatch']);
  });
});
