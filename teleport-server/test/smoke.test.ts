/**
 * Smoke test: end-to-end create → ingest → disconnect → recover.
 *
 * Run with: npm test
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import { startServer, type RunningServer } from '../src/server.js';
import {
  PROTOCOL_VERSION,
  type ClientFrame,
  type ServerFrame,
  type ServerRecovered,
  type ServerAck,
  type KernelEvent,
  type SnapshotMeta,
} from '../src/protocol.js';
import { createHash } from 'node:crypto';

let server: RunningServer;
let dataDir: string;
let baseUrl: string;
let wsBase: string;

test.before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'teleport-test-'));
  server = await startServer({ port: 0, dataDir }); // port 0 = ephemeral
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsBase = `ws://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function createSession(label?: string): Promise<{ id: string }> {
  const res = await fetch(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  assert.equal(res.status, 201);
  return (await res.json()) as { id: string };
}

class TestClient {
  private ws: WebSocket;
  private inbox: ServerFrame[] = [];
  private waiters: Array<(f: ServerFrame) => void> = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(sessionId: string) {
    this.ws = new WebSocket(`${wsBase}/v1/sessions/${sessionId}/stream`);
    this.ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerFrame;
      const w = this.waiters.shift();
      if (w) w(frame);
      else this.inbox.push(frame);
    });
    this.closed = new Promise((resolve) => {
      this.ws.on('close', (code, reason) =>
        resolve({ code, reason: reason.toString() }),
      );
    });
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  next(): Promise<ServerFrame> {
    const buffered = this.inbox.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    this.ws.close();
  }
}

test('end-to-end: create, ingest events + snapshot, disconnect, recover', async () => {
  const { id } = await createSession('smoke');

  const c1 = new TestClient(id);
  await c1.open();
  c1.send({
    kind: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: id,
    lastKnownSeq: 0,
    clientVersion: 'test',
  });

  const recovered1 = (await c1.next()) as ServerRecovered;
  assert.equal(recovered1.kind, 'recovered');
  assert.equal(recovered1.snapshot, null);
  assert.deepEqual(recovered1.eventsSince, []);
  assert.equal(recovered1.serverSeq, 0);

  const events: KernelEvent[] = [
    { kind: 'fs.write', path: '/package.json', data: '{}', encoding: 'utf8' },
    { kind: 'fs.mkdir', path: '/src', recursive: false },
    {
      kind: 'process.spawn',
      pid: 17,
      argv: ['npm', 'run', 'dev'],
      env: { PATH: '/usr/bin' },
      cwd: '/',
    },
    { kind: 'port.register', port: 5173, pid: 17, url: 'http://localhost:5173' },
  ];
  c1.send({ kind: 'events', events, clientBatchId: 1 });
  const ack1 = (await c1.next()) as ServerAck;
  assert.equal(ack1.kind, 'ack');
  assert.equal(ack1.clientBatchId, 1);
  assert.equal(ack1.upToSeq, 4);

  c1.send({
    kind: 'intents',
    intents: [
      {
        kind: 'intent.spawn',
        role: 'dev-server',
        argv: ['npm', 'run', 'dev'],
        cwd: '/',
        env: {},
        at: Date.now(),
      },
    ],
    clientBatchId: 2,
  });
  const ack2 = (await c1.next()) as ServerAck;
  assert.equal(ack2.upToSeq, 5);

  // Snapshot anchored to seq=4 (before the intent, after the events)
  const snapshotBytes = Buffer.from('{"tree":"placeholder"}', 'utf8');
  const meta: SnapshotMeta = {
    seq: 4,
    format: 'kernel-export-v1',
    compression: 'none',
    uncompressedSize: snapshotBytes.length,
    sha256: createHash('sha256').update(snapshotBytes).digest('hex'),
    at: Date.now(),
  };
  c1.send({
    kind: 'snapshot',
    meta,
    bytesB64: snapshotBytes.toString('base64'),
    clientBatchId: 3,
  });
  const ack3 = (await c1.next()) as ServerAck;
  assert.equal(ack3.upToSeq, 4);

  // Add two more events past the snapshot.
  c1.send({
    kind: 'events',
    events: [
      { kind: 'fs.write', path: '/src/index.ts', data: 'console.log(1)', encoding: 'utf8' },
      { kind: 'fs.write', path: '/src/main.ts', data: 'export {}', encoding: 'utf8' },
    ],
    clientBatchId: 4,
  });
  const ack4 = (await c1.next()) as ServerAck;
  assert.equal(ack4.upToSeq, 7); // 4 events + 1 intent + 2 events = 7

  c1.close();
  await c1.closed;

  // Reconnect with lastKnownSeq=5 (we ack'd through the intent but not the
  // two writes past the snapshot). Expect: snapshot + only events with seq > 5.
  const c2 = new TestClient(id);
  await c2.open();
  c2.send({
    kind: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: id,
    lastKnownSeq: 5,
    clientVersion: 'test',
  });
  const recovered2 = (await c2.next()) as ServerRecovered;
  assert.equal(recovered2.kind, 'recovered');
  assert.ok(recovered2.snapshot, 'snapshot should be present');
  assert.equal(recovered2.snapshot!.seq, 4);
  assert.equal(
    Buffer.from(recovered2.snapshot!.bytesB64, 'base64').toString('utf8'),
    '{"tree":"placeholder"}',
  );
  // Snapshot.seq=4 < lastKnownSeq=5, so since = max(4,5) = 5 → only seq 6,7.
  assert.equal(recovered2.eventsSince.length, 2);
  assert.equal(recovered2.eventsSince[0].seq, 6);
  assert.equal(recovered2.eventsSince[1].seq, 7);
  assert.equal(recovered2.serverSeq, 7);
  // Intents are always replayed in full.
  assert.equal(recovered2.intents.length, 1);
  assert.equal(recovered2.intents[0].kind, 'intent.spawn');
  c2.close();
  await c2.closed;
});

test('recovery from before snapshot: client lastKnownSeq < snapshot.seq', async () => {
  const { id } = await createSession();
  const c1 = new TestClient(id);
  await c1.open();
  c1.send({
    kind: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: id,
    lastKnownSeq: 0,
    clientVersion: 'test',
  });
  await c1.next(); // recovered

  c1.send({
    kind: 'events',
    events: Array.from({ length: 3 }, (_, i) => ({
      kind: 'fs.write' as const,
      path: `/f${i}.txt`,
      data: 'x',
      encoding: 'utf8' as const,
    })),
    clientBatchId: 1,
  });
  await c1.next(); // ack seq=3

  const snapBytes = Buffer.from('snap', 'utf8');
  c1.send({
    kind: 'snapshot',
    meta: {
      seq: 3,
      format: 'kernel-export-v1',
      compression: 'none',
      uncompressedSize: snapBytes.length,
      sha256: createHash('sha256').update(snapBytes).digest('hex'),
      at: Date.now(),
    },
    bytesB64: snapBytes.toString('base64'),
    clientBatchId: 2,
  });
  await c1.next(); // ack

  c1.send({
    kind: 'events',
    events: [{ kind: 'fs.write', path: '/post.txt', data: 'y', encoding: 'utf8' }],
    clientBatchId: 3,
  });
  await c1.next(); // ack seq=4

  c1.close();
  await c1.closed;

  // Fresh client (lastKnownSeq=0) should get snapshot + events since snapshot.
  const c2 = new TestClient(id);
  await c2.open();
  c2.send({
    kind: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: id,
    lastKnownSeq: 0,
    clientVersion: 'test',
  });
  const rec = (await c2.next()) as ServerRecovered;
  assert.equal(rec.snapshot?.seq, 3);
  assert.equal(rec.eventsSince.length, 1);
  assert.equal(rec.eventsSince[0].seq, 4);
  c2.close();
  await c2.closed;
});

test('supersede: second WS closes the first with 4001', async () => {
  const { id } = await createSession();
  const c1 = new TestClient(id);
  await c1.open();
  c1.send({
    kind: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: id,
    lastKnownSeq: 0,
    clientVersion: 'test-a',
  });
  await c1.next();

  const c2 = new TestClient(id);
  await c2.open();
  c2.send({
    kind: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: id,
    lastKnownSeq: 0,
    clientVersion: 'test-b',
  });
  await c2.next();

  const closed = await c1.closed;
  assert.equal(closed.code, 4001);
  assert.equal(closed.reason, 'superseded');
  c2.close();
  await c2.closed;
});

test('rejects protocol version mismatch', async () => {
  const { id } = await createSession();
  const c = new TestClient(id);
  await c.open();
  c.send({
    kind: 'hello',
    protocolVersion: 999,
    sessionId: id,
    lastKnownSeq: 0,
    clientVersion: 'test',
  });
  // Server should respond with error frame *and* close.
  const frame = await c.next();
  assert.equal(frame.kind, 'error');
  if (frame.kind === 'error') {
    assert.equal(frame.code, 'protocol_version_mismatch');
  }
  const closed = await c.closed;
  assert.equal(closed.code, 4002);
});

test('rejects frames before hello', async () => {
  const { id } = await createSession();
  const c = new TestClient(id);
  await c.open();
  c.send({
    kind: 'events',
    events: [{ kind: 'fs.write', path: '/x', data: 'x', encoding: 'utf8' }],
    clientBatchId: 1,
  });
  const frame = await c.next();
  assert.equal(frame.kind, 'error');
  if (frame.kind === 'error') {
    assert.equal(frame.code, 'invalid_frame');
  }
  c.close();
  await c.closed;
});

test('lists and archives sessions', async () => {
  const { id } = await createSession('archivable');
  const listed = await fetch(`${baseUrl}/v1/sessions`).then((r) => r.json() as Promise<{
    sessions: Array<{ id: string }>;
  }>);
  assert.ok(listed.sessions.some((s) => s.id === id));

  const del = await fetch(`${baseUrl}/v1/sessions/${id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);

  const listed2 = await fetch(`${baseUrl}/v1/sessions`).then((r) => r.json() as Promise<{
    sessions: Array<{ id: string }>;
  }>);
  assert.ok(!listed2.sessions.some((s) => s.id === id));
});
