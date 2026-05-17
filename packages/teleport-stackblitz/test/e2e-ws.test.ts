/**
 * Real end-to-end: actual teleport-server, actual WebSocket wire, actual
 * StackblitzTeleportClient. No mocks of the transport layer.
 *
 * We can't run @webcontainer/api in Node (browser-only SDK), so the
 * "container" is still our structural stub — but everything between the
 * client and the server is the production path: http server, ws server,
 * fsync'd disk log, snapshot persistence, ack pipeline.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { WebSocket as WsWebSocket } from 'ws';

import { startServer } from '../../../teleport-server/src/server.js';
import { instrumentStackblitz } from '../src/instrument.js';
import { StackblitzTeleportClient } from '../src/client.js';
import { StubContainer } from './fixtures/stub-container.js';

function freePort(): number {
  // port 0 → OS picks. We pass to startServer and read back via http.address().
  return 0;
}

async function http<T = unknown>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body: body as T };
}

test('real ws e2e: events + snapshot land on server via the real wire path', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'teleport-sb-e2e-'));
  const server = await startServer({
    port: freePort(),
    host: '127.0.0.1',
    dataDir,
    // Keep heartbeat noise short so the test isn't dependent on real-time ticks.
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 120_000,
  });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no server addr');
  const baseHttp = `http://127.0.0.1:${addr.port}`;
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  try {
    const sessionId = 'real-e2e-stackblitz';
    const created = await http<{ id: string }>(`${baseHttp}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: sessionId, label: 'real-e2e' }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.id, sessionId);

    // ─── Wire up the client against the real server. ───
    const container = new StubContainer();
    const client = new StackblitzTeleportClient({
      url: baseWs,
      sessionId,
      container,
      // Pass the ws library's class — structurally compatible with the
      // browser WebSocket the client expects.
      WebSocket: WsWebSocket as unknown as typeof WebSocket,
      flushIntervalMs: 20,
      snapshotEveryEvents: 1000, // we'll force a snapshot manually
      maxReconnectAttempts: 2,
    });

    client.start();
    const recovered = await client.firstRecovery;
    assert.equal(recovered.snapshot, null);
    assert.equal(recovered.eventsSince.length, 0);

    const wrapped = instrumentStackblitz(container, client, {
      onProcessExit: () => client.notifyBulkMutation(),
    });

    // Drive mutations. These flow client→server over real ws.
    await wrapped.fs.mkdir('/app', { recursive: true });
    await wrapped.fs.writeFile('/app/package.json', '{"name":"app"}');
    await wrapped.fs.writeFile('/app/main.js', "console.log('e2e');\n");
    // Binary file — must round-trip through base64.
    await wrapped.fs.writeFile('/app/blob.bin', new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    // Port event.
    container.emitPort({ port: 3000, type: 'open', url: 'http://localhost:3000' });

    // Force a snapshot and wait for ack so the server has fully persisted.
    await client.requestSnapshot();

    // ─── Verify via the server's HTTP API. ───
    const stateResp = await http<{
      fileCount: number;
      dirCount: number;
      processCount: number;
      portCount: number;
      appliedSeq: number;
    }>(`${baseHttp}/v1/sessions/${sessionId}/state`);
    assert.equal(stateResp.status, 200);
    assert.equal(stateResp.body.fileCount, 3, 'three files landed on server');
    assert.equal(stateResp.body.portCount, 1, 'one port landed on server');
    assert.ok(stateResp.body.appliedSeq > 0, 'server applied at least one event');

    // File listing.
    const listResp = await http<{ entries: Array<{ path: string; isDir: boolean }> }>(
      `${baseHttp}/v1/sessions/${sessionId}/files?prefix=/app&limit=100`,
    );
    assert.equal(listResp.status, 200);
    const filePaths = listResp.body.entries.filter((e) => !e.isDir).map((e) => e.path).sort();
    assert.deepEqual(filePaths, [
      '/app/blob.bin',
      '/app/main.js',
      '/app/package.json',
    ]);

    // Read one file body back.
    const fileResp = await fetch(`${baseHttp}/v1/sessions/${sessionId}/file?path=/app/main.js`);
    assert.equal(fileResp.status, 200);
    assert.equal(await fileResp.text(), "console.log('e2e');\n");

    // Read the binary file body back — exact bytes.
    const binResp = await fetch(`${baseHttp}/v1/sessions/${sessionId}/file?path=/app/blob.bin`);
    assert.equal(binResp.status, 200);
    const binBytes = new Uint8Array(await binResp.arrayBuffer());
    assert.deepEqual([...binBytes], [0xde, 0xad, 0xbe, 0xef]);

    // The snapshot was persisted; the lastAckedSeq should reflect that.
    assert.ok(client.getLastAckedSeq() >= stateResp.body.appliedSeq);

    await client.stop();
  } finally {
    await server.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test('real ws e2e: reconnect with re-prime preserves prior state + adds new', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'teleport-sb-e2e-reco-'));
  const server = await startServer({
    port: freePort(),
    host: '127.0.0.1',
    dataDir,
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 120_000,
  });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no server addr');
  const base = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;

  try {
    const id = 'real-e2e-reco';
    const created = await http(`${base}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    assert.equal(created.status, 201);

    // ── First connection: write 2 files. ──
    let container = new StubContainer();
    let client = new StackblitzTeleportClient({
      url: wsBase,
      sessionId: id,
      container,
      WebSocket: WsWebSocket as unknown as typeof WebSocket,
      flushIntervalMs: 20,
      snapshotEveryEvents: 1000,
    });
    client.start();
    await client.firstRecovery;
    let wrapped = instrumentStackblitz(container, client);
    await wrapped.fs.writeFile('/a.txt', 'A');
    await wrapped.fs.writeFile('/b.txt', 'B');
    await client.requestSnapshot();
    const seqAfterFirst = client.getLastAckedSeq();
    await client.stop();

    // ── Second connection: prime container from the recovery snapshot
    //    (this is the realistic flow — a one-way adapter that wants to
    //    resume *must* mount the prior tree, otherwise the fresh
    //    container's next snapshot wipes server state).
    container = new StubContainer();
    let recoveredTree: Record<string, unknown> | null = null;
    client = new StackblitzTeleportClient({
      url: wsBase,
      sessionId: id,
      container,
      WebSocket: WsWebSocket as unknown as typeof WebSocket,
      flushIntervalMs: 20,
      snapshotEveryEvents: 1000,
      onRecovered: (rec) => {
        if (rec.snapshot) {
          const bytes = Buffer.from(rec.snapshot.bytesB64, 'base64');
          const parsed = JSON.parse(bytes.toString('utf-8'));
          // v2 wraps the tree in { vfs, processes, ports, env };
          // v1 is the tree directly.
          recoveredTree =
            rec.snapshot.format === 'kernel-export-v2'
              ? (parsed.vfs as Record<string, unknown>)
              : (parsed as Record<string, unknown>);
        }
      },
    });
    client.start();
    const rec = await client.firstRecovery;
    assert.ok(rec.snapshot, 'second connect sees the prior snapshot');
    assert.ok(rec.snapshot!.seq >= seqAfterFirst);
    assert.ok(recoveredTree, 'onRecovered exposed the snapshot tree');
    // Prime the fresh container from the recovered tree. Real
    // @webcontainer/api has container.mount(); the stub just preloads.
    primeContainerFromTree(container, recoveredTree!, '/');

    wrapped = instrumentStackblitz(container, client);
    await wrapped.fs.writeFile('/c.txt', 'C');
    await client.requestSnapshot();

    const stateResp = await http<{ fileCount: number }>(`${base}/v1/sessions/${id}/state`);
    assert.equal(stateResp.status, 200);
    assert.equal(stateResp.body.fileCount, 3, 'a + b (re-primed) + c');

    // Read back the original content to prove the prime worked.
    const a = await fetch(`${base}/v1/sessions/${id}/file?path=/a.txt`);
    assert.equal(await a.text(), 'A');
    const c = await fetch(`${base}/v1/sessions/${id}/file?path=/c.txt`);
    assert.equal(await c.text(), 'C');

    await client.stop();
  } finally {
    await server.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

/** Recursively prime a stub container from a kernel-export-v1 tree. */
function primeContainerFromTree(
  container: StubContainer,
  tree: Record<string, unknown>,
  base: string,
): void {
  for (const [name, node] of Object.entries(tree)) {
    const p = base === '/' ? `/${name}` : `${base}/${name}`;
    const n = node as { file?: { contents?: unknown; symlink?: string }; directory?: Record<string, unknown> };
    if (n.file) {
      if (typeof n.file.symlink === 'string') {
        container.symlinks.set(p, n.file.symlink);
        continue;
      }
      const c = n.file.contents;
      if (typeof c === 'string') {
        container.preload(p, c);
      } else if (c && typeof c === 'object' && (c as { type?: string }).type === 'Buffer') {
        container.preload(p, new Uint8Array((c as { data: number[] }).data));
      }
    } else if (n.directory) {
      container.dirs.add(p);
      primeContainerFromTree(container, n.directory, p);
    }
  }
}
