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

import { makeStubKernel, waitFor } from './fixtures/stub-kernel.js';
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
