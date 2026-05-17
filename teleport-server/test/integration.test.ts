/**
 * End-to-end test: TeleportClient (from packages/webcontainer) ↔ teleport-server.
 *
 * Verifies the full loop:
 *   - Mutations via the instrumented kernel emit events
 *   - Events round-trip through the server
 *   - Snapshot is cut and stored
 *   - A fresh kernel + client recovers the state (snapshot + tail)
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
let wsBase: string;

test.before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'teleport-int-'));
  server = await startServer({ port: 0, dataDir });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsBase = `ws://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
});

// ───────── Minimal in-memory KernelWasm stub ─────────

function makeStubKernel(): KernelWasm {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/']);
  const symlinks = new Map<string, string>();

  function ensureParent(p: string): void {
    const parts = p.split('/').filter(Boolean);
    parts.pop();
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      dirs.add(cur);
    }
  }

  return {
    workdir: '/',
    fs_read_file(p) {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return f;
    },
    fs_read_file_utf8(p) {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return new TextDecoder().decode(f);
    },
    fs_write_file(p, data) {
      ensureParent(p);
      files.set(p, new Uint8Array(data));
    },
    fs_write_file_str(p, data) {
      ensureParent(p);
      files.set(p, new TextEncoder().encode(data));
    },
    fs_readdir(p) {
      const out: string[] = [];
      const prefix = p === '/' ? '/' : p + '/';
      for (const k of files.keys()) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length).split('/')[0];
          if (rest && !out.includes(rest)) out.push(rest);
        }
      }
      return JSON.stringify(out);
    },
    fs_readdir_with_types(p) {
      return this.fs_readdir(p);
    },
    fs_mkdir(p, recursive) {
      if (recursive) ensureParent(p);
      dirs.add(p);
    },
    fs_rm(p) {
      files.delete(p);
      dirs.delete(p);
      symlinks.delete(p);
    },
    fs_rename(from, to) {
      const f = files.get(from);
      if (f !== undefined) {
        files.set(to, f);
        files.delete(from);
      }
    },
    fs_exists(p) {
      return files.has(p) || dirs.has(p) || symlinks.has(p);
    },
    fs_symlink(target, link) {
      symlinks.set(link, target);
    },
    fs_readlink(p) {
      const t = symlinks.get(p);
      if (t === undefined) throw new Error('EINVAL');
      return t;
    },
    mount(treeJson) {
      const tree = JSON.parse(treeJson) as Record<string, unknown>;
      const walk = (obj: Record<string, unknown>, base: string) => {
        for (const [name, node] of Object.entries(obj)) {
          const p = base === '/' ? `/${name}` : `${base}/${name}`;
          const n = node as Record<string, unknown>;
          if (n.file) {
            const f = n.file as { contents?: string };
            if (typeof f.contents === 'string') {
              files.set(p, new TextEncoder().encode(f.contents));
            }
          } else if (n.directory) {
            dirs.add(p);
            walk(n.directory as Record<string, unknown>, p);
          }
        }
      };
      walk(tree, '/');
    },
    export() {
      // Build a tree compatible with our mount().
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
            if (!existing || !existing.directory) {
              const d = { directory: {} as Record<string, unknown> };
              node[part] = d;
              node = d.directory;
            } else {
              node = existing.directory!;
            }
          }
        }
      }
      return JSON.stringify(root);
    },
    shell_execute() {
      return JSON.stringify({ stdout: '', exitCode: 0 });
    },
    process_spawn() {
      return 1;
    },
    process_kill() {},
    process_set_exit() {},
    npm_resolve() {
      return JSON.stringify({ packages: [], fetchList: [] });
    },
    npm_install() {
      return JSON.stringify({ installed: 0 });
    },
    net_listen() {},
    net_unlisten() {
      return true;
    },
    net_route_request() {
      return JSON.stringify({ requestId: 0, immediate: true, status: 502 });
    },
    net_get_request() {
      return 'null';
    },
    net_respond() {},
    net_list_ports() {
      return '[]';
    },
    node_resolve() {
      return JSON.stringify({ type: 'notFound', path: '', error: '' });
    },
    get_limits() {
      return '{}';
    },
    set_limits() {},
    get_stats() {
      return '{}';
    },
    port_register() {
      return true;
    },
    port_unregister() {
      return true;
    },
  };
}

// Wait until predicate is true or timeout elapses.
async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function createSession(): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'integration' }),
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { id: string };
  return body.id;
}

test('end-to-end: mutations replicate, fresh client recovers state', async () => {
  const sessionId = await createSession();

  // Client A: original session
  const kernelA = makeStubKernel();
  const clientA = new TeleportClient({
    url: wsBase,
    sessionId,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernelA,
    snapshotEveryEvents: 1000, // disable auto trigger; we'll force one
    flushIntervalMs: 10,
  });
  const wrappedA = instrumentKernel(kernelA, clientA);
  clientA.start();
  await clientA.firstRecovery;

  // Drive some mutations through the wrapped kernel.
  wrappedA.fs_write_file_str('/package.json', '{"name":"demo"}');
  wrappedA.fs_mkdir('/src', false);
  wrappedA.fs_write_file_str('/src/index.ts', 'console.log("hi")');
  // Binary write (Uint8Array path).
  wrappedA.fs_write_file('/assets/logo.bin', new Uint8Array([1, 2, 3, 4, 5]));
  // Spawn and port-register — events only; recovery doesn't replay them.
  const pid = wrappedA.process_spawn('node', JSON.stringify(['server.js']), '/', '{}');
  wrappedA.port_register(5173, pid, 'http://localhost:5173');

  // Wait for the queue to drain & acks to arrive (6 events).
  await waitFor(() => clientA.getLastAckedSeq() >= 6, 3000);
  assert.equal(clientA.getLastAckedSeq(), 6);

  // Cut a snapshot now (anchored at seq=6).
  await clientA.requestSnapshot();

  // More mutations *after* the snapshot.
  wrappedA.fs_write_file_str('/src/post.ts', 'export const x = 1');
  await waitFor(() => clientA.getLastAckedSeq() >= 7, 2000);

  await clientA.stop();

  // Client B: fresh kernel, same session — should recover via snapshot + tail.
  const kernelB = makeStubKernel();
  const clientB = new TeleportClient({
    url: wsBase,
    sessionId,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernelB,
    flushIntervalMs: 10,
  });
  // Note: we do NOT instrument kernelB — we only want to receive recovery,
  // not retransmit events.
  clientB.start();
  await clientB.firstRecovery;

  assert.equal(kernelB.fs_read_file_utf8('/package.json'), '{"name":"demo"}');
  assert.equal(kernelB.fs_read_file_utf8('/src/index.ts'), 'console.log("hi")');
  assert.equal(kernelB.fs_read_file_utf8('/src/post.ts'), 'export const x = 1');
  // Binary content via the snapshot's textual export round-trips because
  // the stub treats bytes as utf8 — that's a stub limitation, not a
  // protocol one. The real kernel's export is JSON with base64 leaves.
  // Here we just assert the file exists.
  assert.ok(kernelB.fs_exists('/assets/logo.bin'));

  await clientB.stop();
});

test('intent records are surfaced to the recovering client', async () => {
  const sessionId = await createSession();
  const kernel = makeStubKernel();
  const c = new TeleportClient({
    url: wsBase,
    sessionId,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
  });
  c.start();
  await c.firstRecovery;

  c.emitIntent({
    kind: 'intent.spawn',
    role: 'dev-server',
    argv: ['npm', 'run', 'dev'],
    cwd: '/',
    env: {},
    at: Date.now(),
  });
  c.emitIntent({
    kind: 'intent.port-bind',
    role: 'dev-server',
    port: 5173,
    url: 'http://localhost:5173',
    at: Date.now(),
  });
  await waitFor(() => c.getLastAckedSeq() >= 2, 2000);
  await c.stop();

  // Reconnect with fresh client; intents should come back.
  const kernel2 = makeStubKernel();
  const c2 = new TeleportClient({
    url: wsBase,
    sessionId,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel2,
    flushIntervalMs: 10,
  });
  c2.start();
  await c2.firstRecovery;

  const intents = c2.getRecoveredIntents();
  assert.equal(intents.length, 2);
  assert.equal(intents[0].kind, 'intent.spawn');
  assert.equal(intents[1].kind, 'intent.port-bind');
  if (intents[0].kind === 'intent.spawn') {
    assert.deepEqual(intents[0].argv, ['npm', 'run', 'dev']);
  }
  await c2.stop();
});
