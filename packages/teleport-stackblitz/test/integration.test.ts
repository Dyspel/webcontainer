/**
 * End-to-end without ws: stub container → instrumented wrapper → events
 * fed directly into a teleport-server SessionStore, snapshot written
 * via writeSnapshot. Then a fresh MirrorVfs replays everything and we
 * compare against the live container state.
 *
 * This exercises the wire-format compatibility: the events the adapter
 * emits and the snapshot it cuts both have to be consumable by the
 * server's existing apply paths, unchanged.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';

import { instrumentStackblitz } from '../src/instrument.js';
import { exportStackblitzSnapshot } from '../src/snapshot.js';
import { uint8ToBase64, type KernelEventSink } from '../src/sink.js';
import type { KernelEvent } from '../src/protocol.js';

import { SessionStore } from '../../../teleport-server/src/storage.js';
import { MirrorVfs } from '../../../teleport-server/src/mirror.js';

async function tempDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'teleport-sb-'));
}

test('events + snapshot from a stackblitz wrapper apply cleanly server-side', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  await store.ensureRoot();
  const sessionId = 'stackblitz-test-1';
  await store.create(sessionId);

  // ─── Build a stub StackBlitz container and instrument it. ───
  const { StubContainer } = await import('./fixtures/stub-container.js');
  const stub = new StubContainer();

  const queued: KernelEvent[] = [];
  const sink: KernelEventSink = {
    emitEvent(e) {
      queued.push(e);
    },
    emitIntent() {},
  };
  const wrapped = instrumentStackblitz(stub, sink);

  // Drive a small workload via the wrapper.
  await wrapped.fs.mkdir('/app', { recursive: true });
  await wrapped.fs.writeFile('/app/index.js', "console.log('hi');\n");
  await wrapped.fs.writeFile('/app/blob.bin', new Uint8Array([0xff, 0x00, 0x42]));
  await wrapped.fs.rename('/app/index.js', '/app/main.js');

  // Port event from outside the wrapper.
  stub.emitPort({ port: 3000, type: 'open', url: 'http://localhost:3000' });

  // Drain queued → server.
  const stored = await store.appendEvents(sessionId, queued);
  assert.equal(stored.length, queued.length);
  // Seqs are monotonic.
  for (let i = 1; i < stored.length; i++) {
    assert.ok(stored[i].seq > stored[i - 1].seq);
  }

  // ─── Cut a snapshot and commit. ───
  const { meta: partial, bytes } = await exportStackblitzSnapshot(wrapped);
  const meta = { ...partial, seq: stored[stored.length - 1].seq };
  await store.writeSnapshot(sessionId, meta, uint8ToBase64(bytes));

  // ─── Recovery view: server replays snapshot + tail-after into mirror. ───
  const mirror = new MirrorVfs();
  // First apply events (no snapshot yet), then verify snapshot replaces vfs.
  for (const ev of stored) mirror.applyEvent(ev);

  // After events-only replay:
  const s1 = mirror.getState();
  assert.equal(s1.fileCount, 2);
  assert.equal(s1.portCount, 1);
  assert.ok(mirror.readFile('/app/main.js')!.byteLength > 0);
  const blob = mirror.readFile('/app/blob.bin')!;
  assert.deepEqual([...blob], [0xff, 0x00, 0x42]);

  // After snapshot replay (v1 = vfs only; ports retained from events
  // because v1 does NOT reset processes/ports — by design).
  mirror.applySnapshot(meta, new TextDecoder().decode(bytes));
  const s2 = mirror.getState();
  assert.equal(s2.fileCount, 2);
  assert.equal(s2.portCount, 1, 'v1 snapshot keeps prior ports');
  assert.equal(s2.appliedSeq, meta.seq);
});

test('writeFile-only fast path matches server view', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  await store.ensureRoot();
  const id = 'stackblitz-test-2';
  await store.create(id);

  const { StubContainer } = await import('./fixtures/stub-container.js');
  const stub = new StubContainer();
  const queued: KernelEvent[] = [];
  const wrapped = instrumentStackblitz(stub, {
    emitEvent: (e) => queued.push(e),
    emitIntent() {},
  });

  for (let i = 0; i < 50; i++) {
    await wrapped.fs.writeFile(`/file${i}.txt`, `body-${i}`);
  }
  const stored = await store.appendEvents(id, queued);
  const mirror = new MirrorVfs();
  for (const ev of stored) mirror.applyEvent(ev);
  assert.equal(mirror.getState().fileCount, 50);
  assert.equal(new TextDecoder().decode(mirror.readFile('/file37.txt')!), 'body-37');
});
