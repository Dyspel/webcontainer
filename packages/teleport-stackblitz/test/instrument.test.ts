import { test } from 'node:test';
import assert from 'node:assert/strict';

import { instrumentStackblitz } from '../src/instrument.js';
import { NULL_SINK, type KernelEventSink } from '../src/sink.js';
import type { KernelEvent } from '../src/protocol.js';
import { StubContainer } from './fixtures/stub-container.js';

function recorder(): { events: KernelEvent[]; sink: KernelEventSink } {
  const events: KernelEvent[] = [];
  const sink: KernelEventSink = {
    emitEvent(e) {
      events.push(e);
    },
    emitIntent() {},
  };
  return { events, sink };
}

test('writeFile (string) emits fs.write utf8 then mutates', async () => {
  const c = new StubContainer();
  const { sink, events } = recorder();
  const wrapped = instrumentStackblitz(c, sink);

  await wrapped.fs.writeFile('/a.txt', 'hello');

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'fs.write', path: '/a.txt', data: 'hello', encoding: 'utf8' });
  assert.equal(new TextDecoder().decode(c.files.get('/a.txt')!), 'hello');
});

test('writeFile (Uint8Array) emits fs.write base64', async () => {
  const c = new StubContainer();
  const { sink, events } = recorder();
  const wrapped = instrumentStackblitz(c, sink);

  const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x42]);
  await wrapped.fs.writeFile('/blob.bin', bytes);

  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'fs.write');
  if (events[0].kind !== 'fs.write') throw new Error();
  assert.equal(events[0].encoding, 'base64');
  // Decode back and compare.
  const decoded = Buffer.from(events[0].data, 'base64');
  assert.deepEqual([...decoded], [...bytes]);
});

test('mkdir / rm / rename emit the right events', async () => {
  const c = new StubContainer();
  const { sink, events } = recorder();
  const wrapped = instrumentStackblitz(c, sink);

  await wrapped.fs.mkdir('/src', { recursive: true });
  await wrapped.fs.writeFile('/src/app.js', 'x');
  await wrapped.fs.rename('/src/app.js', '/src/main.js');
  await wrapped.fs.rm('/src', { recursive: true });

  assert.deepEqual(events.map((e) => e.kind), [
    'fs.mkdir',
    'fs.write',
    'fs.rename',
    'fs.rm',
  ]);
  const mkdir = events[0];
  if (mkdir.kind !== 'fs.mkdir') throw new Error();
  assert.equal(mkdir.recursive, true);
  const rename = events[2];
  if (rename.kind !== 'fs.rename') throw new Error();
  assert.equal(rename.from, '/src/app.js');
  assert.equal(rename.to, '/src/main.js');
});

test('emit-then-mutate: a sink throw blocks the underlying write', async () => {
  const c = new StubContainer();
  const sink: KernelEventSink = {
    emitEvent() {
      throw new Error('backpressure');
    },
    emitIntent() {},
  };
  const wrapped = instrumentStackblitz(c, sink);

  await assert.rejects(() => wrapped.fs.writeFile('/no.txt', 'x'));
  assert.equal(c.files.has('/no.txt'), false, 'fs must not have mutated when sink threw');
});

test('spawn emits process.spawn immediately and process.exit on resolve', async () => {
  const c = new StubContainer();
  const { sink, events } = recorder();
  let lastExit: { pid: number; code: number } | null = null;
  const wrapped = instrumentStackblitz(c, sink, {
    onProcessExit: (pid, code) => {
      lastExit = { pid, code };
    },
  });

  const proc = (await wrapped.spawn('node', ['-e', 'process.exit(7)'], { cwd: '/' })) as
    | (Awaited<ReturnType<typeof wrapped.spawn>> & { _exit: (n: number) => void })
    | undefined;
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'process.spawn');
  const spawn = events[0];
  if (spawn.kind !== 'process.spawn') throw new Error();
  assert.deepEqual(spawn.argv, ['node', '-e', 'process.exit(7)']);
  assert.equal(spawn.cwd, '/');

  // Resolve the stub's exit promise.
  proc!._exit(7);
  await proc!.exit;
  // Microtask drain.
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { kind: 'process.exit', pid: spawn.pid, code: 7 });
  assert.deepEqual(lastExit, { pid: spawn.pid, code: 7 });
});

test('port events translate to port.register / port.unregister', () => {
  const c = new StubContainer();
  const { sink, events } = recorder();
  instrumentStackblitz(c, sink);

  c.emitPort({ port: 5173, type: 'open', url: 'http://localhost:5173' });
  c.emitPort({ port: 5173, type: 'close', url: 'http://localhost:5173' });

  assert.deepEqual(events, [
    { kind: 'port.register', port: 5173, pid: 0, url: 'http://localhost:5173' },
    { kind: 'port.unregister', port: 5173 },
  ]);
});

test('NULL_SINK is non-emitting', async () => {
  const c = new StubContainer();
  const wrapped = instrumentStackblitz(c, NULL_SINK);
  // Just confirm passthrough doesn't throw.
  await wrapped.fs.writeFile('/x.txt', 'y');
  assert.equal(new TextDecoder().decode(c.files.get('/x.txt')!), 'y');
});
