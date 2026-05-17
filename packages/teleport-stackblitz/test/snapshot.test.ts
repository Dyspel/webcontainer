import { test } from 'node:test';
import assert from 'node:assert/strict';

import { exportStackblitzSnapshot } from '../src/snapshot.js';
import { MirrorVfs } from '../../../teleport-server/src/mirror.js';
import { StubContainer } from './fixtures/stub-container.js';

test('snapshot tree round-trips through MirrorVfs (utf-8 + binary)', async () => {
  const c = new StubContainer();
  c.preload('/package.json', '{"name":"hello"}');
  c.preload('/src/index.ts', 'export const x = 1;\n');
  // 4-byte binary that intentionally isn't valid UTF-8 (0xff 0xfe surrogate
  // pair markers).
  c.preloadBinary('/blob.bin', 'fffe0042');
  await c.fs.mkdir('/empty', { recursive: false });

  const { meta: partial, bytes } = await exportStackblitzSnapshot(c);
  assert.equal(partial.format, 'kernel-export-v1');
  assert.equal(partial.compression, 'none');
  assert.equal(partial.uncompressedSize, bytes.byteLength);
  assert.equal(partial.sha256.length, 64);

  const mirror = new MirrorVfs();
  mirror.applySnapshot(
    { ...partial, seq: 0 },
    new TextDecoder().decode(bytes),
  );

  const state = mirror.getState();
  assert.equal(state.fileCount, 3, 'three files including the binary');
  // /package.json size (after UTF-8 encode is the same as original):
  assert.equal(mirror.readFile('/package.json')!.byteLength, '{"name":"hello"}'.length);
  // Binary path must round-trip exactly.
  const blob = mirror.readFile('/blob.bin')!;
  assert.deepEqual([...blob], [0xff, 0xfe, 0x00, 0x42]);
  // Empty directory listed.
  const listing = mirror.listFiles('/', 100);
  const dirs = listing.filter((l) => l.isDir).map((l) => l.path);
  assert.ok(dirs.includes('/empty'));
});

test('skipPaths elides node_modules and .git by default', async () => {
  const c = new StubContainer();
  c.preload('/index.js', 'console.log(1);');
  c.preload('/node_modules/foo/package.json', '{}');
  c.preload('/.git/HEAD', 'ref: refs/heads/main');

  const { bytes } = await exportStackblitzSnapshot(c);
  const tree = JSON.parse(new TextDecoder().decode(bytes));
  assert.equal('node_modules' in tree, false);
  assert.equal('.git' in tree, false);
  assert.ok(tree.index !== undefined || tree['index.js'] !== undefined);
});

test('walk handles symlinks emitted as { file: { symlink: target } }', async () => {
  const c = new StubContainer();
  c.preload('/real.txt', 'hi');
  await c.fs.symlink!('/real.txt', '/link.txt');

  const { meta: partial, bytes } = await exportStackblitzSnapshot(c);
  const mirror = new MirrorVfs();
  mirror.applySnapshot({ ...partial, seq: 0 }, new TextDecoder().decode(bytes));
  // listFiles doesn't surface symlinks separately, but the snapshot tree
  // must contain the symlink node.
  const tree = JSON.parse(new TextDecoder().decode(bytes));
  assert.equal(tree['link.txt'].file.symlink, '/real.txt');
});

test('snapshot of empty container produces an empty tree, not null', async () => {
  const c = new StubContainer();
  const { bytes } = await exportStackblitzSnapshot(c);
  const tree = JSON.parse(new TextDecoder().decode(bytes));
  assert.deepEqual(tree, {});
});
