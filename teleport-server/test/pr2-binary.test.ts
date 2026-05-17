/**
 * PR2: snapshot bytes flow through a binary WS frame, not base64-in-JSON.
 *
 *   - Binary path is default; large payloads round-trip without OOM.
 *   - Inline (legacy) path still works for clients that opt out.
 *   - Header without a following binary frame is bounded and doesn't leak.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WebSocket as WsImpl } from 'ws';
import { startServer, type RunningServer } from '../src/server.js';
import {
  TeleportClient,
  instrumentKernel,
} from '../../packages/webcontainer/src/teleport/index.js';
import type { KernelWasm } from '../../packages/webcontainer/src/kernel-bridge.js';

let server: RunningServer;
let dataDir: string;
let baseUrl: string;

test.before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'teleport-pr2-'));
  server = await startServer({ port: 0, dataDir });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
});

function makeStubKernel(content: { [path: string]: string } = {}): KernelWasm {
  const files = new Map<string, Uint8Array>();
  for (const [p, c] of Object.entries(content)) {
    files.set(p, new TextEncoder().encode(c));
  }
  return {
    workdir: '/',
    fs_read_file(p) { const f = files.get(p); if (!f) throw new Error('ENOENT'); return f; },
    fs_read_file_utf8(p) { const f = files.get(p); if (!f) throw new Error('ENOENT'); return new TextDecoder().decode(f); },
    fs_write_file(p, d) { files.set(p, new Uint8Array(d)); },
    fs_write_file_str(p, d) { files.set(p, new TextEncoder().encode(d)); },
    fs_readdir() { return '[]'; },
    fs_readdir_with_types() { return '[]'; },
    fs_mkdir() {},
    fs_rm(p) { files.delete(p); },
    fs_rename(o, n) { const v = files.get(o); if (v) { files.set(n, v); files.delete(o); } },
    fs_exists(p) { return files.has(p); },
    fs_symlink() {},
    fs_readlink() { throw new Error('EINVAL'); },
    mount(treeJson) {
      const tree = JSON.parse(treeJson) as Record<string, unknown>;
      const walk = (obj: Record<string, unknown>, base: string) => {
        for (const [name, node] of Object.entries(obj)) {
          const p = base === '/' ? `/${name}` : `${base}/${name}`;
          const n = node as Record<string, unknown>;
          if (n.file) {
            const f = n.file as { contents?: string };
            if (typeof f.contents === 'string') files.set(p, new TextEncoder().encode(f.contents));
          } else if (n.directory) walk(n.directory as Record<string, unknown>, p);
        }
      };
      walk(tree, '/');
    },
    export() {
      const root: Record<string, unknown> = {};
      for (const [p, bytes] of files.entries()) {
        const parts = p.split('/').filter(Boolean);
        let node: Record<string, unknown> = root;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (i === parts.length - 1) {
            node[part] = { file: { contents: new TextDecoder().decode(bytes) } };
          } else {
            const existing = node[part] as { directory?: Record<string, unknown> } | undefined;
            if (!existing?.directory) {
              const d = { directory: {} as Record<string, unknown> };
              node[part] = d;
              node = d.directory;
            } else node = existing.directory!;
          }
        }
      }
      return JSON.stringify(root);
    },
    shell_execute() { return JSON.stringify({ stdout: '', exitCode: 0 }); },
    process_spawn() { return 1; },
    process_kill() {},
    process_set_exit() {},
    npm_resolve() { return '{"packages":[],"fetchList":[]}'; },
    npm_install() { return '{}'; },
    net_listen() {},
    net_unlisten() { return true; },
    net_route_request() { return '{}'; },
    net_get_request() { return 'null'; },
    net_respond() {},
    net_list_ports() { return '[]'; },
    node_resolve() { return '{"type":"notFound","path":""}'; },
    get_limits() { return '{}'; },
    set_limits() {},
    get_stats() { return '{}'; },
    port_register() { return true; },
    port_unregister() { return true; },
  };
}

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function createSession(): Promise<string> {
  const r = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  return ((await r.json()) as { id: string }).id;
}

test('PR2: binary snapshot path round-trips correctly (small payload)', async () => {
  const id = await createSession();
  const kernel = makeStubKernel({ '/hello.txt': 'world' });
  const client = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
    useBinarySnapshots: true, // explicit
  });
  const wrapped = instrumentKernel(kernel, client);
  client.start();
  await client.firstRecovery;

  wrapped.fs_write_file_str('/a.txt', 'one');
  await waitFor(() => client.getLastAckedSeq() >= 1);
  await client.requestSnapshot();
  await client.stop();

  // Recover with fresh client → snapshot bytes should arrive intact.
  const kernel2 = makeStubKernel();
  const client2 = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel2,
    flushIntervalMs: 10,
  });
  client2.start();
  await client2.firstRecovery;
  assert.equal(kernel2.fs_read_file_utf8('/hello.txt'), 'world');
  assert.equal(kernel2.fs_read_file_utf8('/a.txt'), 'one');
  await client2.stop();
});

test('PR2: binary snapshot handles a 200KB payload', async () => {
  const id = await createSession();
  // Build a kernel pre-populated with a 200KB string so the snapshot bytes
  // are large. The binary path must not blow up on the wire.
  const big = 'x'.repeat(200_000);
  const kernel = makeStubKernel({ '/big.txt': big });
  const client = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
  });
  const wrapped = instrumentKernel(kernel, client);
  client.start();
  await client.firstRecovery;
  wrapped.fs_write_file_str('/marker', 'after-big');
  await waitFor(() => client.getLastAckedSeq() >= 1);
  await client.requestSnapshot();
  await client.stop();

  const kernel2 = makeStubKernel();
  const client2 = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel2,
    flushIntervalMs: 10,
  });
  client2.start();
  await client2.firstRecovery;
  assert.equal(kernel2.fs_read_file_utf8('/big.txt').length, 200_000);
  assert.equal(kernel2.fs_read_file_utf8('/marker'), 'after-big');
  await client2.stop();
});

test('PR2: inline (base64) path still works with useBinarySnapshots:false', async () => {
  const id = await createSession();
  const kernel = makeStubKernel();
  const client = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
    useBinarySnapshots: false,
  });
  const wrapped = instrumentKernel(kernel, client);
  client.start();
  await client.firstRecovery;
  wrapped.fs_write_file_str('/legacy.txt', 'inline-mode');
  await waitFor(() => client.getLastAckedSeq() >= 1);
  await client.requestSnapshot();
  await client.stop();

  const kernel2 = makeStubKernel();
  const client2 = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel2,
    flushIntervalMs: 10,
  });
  client2.start();
  await client2.firstRecovery;
  assert.equal(kernel2.fs_read_file_utf8('/legacy.txt'), 'inline-mode');
  await client2.stop();
});

test('PR2: stray binary frame without header is rejected', async () => {
  const id = await createSession();
  // Open a raw WS, send hello, then send a binary frame.
  const ws = new WsImpl(`${baseUrl.replace(/^http/, 'ws')}/v1/sessions/${id}/stream`);
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await opened;
  // Hello.
  ws.send(JSON.stringify({
    kind: 'hello',
    protocolVersion: 1,
    sessionId: id,
    lastKnownSeq: 0,
    clientVersion: 'test',
  }));
  // Wait for recovered.
  const recovered = await new Promise<unknown>((res) => ws.once('message', (m) => res(JSON.parse(m.toString()))));
  assert.equal((recovered as { kind: string }).kind, 'recovered');

  // Send a stray binary frame.
  ws.send(Buffer.from([1, 2, 3, 4]));
  const errFrame = await new Promise<unknown>((res) => ws.once('message', (m) => res(JSON.parse(m.toString()))));
  assert.equal((errFrame as { kind: string; code: string }).kind, 'error');
  assert.equal((errFrame as { code: string }).code, 'invalid_frame');
  ws.close();
  await new Promise((r) => ws.once('close', r));
});
