/**
 * PR5: /v1/metrics exposes counters that move under real traffic.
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
import { makeStubKernel, waitFor } from './fixtures/stub-kernel.js';

let server: RunningServer;
let dataDir: string;
let baseUrl: string;

test.before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'teleport-pr5-'));
  server = await startServer({ port: 0, dataDir });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
});

test('PR5: /v1/metrics exposes Prometheus text and counters increment under load', async () => {
  // Baseline scrape.
  const base = await fetch(`${baseUrl}/v1/metrics`).then((r) => r.text());
  assert.ok(base.includes('teleport_events_ingested_total'), 'metric should be exposed');
  assert.ok(base.includes('# TYPE teleport_events_ingested_total counter'), 'Prometheus type line present');

  // Drive some traffic.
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
    flushIntervalMs: 10,
  });
  const wrapped = instrumentKernel(kernel, client);
  client.start();
  await client.firstRecovery;
  wrapped.fs_write_file_str('/a', 'x');
  wrapped.fs_write_file_str('/b', 'y');
  wrapped.fs_write_file_str('/c', 'z');
  await waitFor(() => client.getLastAckedSeq() >= 3);
  await client.requestSnapshot();

  const after = await fetch(`${baseUrl}/v1/metrics`).then((r) => r.text());
  const parse = (txt: string, name: string): number => {
    const m = new RegExp(`^${name}\\s+(\\d+)$`, 'm').exec(txt);
    return m ? Number(m[1]) : 0;
  };
  assert.ok(
    parse(after, 'teleport_events_ingested_total') >= 3,
    `events_ingested should be >= 3, got ${parse(after, 'teleport_events_ingested_total')}`,
  );
  assert.ok(parse(after, 'teleport_snapshots_total') >= 1, 'snapshots_total should be >= 1');
  assert.ok(
    parse(after, 'teleport_ingest_connections_opened_total') >= 1,
    'ingest connection counter should bump',
  );

  await client.stop();
});

test('PR5: rate-limited events bump the rate_limited counter', async () => {
  // Fresh server with a tiny bucket so we can trip it deterministically.
  const dir = await mkdtemp(path.join(tmpdir(), 'teleport-pr5rl-'));
  const s = await startServer({
    port: 0,
    dataDir: dir,
    rateLimitBurst: 2,
    rateLimitRefillPerSec: 0,
  });
  try {
    const addr = s.http.address();
    if (!addr || typeof addr === 'string') throw new Error('no http address');
    const url = `http://127.0.0.1:${addr.port}`;
    const sess = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json() as Promise<{ id: string }>);
    const kernel = makeStubKernel();
    const c = new TeleportClient({
      url,
      sessionId: sess.id,
      WebSocket: WsImpl as unknown as typeof WebSocket,
      rawKernel: kernel,
      flushIntervalMs: 5,
      maxBufferedEvents: 1000,
    });
    const w = instrumentKernel(kernel, c);
    c.start();
    await c.firstRecovery;
    for (let i = 0; i < 10; i++) w.fs_write_file_str(`/f${i}`, 'x');
    await new Promise((r) => setTimeout(r, 200));
    const text = await fetch(`${url}/v1/metrics`).then((r) => r.text());
    const m = /^teleport_events_rate_limited_total\s+(\d+)$/m.exec(text);
    assert.ok(m && Number(m[1]) > 0, `rate_limited counter should be > 0, got ${m?.[1] ?? '0'}`);
    await c.stop();
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});
