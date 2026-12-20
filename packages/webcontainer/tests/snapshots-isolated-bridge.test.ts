/**
 * Checkpoints and forks through the isolation proxy: the REAL guest
 * (startRuntimeHost around a real-kernel container) and the REAL host
 * proxy (IsolatedWebContainer) over an actual MessageChannel. Everything
 * but the iframe, as in parity-isolation-bridge.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import { startRuntimeHost } from '../src/isolation/runtime-host.js';
import { IsolatedWebContainer } from '../src/isolation/isolated-container.js';
import { Rpc, negotiate } from '../src/isolation/rpc.js';
import type { PortLike } from '../src/isolation/rpc.js';
import type { WebContainer } from '../src/webcontainer.js';

let guest: WebContainer;
let iso: IsolatedWebContainer;
let channel: MessageChannel;
let disposed = 0;

beforeAll(async () => {
  await precompileNodeKernel();
  guest = await bootNode();
  channel = new MessageChannel();
  const guestUp = startRuntimeHost(guest, channel.port1 as unknown as PortLike);
  await negotiate(channel.port2 as unknown as PortLike, { initiate: true });
  await guestUp;
  const rpc = new Rpc(channel.port2 as unknown as PortLike);
  iso = new IsolatedWebContainer({ rpc, dispose: () => { disposed++; rpc.close(); } });
  await iso.syncFromGuest();
  await iso.mount({
    src: { directory: { 'a.js': { file: { contents: 'one' } } } },
    node_modules: { directory: { dep: { directory: { 'index.js': { file: { contents: 'module.exports = 7;' } } } } } },
  });
}, 30_000);

afterAll(async () => {
  await iso.teardown().catch(() => {});
  try { channel.port1.close(); } catch { /* closed */ }
  try { channel.port2.close(); } catch { /* closed */ }
});

describe('checkpoints through the isolation proxy', () => {
  it('snapshot, diff, restore, list and delete round-trip', async () => {
    const snap = await iso.snapshot({ label: 'base' });
    expect(snap).toMatchObject({ id: expect.stringMatching(/^snap-/), label: 'base' });
    await iso.fs.writeFile('src/a.js', 'two');
    await iso.fs.writeFile('src/b.js', 'new');
    expect(await iso.diff(snap.id)).toEqual({ added: ['src/b.js'], modified: ['src/a.js'], deleted: [] });
    expect(await iso.diff(snap.id, { path: 'node_modules' })).toEqual({ added: [], modified: [], deleted: [] });

    const events: string[] = [];
    const w = iso.fs.watch('src', { recursive: true }, (type, name) => events.push(`${type}:${String(name)}`));
    expect(await iso.restore(snap.id)).toEqual({ id: snap.id, added: 0, modified: 1, deleted: 1 });
    expect(await iso.fs.readFile('src/a.js', 'utf8')).toBe('one');
    // Watch events come back over the channel as events.
    const deadline = Date.now() + 2000;
    while (events.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    w.close();
    expect(events).toEqual(expect.arrayContaining(['rename:b.js', 'change:a.js']));

    expect((await iso.listSnapshots()).map((s) => s.id)).toContain(snap.id);
    expect(await iso.deleteSnapshot(snap.id)).toBe(true);
    await expect(iso.restore(snap.id)).rejects.toThrow(/ENOENT: no snapshot/);
  });

  it('fork is served on its own channel, diverges, and outlives nothing it should not', async () => {
    const before = await iso.snapshot();
    const fork = await iso.fork();
    expect(fork).toBeInstanceOf(IsolatedWebContainer);
    expect(fork.workdir).toBe(iso.workdir);
    expect(await fork.fs.readFile('node_modules/dep/index.js', 'utf8')).toBe('module.exports = 7;');

    await fork.fs.writeFile('src/a.js', 'fork');
    expect(await iso.fs.readFile('src/a.js', 'utf8')).toBe('one');
    expect(await fork.listSnapshots()).toEqual([]);

    const proc = await fork.spawn('node', ['-e', 'console.log(require("fs").readFileSync("/home/project/src/a.js","utf8"))']);
    const reader = proc.output.getReader();
    let out = '';
    while (!out.includes('fork')) {
      const { done, value } = await reader.read();
      if (done) break;
      out += value ?? '';
    }
    reader.releaseLock();
    expect(out).toContain('fork');

    // A fork from a snapshot.
    await iso.fs.writeFile('src/a.js', 'later');
    const fromSnap = await iso.fork({ from: before.id });
    expect(await fromSnap.fs.readFile('src/a.js', 'utf8')).toBe('one');

    // Tearing the forks down leaves the sandbox (and this container) up.
    await fork.teardown();
    await fromSnap.teardown();
    expect(disposed).toBe(0);
    expect(await iso.fs.readFile('src/a.js', 'utf8')).toBe('later');
  }, 30_000);

  it('the sandbox goes with the last container it serves', async () => {
    const fork = await iso.fork();
    await iso.teardown();
    expect(disposed).toBe(0);
    // The fork still works after its origin is gone.
    await fork.fs.writeFile('x.txt', 'still here');
    expect(await fork.fs.readFile('x.txt', 'utf8')).toBe('still here');
    await fork.teardown();
    expect(disposed).toBe(1);
  }, 30_000);
});
