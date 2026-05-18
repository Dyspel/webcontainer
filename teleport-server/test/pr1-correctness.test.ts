/**
 * PR1 correctness tests:
 *   - Snapshot v2 captures processes/ports so lazy mirror reload sees them.
 *   - Crash-safe append: torn lines are skipped, seq derivation stays consistent.
 *   - Ready invariant: emitEvent before firstRecovery throws.
 *   - Hash mismatch on recovery rejects (no silent corruption).
 *   - Archive cleans up subscribers + mirrors.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WebSocket as WsImpl } from 'ws';
import {
  startServer,
  type RunningServer,
  MirrorRegistry,
} from '../src/server.js';
import { SessionStore, formatChecksummedLine } from '../src/storage.js';
import { MirrorVfs } from '../src/mirror.js';
import {
  TeleportClient,
  instrumentKernel,
} from '../../packages/webcontainer/src/teleport/index.js';
import type { KernelWasm } from '../../packages/webcontainer/src/kernel-bridge.js';
import type { SnapshotMeta } from '../src/protocol.js';

import { makeStubKernel, waitFor } from './fixtures/stub-kernel.js';
// ─────────── shared stub kernel ───────────


async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ─────────── shared server fixture ───────────

let server: RunningServer;
let dataDir: string;
let baseUrl: string;
let wsBase: string;

test.before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'teleport-pr1-'));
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

async function createSession(): Promise<string> {
  const r = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'pr1' }),
  });
  return ((await r.json()) as { id: string }).id;
}

// ─────────── tests ───────────

test('PR1: snapshot v2 carries processes/ports so lazy mirror reload sees them', async () => {
  const id = await createSession();
  const kernel = makeStubKernel();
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

  wrapped.fs_write_file_str('/server.js', 'export {}');
  const pid = wrapped.process_spawn('node', JSON.stringify(['server.js']), '/', '{}');
  wrapped.port_register(3000, pid, 'http://localhost:3000');
  await waitFor(() => client.getLastAckedSeq() >= 3);

  // Cut a snapshot — processes/ports are at seq <= snapshot.seq.
  await client.requestSnapshot();
  await client.stop();

  // Evict the live mirror to force a lazy reload from disk.
  server.mirrors.forget(id);

  // First HTTP read triggers MirrorRegistry.load — which used to drop
  // processes/ports because they were pre-snapshot. With v2 they must
  // survive.
  const state = await fetch(`${baseUrl}/v1/sessions/${id}/state`).then((r) =>
    r.json() as Promise<{ processCount: number; portCount: number; processes: { argv: string[] }[]; ports: { port: number }[] }>,
  );
  assert.equal(state.processCount, 1, 'process should survive snapshot reload');
  assert.equal(state.portCount, 1, 'port should survive snapshot reload');
  assert.deepEqual(state.processes[0].argv, ['node', 'server.js']);
  assert.equal(state.ports[0].port, 3000);
});

test('PR1: crash-safe append — torn line is skipped, seq stays consistent', async () => {
  const localDir = await mkdtemp(path.join(tmpdir(), 'teleport-storage-'));
  try {
    const store = new SessionStore(localDir);
    await store.ensureRoot();
    await store.create('s1', 'crashtest');

    // Append a few good events.
    await store.appendEvents('s1', [
      { kind: 'fs.write', path: '/a', data: 'x', encoding: 'utf8' },
      { kind: 'fs.write', path: '/b', data: 'y', encoding: 'utf8' },
    ]);
    const events1 = await store.readEventsSince('s1', 0);
    assert.equal(events1.length, 2);
    assert.equal(events1[1].seq, 2);

    // Simulate a torn write by appending a corrupt line to the log.
    const logPath = path.join(localDir, 'sessions/s1/events.log');
    await appendFile(logPath, 'deadbeef\t{"seq":99,"kind":"fs.write","path"\n');

    // Reader must skip the bad line.
    const events2 = await store.readEventsSince('s1', 0);
    assert.equal(events2.length, 2, 'torn line should be dropped');
    assert.equal(events2[1].seq, 2);

    // Subsequent append must NOT reuse a seq.
    await store.appendEvents('s1', [{ kind: 'fs.write', path: '/c', data: 'z', encoding: 'utf8' }]);
    const events3 = await store.readEventsSince('s1', 0);
    const seqs = events3.map((e) => e.seq);
    assert.deepEqual(seqs, [1, 2, 3], 'next seq should be 3, never reused');
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

test('PR1: ready invariant — emitEvent before firstRecovery throws', async () => {
  const id = await createSession();
  const kernel = makeStubKernel();
  const client = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
  });
  // Do NOT call start() yet. Try to emit; must throw.
  assert.throws(
    () => client.emitEvent({ kind: 'fs.write', path: '/x', data: 'x', encoding: 'utf8' }),
    /firstRecovery/i,
  );

  // After start + firstRecovery, emit is allowed.
  client.start();
  await client.firstRecovery;
  client.emitEvent({ kind: 'fs.write', path: '/y', data: 'y', encoding: 'utf8' });
  await waitFor(() => client.getLastAckedSeq() >= 1);
  await client.stop();
});

test('PR1: snapshot SHA mismatch on recovery rejects (no silent corruption)', async () => {
  const id = await createSession();
  // Plant a snapshot directly on disk with a deliberately wrong hash.
  const sessionDir = path.join(dataDir, 'sessions', id);
  const snapDir = path.join(sessionDir, 'snapshots');
  const body = JSON.stringify({ vfs: {}, processes: [], ports: [], env: {} });
  const bytes = Buffer.from(body, 'utf8');
  const meta: SnapshotMeta = {
    seq: 0,
    format: 'kernel-export-v2',
    compression: 'none',
    uncompressedSize: bytes.length,
    sha256: '0'.repeat(64), // wrong on purpose
    at: Date.now(),
  };
  // Use the store API so meta/seq state is consistent.
  await server.store.writeSnapshot(id, meta, bytes.toString('base64'));
  server.mirrors.forget(id);

  // A client that reconnects must see recovery fail (not silently mount).
  const kernel = makeStubKernel();
  const client = new TeleportClient({
    url: baseUrl,
    sessionId: id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 10,
    maxReconnectAttempts: 0,
  });
  client.start();

  await assert.rejects(client.firstRecovery, /sha256 mismatch/i);
  await client.stop();
});

test('PR1: archive cleans up subscribers (no zombie sockets)', async () => {
  const id = await createSession();
  // Open a subscribe socket.
  const subUrl = `${wsBase}/v1/sessions/${id}/subscribe`;
  const sub = new WsImpl(subUrl);
  await new Promise<void>((res, rej) => {
    sub.once('open', () => res());
    sub.once('error', rej);
  });
  const closed = new Promise<{ code: number }>((resolve) => {
    sub.once('close', (code) => resolve({ code }));
  });

  // Archive the session via HTTP.
  const r = await fetch(`${baseUrl}/v1/sessions/${id}`, { method: 'DELETE' });
  assert.equal(r.status, 200);

  // The subscriber socket should close (server-initiated, code=1001).
  const { code } = await Promise.race([
    closed,
    new Promise<{ code: number }>((_, rej) =>
      setTimeout(() => rej(new Error('subscribe did not close on archive')), 1500),
    ),
  ]);
  assert.equal(code, 1001);
});

test('PR1: MirrorVfs lazy reload sees processes/ports across snapshot', () => {
  // Pure-unit version of the integration test above, for the mirror layer.
  const m = new MirrorVfs();
  // Use the v2 snapshot shape directly.
  const body = JSON.stringify({
    vfs: { 'a.txt': { file: { contents: 'one' } } },
    processes: [{ pid: 17, argv: ['vite'], env: {}, cwd: '/', startedAt: 100 }],
    ports: [{ port: 5173, pid: 17, url: 'http://localhost:5173' }],
    env: { NODE_ENV: 'development' },
  });
  m.applySnapshot(
    {
      seq: 5,
      format: 'kernel-export-v2',
      compression: 'none',
      uncompressedSize: body.length,
      sha256: '',
      at: Date.now(),
    },
    body,
  );
  assert.equal(m.getProcesses().length, 1);
  assert.equal(m.getPorts().length, 1);
  assert.equal(m.getProcesses()[0].argv[0], 'vite');
});
