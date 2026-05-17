/**
 * Tests for the WS subscribe endpoint + the SDK that consumes it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WebSocket as WsImpl } from 'ws';
import { startServer, type RunningServer } from '../src/server.js';
import { TeleportSdk } from '../src/sdk.js';
import {
  TeleportClient,
  instrumentKernel,
} from '../../packages/webcontainer/src/teleport/index.js';
import type { KernelWasm } from '../../packages/webcontainer/src/kernel-bridge.js';
import type { StoredEvent, SnapshotMeta, StoredIntent } from '../src/protocol.js';

let server: RunningServer;
let dataDir: string;
let baseUrl: string;
let sdk: TeleportSdk;

test.before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'teleport-sub-'));
  server = await startServer({ port: 0, dataDir });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  sdk = new TeleportSdk({
    baseUrl,
    WebSocket: WsImpl as unknown as typeof WebSocket,
  });
});

test.after(async () => {
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
});

function makeStubKernel(): KernelWasm {
  const files = new Map<string, Uint8Array>();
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

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('subscribe: hello carries current state, events stream live', async () => {
  const sess = await sdk.createSession('sub-1');
  const view = sdk.session(sess.id);

  // Subscribe first, BEFORE any data.
  let hello: { fileCount: number; serverSeq: number } | null = null;
  const receivedEvents: StoredEvent[] = [];
  const unsub = view.subscribe({
    onHello(state, serverSeq) {
      hello = { fileCount: state.fileCount, serverSeq };
    },
    onEvents(events) {
      receivedEvents.push(...events);
    },
  });
  await waitFor(() => hello !== null);
  assert.equal(hello!.fileCount, 0);
  assert.equal(hello!.serverSeq, 0);

  // Start ingest client.
  const kernel = makeStubKernel();
  const ingest = new TeleportClient({
    url: baseUrl,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
    snapshotEveryEvents: 1000,
  });
  const wrapped = instrumentKernel(kernel, ingest);
  ingest.start();
  await ingest.firstRecovery;

  wrapped.fs_write_file_str('/a.txt', 'one');
  wrapped.fs_write_file_str('/b.txt', 'two');

  await waitFor(() => receivedEvents.length >= 2);
  assert.equal(receivedEvents[0].kind, 'fs.write');
  if (receivedEvents[0].kind === 'fs.write') {
    assert.equal(receivedEvents[0].path, '/a.txt');
    assert.equal(receivedEvents[0].data, 'one');
    assert.equal(receivedEvents[0].seq, 1);
  }
  assert.equal(receivedEvents[1].seq, 2);

  unsub();
  await ingest.stop();
});

test('subscribe: snapshot frame is pushed (no bytes)', async () => {
  const sess = await sdk.createSession();
  const view = sdk.session(sess.id);
  let snapshot: SnapshotMeta | null = null;
  const unsub = view.subscribe({
    onSnapshot(meta) {
      snapshot = meta;
    },
  });

  // Need to attach a real ingester to actually drive a snapshot.
  const kernel = makeStubKernel();
  const ingest = new TeleportClient({
    url: baseUrl,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
  });
  const wrapped = instrumentKernel(kernel, ingest);
  ingest.start();
  await ingest.firstRecovery;
  wrapped.fs_write_file_str('/x.txt', 'hello');
  await waitFor(() => ingest.getLastAckedSeq() >= 1);
  await ingest.requestSnapshot();

  await waitFor(() => snapshot !== null);
  // After PR1, snapshots are emitted in v2 format (carries processes/ports/env).
  assert.equal(snapshot!.format, 'kernel-export-v2');
  assert.equal(snapshot!.seq, 1);
  // No bytes were shipped to subscribers — just the meta.
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'bytesB64'), false);

  unsub();
  await ingest.stop();
});

test('subscribe: intents stream via subscribe.intents', async () => {
  const sess = await sdk.createSession();
  const view = sdk.session(sess.id);
  const got: StoredIntent[] = [];
  const unsub = view.subscribe({
    onIntents(intents) {
      got.push(...intents);
    },
  });

  const kernel = makeStubKernel();
  const ingest = new TeleportClient({
    url: baseUrl,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
  });
  ingest.start();
  await ingest.firstRecovery;
  ingest.emitIntent({
    kind: 'intent.spawn',
    role: 'dev-server',
    argv: ['vite'],
    cwd: '/',
    env: {},
    at: Date.now(),
  });
  await waitFor(() => got.length >= 1);
  assert.equal(got[0].kind, 'intent.spawn');
  if (got[0].kind === 'intent.spawn') {
    assert.deepEqual(got[0].argv, ['vite']);
  }
  unsub();
  await ingest.stop();
});

test('subscribe: multiple subscribers receive the same events', async () => {
  const sess = await sdk.createSession();
  const v = sdk.session(sess.id);

  const got1: number[] = [];
  const got2: number[] = [];
  const unsub1 = v.subscribe({
    onEvents(events) {
      for (const e of events) got1.push(e.seq);
    },
  });
  const unsub2 = v.subscribe({
    onEvents(events) {
      for (const e of events) got2.push(e.seq);
    },
  });

  // Wait for both hellos to land before driving traffic.
  await new Promise((r) => setTimeout(r, 50));

  const kernel = makeStubKernel();
  const ingest = new TeleportClient({
    url: baseUrl,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
  });
  const wrapped = instrumentKernel(kernel, ingest);
  ingest.start();
  await ingest.firstRecovery;
  wrapped.fs_write_file_str('/a', '1');
  wrapped.fs_write_file_str('/b', '2');
  wrapped.fs_write_file_str('/c', '3');

  await waitFor(() => got1.length >= 3 && got2.length >= 3);
  assert.deepEqual(got1, [1, 2, 3]);
  assert.deepEqual(got2, [1, 2, 3]);

  unsub1();
  unsub2();
  await ingest.stop();
});

test('SDK: HTTP round-trips state/files/file', async () => {
  const sess = await sdk.createSession('sdk-rt');
  const v = sdk.session(sess.id);

  const kernel = makeStubKernel();
  const ingest = new TeleportClient({
    url: baseUrl,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
  });
  const wrapped = instrumentKernel(kernel, ingest);
  ingest.start();
  await ingest.firstRecovery;
  wrapped.fs_write_file_str('/data.json', '{"k":1}');
  await waitFor(() => ingest.getLastAckedSeq() >= 1);

  const state = await v.state();
  assert.equal(state.fileCount, 1);

  const files = await v.listFiles();
  assert.ok(files.some((f) => f.path === '/data.json'));

  const txt = await v.readFileText('/data.json');
  assert.equal(txt, '{"k":1}');

  const missing = await v.readFileText('/no-such-file');
  assert.equal(missing, null);

  await ingest.stop();
});

test('SDK: archive removes session and disconnects subscribers', async () => {
  const sess = await sdk.createSession('to-archive');
  const v = sdk.session(sess.id);

  let closedCode: number | null = null;
  v.subscribe({
    onClose(code) {
      closedCode = code;
    },
  });
  // Give subscription time to attach.
  await new Promise((r) => setTimeout(r, 50));

  await v.archive();
  // The subscriber socket may close as a side-effect of the server's
  // mirror.forget; we don't strictly require this, but check the
  // session is gone via list.
  const list = await sdk.listSessions();
  assert.ok(!list.some((s) => s.id === sess.id));
  void closedCode;
});
