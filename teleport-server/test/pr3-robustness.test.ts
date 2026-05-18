/**
 * PR3 robustness tests:
 *   - Lockfile: a second startServer on the same dataDir refuses to start.
 *   - Rate limit: hostile event flood is rejected with rate_limit error.
 *   - Reconnect: client survives server restart with state intact.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WebSocket as WsImpl } from 'ws';
import { startServer } from '../src/server.js';
import {
  TeleportClient,
  instrumentKernel,
} from '../../packages/webcontainer/src/teleport/index.js';
import type { KernelWasm } from '../../packages/webcontainer/src/kernel-bridge.js';


import { makeStubKernel, waitFor } from './fixtures/stub-kernel.js';
async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('PR3: lockfile — second server on same dataDir refuses to start', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'teleport-pr3lock-'));
  try {
    const a = await startServer({ port: 0, dataDir: dir });
    await assert.rejects(
      startServer({ port: 0, dataDir: dir }),
      /locked by pid/i,
    );
    await a.close();
    // Stale lock should now be steal-able — and the clean close above
    // removed the file, so a fresh start succeeds.
    const b = await startServer({ port: 0, dataDir: dir });
    await b.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PR3: rate limit — flood of events trips the limiter', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'teleport-pr3rate-'));
  let server;
  try {
    server = await startServer({
      port: 0,
      dataDir: dir,
      rateLimitBurst: 5,         // tiny bucket
      rateLimitRefillPerSec: 0,  // never refill
    });
    const addr = server.http.address();
    if (!addr || typeof addr === 'string') throw new Error('no http address');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const sess = await fetch(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json() as Promise<{ id: string }>);

    const kernel = makeStubKernel();
    const client = new TeleportClient({
      url: baseUrl,
      sessionId: sess.id,
      WebSocket: WsImpl as unknown as typeof WebSocket,
      rawKernel: kernel,
      flushIntervalMs: 5,
      maxBufferedEvents: 1000,
    });
    const wrapped = instrumentKernel(kernel, client);
    client.start();
    await client.firstRecovery;
    // Send a flood — way more than the bucket allows.
    for (let i = 0; i < 50; i++) {
      wrapped.fs_write_file_str(`/f${i}.txt`, String(i));
    }
    // Some should ack (within bucket); some should bounce as rate limit.
    // We can't precisely assert how many because batching collapses
    // multiple events per WS frame. But the durable seq must not exceed
    // bucket size.
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(
      client.getLastAckedSeq() <= 5,
      `expected lastAckedSeq <= 5, got ${client.getLastAckedSeq()}`,
    );
    await client.stop();
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PR3: reconnect — client recovers state across a server restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'teleport-pr3recon-'));
  let server;
  let client;
  let client2;
  try {
    server = await startServer({ port: 0, dataDir: dir });
    const addr1 = server.http.address();
    if (!addr1 || typeof addr1 === 'string') throw new Error('no http address');
    const port = addr1.port;
    const baseUrl = () => `http://127.0.0.1:${port}`;
    const sess = await fetch(`${baseUrl()}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json() as Promise<{ id: string }>);

    const kernel = makeStubKernel();
    client = new TeleportClient({
      url: baseUrl(),
      sessionId: sess.id,
      WebSocket: WsImpl as unknown as typeof WebSocket,
      rawKernel: kernel,
      flushIntervalMs: 10,
      maxReconnectAttempts: 30,
      log: (level, msg, extra) => {
        console.log(`[testclient] ${level}: ${msg}`, extra ?? '');
      },
    });
    const wrapped = instrumentKernel(kernel, client);
    client.start();
    await client.firstRecovery;
    wrapped.fs_write_file_str('/before.txt', 'before-restart');
    await waitFor(() => client.getLastAckedSeq() >= 1);
    // Note: deliberately NOT cutting a snapshot here — the snapshot path
    // exercises a separate codepath (binary frame). Reconnect should
    // work regardless of whether a snapshot was cut.
    console.log('[test] before-restart ack ok, lastAcked=', client.getLastAckedSeq());

    // Restart the server on the same port + dataDir. Allow a short delay
    // so TIME_WAIT doesn't block the re-bind on some kernels.
    await server.close();
    console.log('[test] server closed');
    await new Promise((r) => setTimeout(r, 100));
    server = await startServer({ port, dataDir: dir });
    console.log('[test] server restarted on port', port);

    // Sanity: the new server responds to health.
    const h = await fetch(`${baseUrl()}/v1/health`).then((r) => r.json() as Promise<{ ok: boolean }>);
    assert.equal(h.ok, true, 'new server should be healthy');
    console.log('[test] health ok, current client state:', client.getState());

    // The client should reconnect within its backoff window and remain live.
    await waitFor(
      () => {
        const s = client!.getState();
        return s === 'live';
      },
      15000,
    );
    // Drive a post-restart mutation and verify it persists.
    wrapped.fs_write_file_str('/after.txt', 'after-restart');
    await waitFor(() => client.getLastAckedSeq() >= 2);

    // Spin up a fresh client and confirm recovery sees both files.
    const kernel2 = makeStubKernel();
    client2 = new TeleportClient({
      url: baseUrl(),
      sessionId: sess.id,
      WebSocket: WsImpl as unknown as typeof WebSocket,
      rawKernel: kernel2,
      flushIntervalMs: 10,
    });
    client2.start();
    await client2.firstRecovery;
    assert.equal(kernel2.fs_read_file_utf8('/before.txt'), 'before-restart');
    assert.equal(kernel2.fs_read_file_utf8('/after.txt'), 'after-restart');
  } finally {
    await client?.stop();
    await client2?.stop();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PR3: backpressure — emitEvent throws when outbound buffer is full', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'teleport-pr3bp-'));
  const server = await startServer({ port: 0, dataDir: dir });
  try {
    const addr = server.http.address();
    if (!addr || typeof addr === 'string') throw new Error('no http address');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const sess = await fetch(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json() as Promise<{ id: string }>);

    const kernel = makeStubKernel();
    const client = new TeleportClient({
      url: baseUrl,
      sessionId: sess.id,
      WebSocket: WsImpl as unknown as typeof WebSocket,
      rawKernel: kernel,
      maxBufferedEvents: 3,
      flushIntervalMs: 60_000, // never flush so the buffer fills
    });
    const wrapped = instrumentKernel(kernel, client);
    client.start();
    await client.firstRecovery;
    // Fill the buffer.
    wrapped.fs_write_file_str('/a', 'x');
    wrapped.fs_write_file_str('/b', 'x');
    wrapped.fs_write_file_str('/c', 'x');
    // Next write should throw — emit happens before mutation, so kernel
    // state stays consistent.
    assert.throws(
      () => wrapped.fs_write_file_str('/d', 'x'),
      /buffer full/i,
    );
    // Kernel state for /d must NOT have been changed.
    assert.equal(kernel.fs_exists('/d'), false);
    await client.stop();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
