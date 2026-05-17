/**
 * Mirror tests:
 *   - Unit: MirrorVfs.applyEvent / applySnapshot behave correctly.
 *   - Integration: events flowing through the live server update the
 *     mirror so HTTP read endpoints return fresh state.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WebSocket as WsImpl } from 'ws';
import { startServer, type RunningServer } from '../src/server.js';
import { MirrorVfs } from '../src/mirror.js';
import type { StoredEvent, SnapshotMeta } from '../src/protocol.js';
import {
  TeleportClient,
  instrumentKernel,
} from '../../packages/webcontainer/src/teleport/index.js';
import type { KernelWasm } from '../../packages/webcontainer/src/kernel-bridge.js';

// ───────── unit tests for MirrorVfs ─────────

function ev<T extends StoredEvent['kind']>(
  seq: number,
  data: Extract<StoredEvent, { kind: T }>,
): StoredEvent {
  return { ...data, seq, at: Date.now() } as StoredEvent;
}

test('MirrorVfs: applyEvent fs.write + fs.mkdir + fs.rm', () => {
  const m = new MirrorVfs();
  m.applyEvent(ev(1, { kind: 'fs.write', path: '/a.txt', data: 'hello', encoding: 'utf8' } as StoredEvent));
  m.applyEvent(ev(2, { kind: 'fs.mkdir', path: '/src', recursive: false } as StoredEvent));
  m.applyEvent(ev(3, { kind: 'fs.write', path: '/src/b.txt', data: 'world', encoding: 'utf8' } as StoredEvent));
  assert.equal(new TextDecoder().decode(m.readFile('/a.txt')!), 'hello');
  assert.equal(new TextDecoder().decode(m.readFile('/src/b.txt')!), 'world');
  assert.equal(m.getState().fileCount, 2);

  m.applyEvent(ev(4, { kind: 'fs.rm', path: '/src', recursive: true } as StoredEvent));
  assert.equal(m.readFile('/src/b.txt'), null);
  assert.equal(m.getState().fileCount, 1);
});

test('MirrorVfs: binary fs.write decodes base64', () => {
  const m = new MirrorVfs();
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const b64 = Buffer.from(bytes).toString('base64');
  m.applyEvent(ev(1, { kind: 'fs.write', path: '/x.bin', data: b64, encoding: 'base64' } as StoredEvent));
  const read = m.readFile('/x.bin')!;
  assert.deepEqual(Array.from(read), [1, 2, 3, 4, 5]);
});

test('MirrorVfs: fs.rename moves file', () => {
  const m = new MirrorVfs();
  m.applyEvent(ev(1, { kind: 'fs.write', path: '/old.txt', data: 'x', encoding: 'utf8' } as StoredEvent));
  m.applyEvent(ev(2, { kind: 'fs.rename', from: '/old.txt', to: '/new.txt' } as StoredEvent));
  assert.equal(m.readFile('/old.txt'), null);
  assert.equal(new TextDecoder().decode(m.readFile('/new.txt')!), 'x');
});

test('MirrorVfs: process.spawn + process.exit tracked', () => {
  const m = new MirrorVfs();
  m.applyEvent(
    ev(1, {
      kind: 'process.spawn',
      pid: 7,
      argv: ['node', 'server.js'],
      env: { PORT: '5173' },
      cwd: '/',
    } as StoredEvent),
  );
  let procs = m.getProcesses();
  assert.equal(procs.length, 1);
  assert.equal(procs[0].exitCode, undefined);

  m.applyEvent(ev(2, { kind: 'process.exit', pid: 7, code: 0 } as StoredEvent));
  procs = m.getProcesses();
  assert.equal(procs[0].exitCode, 0);
  assert.ok(procs[0].exitedAt);
});

test('MirrorVfs: port.register + port.unregister', () => {
  const m = new MirrorVfs();
  m.applyEvent(
    ev(1, {
      kind: 'port.register',
      port: 5173,
      pid: 7,
      url: 'http://localhost:5173',
    } as StoredEvent),
  );
  assert.equal(m.getPorts().length, 1);
  assert.equal(m.getPorts()[0].url, 'http://localhost:5173');
  m.applyEvent(ev(2, { kind: 'port.unregister', port: 5173 } as StoredEvent));
  assert.equal(m.getPorts().length, 0);
});

test('MirrorVfs: applySnapshot replaces files but preserves processes/ports', () => {
  const m = new MirrorVfs();
  m.applyEvent(ev(1, { kind: 'fs.write', path: '/old.txt', data: 'old', encoding: 'utf8' } as StoredEvent));
  m.applyEvent(
    ev(2, {
      kind: 'process.spawn',
      pid: 1,
      argv: ['x'],
      env: {},
      cwd: '/',
    } as StoredEvent),
  );

  const tree = {
    'new.txt': { file: { contents: 'new' } },
    src: { directory: { 'a.ts': { file: { contents: 'export {}' } } } },
  };
  const meta: SnapshotMeta = {
    seq: 5,
    format: 'kernel-export-v1',
    compression: 'none',
    uncompressedSize: 0,
    sha256: '',
    at: Date.now(),
  };
  m.applySnapshot(meta, JSON.stringify(tree));
  assert.equal(m.readFile('/old.txt'), null);
  assert.equal(new TextDecoder().decode(m.readFile('/new.txt')!), 'new');
  assert.equal(new TextDecoder().decode(m.readFile('/src/a.ts')!), 'export {}');
  // Process state survives.
  assert.equal(m.getProcesses().length, 1);
});

test('MirrorVfs: events with seq <= appliedSeq are dropped (idempotency)', () => {
  const m = new MirrorVfs();
  m.applyEvent(ev(1, { kind: 'fs.write', path: '/a', data: 'v1', encoding: 'utf8' } as StoredEvent));
  m.applyEvent(ev(2, { kind: 'fs.write', path: '/a', data: 'v2', encoding: 'utf8' } as StoredEvent));
  // Re-apply older event — should NOT overwrite.
  m.applyEvent(ev(1, { kind: 'fs.write', path: '/a', data: 'v0', encoding: 'utf8' } as StoredEvent));
  assert.equal(new TextDecoder().decode(m.readFile('/a')!), 'v2');
});

// ───────── integration: live server + HTTP read endpoints ─────────

let server: RunningServer;
let dataDir: string;
let baseUrl: string;
let wsBase: string;

test.before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'teleport-mirror-'));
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

function makeStubKernel(): KernelWasm {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/']);
  return {
    workdir: '/',
    fs_read_file(p) {
      const f = files.get(p);
      if (!f) throw new Error('ENOENT');
      return f;
    },
    fs_read_file_utf8(p) {
      const f = files.get(p);
      if (!f) throw new Error('ENOENT');
      return new TextDecoder().decode(f);
    },
    fs_write_file(p, d) {
      files.set(p, new Uint8Array(d));
    },
    fs_write_file_str(p, d) {
      files.set(p, new TextEncoder().encode(d));
    },
    fs_readdir() { return '[]'; },
    fs_readdir_with_types() { return '[]'; },
    fs_mkdir(p) { dirs.add(p); },
    fs_rm(p) { files.delete(p); dirs.delete(p); },
    fs_rename(o, n) {
      const v = files.get(o);
      if (v) { files.set(n, v); files.delete(o); }
    },
    fs_exists(p) { return files.has(p) || dirs.has(p); },
    fs_symlink() {},
    fs_readlink() { throw new Error('EINVAL'); },
    mount() {},
    export() { return '{}'; },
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

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('integration: HTTP /v1/sessions/:id/state reflects live mutations', async () => {
  // Create session.
  const sessionRes = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'mirror-int' }),
  });
  const session = (await sessionRes.json()) as { id: string };

  // Open client and push some mutations.
  const kernel = makeStubKernel();
  const client = new TeleportClient({
    url: wsBase,
    sessionId: session.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
    snapshotEveryEvents: 1000,
  });
  const wrapped = instrumentKernel(kernel, client);
  client.start();
  await client.firstRecovery;

  wrapped.fs_write_file_str('/index.ts', 'export const x = 1');
  wrapped.fs_mkdir('/src', false);
  wrapped.fs_write_file_str('/src/main.ts', 'console.log(42)');
  const pid = wrapped.process_spawn('node', JSON.stringify(['app.js']), '/', '{}');
  wrapped.port_register(3000, pid, 'http://localhost:3000');

  // Wait for acks.
  await waitFor(() => client.getLastAckedSeq() >= 5);

  // Trigger mirror load via HTTP, then check state.
  const stateRes = await fetch(`${baseUrl}/v1/sessions/${session.id}/state`);
  assert.equal(stateRes.status, 200);
  const state = (await stateRes.json()) as {
    fileCount: number;
    processCount: number;
    portCount: number;
    processes: Array<{ pid: number; argv: string[] }>;
    ports: Array<{ port: number; url: string }>;
  };
  assert.equal(state.fileCount, 2);
  assert.equal(state.processCount, 1);
  assert.equal(state.portCount, 1);
  assert.equal(state.processes[0].pid, pid);
  assert.deepEqual(state.processes[0].argv, ['node', 'app.js']);
  assert.equal(state.ports[0].port, 3000);
  assert.equal(state.ports[0].url, 'http://localhost:3000');

  // List files.
  const filesRes = await fetch(`${baseUrl}/v1/sessions/${session.id}/files`);
  const files = (await filesRes.json()) as {
    entries: Array<{ path: string; isDir: boolean }>;
  };
  const paths = files.entries.map((e) => e.path);
  assert.ok(paths.includes('/index.ts'));
  assert.ok(paths.includes('/src/main.ts'));

  // Fetch single file.
  const fileRes = await fetch(`${baseUrl}/v1/sessions/${session.id}/file?path=/src/main.ts`);
  assert.equal(fileRes.status, 200);
  const body = await fileRes.text();
  assert.equal(body, 'console.log(42)');

  // Write more — mirror updates live since it's now cached.
  wrapped.fs_write_file_str('/index.ts', 'export const x = 99');
  await waitFor(() => client.getLastAckedSeq() >= 6);
  const fileRes2 = await fetch(`${baseUrl}/v1/sessions/${session.id}/file?path=/index.ts`);
  assert.equal(await fileRes2.text(), 'export const x = 99');

  await client.stop();
});

test('integration: file 404 for missing path', async () => {
  const sessionRes = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const session = (await sessionRes.json()) as { id: string };

  const stateRes = await fetch(`${baseUrl}/v1/sessions/${session.id}/state`);
  assert.equal(stateRes.status, 200);
  const state = (await stateRes.json()) as { fileCount: number };
  assert.equal(state.fileCount, 0);

  const fileRes = await fetch(`${baseUrl}/v1/sessions/${session.id}/file?path=/nope`);
  assert.equal(fileRes.status, 404);
});
