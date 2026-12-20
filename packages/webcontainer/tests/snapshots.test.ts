/**
 * Checkpoints and forks on a same-realm container (bootNode): snapshot(),
 * restore(), diff(), listSnapshots(), deleteSnapshot() and fork(), against
 * the real kernel. The isolated proxy is covered in
 * snapshots-isolated-bridge.test.ts.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import type { WebContainer } from '../src/webcontainer.js';

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function boot(): Promise<WebContainer> {
  const c = await bootNode();
  cleanups.push(() => c.teardown());
  await c.mount({
    'package.json': { file: { contents: '{"name":"app"}' } },
    src: {
      directory: {
        'a.js': { file: { contents: 'export const a = 1;\n' } },
        'b.js': { file: { contents: 'export const b = 2;\n' } },
      },
    },
    node_modules: {
      directory: {
        dep: { directory: { 'index.js': { file: { contents: 'module.exports = 42;\n' } } } },
      },
    },
  });
  return c;
}

async function collect(proc: { output: ReadableStream<string> }, until: (text: string) => boolean, ms = 15_000): Promise<string> {
  const reader = proc.output.getReader();
  let text = '';
  const deadline = Date.now() + ms;
  try {
    while (!until(text) && Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), deadline - Date.now())),
      ]);
      if (next.done) break;
      if (next.value) text += next.value;
    }
  } finally {
    reader.releaseLock();
  }
  return text;
}

describe('snapshot / restore / diff', () => {
  it('restore rolls every kind of change back, node_modules included', async () => {
    const c = await boot();
    const snap = await c.snapshot({ label: 'clean' });
    expect(snap).toMatchObject({ id: expect.stringMatching(/^snap-\d+$/), label: 'clean' });
    expect(snap.inodes).toBeGreaterThan(5);
    expect(typeof snap.createdAt).toBe('number');

    await c.fs.writeFile('src/a.js', 'export const a = "broken";\n');
    await c.fs.rm('src/b.js');
    await c.fs.writeFile('src/c.js', 'new');
    await c.fs.rm('node_modules', { recursive: true });

    expect(await c.diff(snap.id)).toEqual({
      added: ['src/c.js'],
      modified: ['src/a.js'],
      deleted: ['node_modules', 'node_modules/dep', 'node_modules/dep/index.js', 'src/b.js'],
    });
    expect(await c.diff(snap.id, { path: 'src' })).toEqual({
      added: ['src/c.js'],
      modified: ['src/a.js'],
      deleted: ['src/b.js'],
    });

    const result = await c.restore(snap.id);
    expect(result).toEqual({ id: snap.id, added: 4, modified: 1, deleted: 1 });
    expect(await c.fs.readFile('src/a.js', 'utf8')).toBe('export const a = 1;\n');
    expect(await c.fs.readFile('src/b.js', 'utf8')).toBe('export const b = 2;\n');
    expect(await c.fs.readFile('node_modules/dep/index.js', 'utf8')).toBe('module.exports = 42;\n');
    await expect(c.fs.readFile('src/c.js')).rejects.toBeDefined();
    expect(await c.diff(snap.id)).toEqual({ added: [], modified: [], deleted: [] });

    // The snapshot survives its restore: try, fail, restore again.
    await c.fs.writeFile('src/a.js', 'second attempt');
    await c.restore(snap.id);
    expect(await c.fs.readFile('src/a.js', 'utf8')).toBe('export const a = 1;\n');
  });

  it('a write of the same bytes is not a change', async () => {
    const c = await boot();
    const snap = await c.snapshot();
    await c.fs.writeFile('src/a.js', 'export const a = 1;\n');
    expect(await c.diff(snap.id)).toEqual({ added: [], modified: [], deleted: [] });
  });

  it('lists and deletes snapshots; ids name one snapshot forever', async () => {
    const c = await boot();
    const a = await c.snapshot({ label: 'a' });
    const b = await c.snapshot();
    expect((await c.listSnapshots()).map((s) => [s.id, s.label])).toEqual([[a.id, 'a'], [b.id, undefined]]);
    expect(await c.deleteSnapshot(a.id)).toBe(true);
    expect(await c.deleteSnapshot(a.id)).toBe(false);
    expect((await c.listSnapshots()).map((s) => s.id)).toEqual([b.id]);
    await expect(c.restore(a.id)).rejects.toThrow(/ENOENT: no snapshot/);
    await expect(c.diff('nonsense')).rejects.toThrow(/EINVAL/);
    // The bare number names the same snapshot.
    const n = Number(b.id.slice('snap-'.length));
    expect((await c.restore(n)).id).toBe(b.id);
    const c2 = await c.snapshot();
    expect(c2.id).not.toBe(a.id);
  });

  it('results are plain JSON', async () => {
    const c = await boot();
    const snap = await c.snapshot({ label: 'j' });
    await c.fs.writeFile('src/z.js', 'z');
    for (const value of [snap, await c.listSnapshots(), await c.diff(snap.id), await c.restore(snap.id)]) {
      expect(JSON.parse(JSON.stringify(value))).toEqual(value);
    }
  });

  it('restore fires fs.watch on the host for every path it changes', async () => {
    const c = await boot();
    const snap = await c.snapshot();
    await c.fs.writeFile('src/a.js', 'changed');
    await c.fs.writeFile('src/new.js', 'new');
    const events: Array<[string, string]> = [];
    const w = c.fs.watch('src', { recursive: true }, (type, name) => events.push([type, String(name)]));
    await c.restore(snap.id);
    w.close();
    expect(events).toEqual(expect.arrayContaining([['rename', 'new.js'], ['change', 'a.js']]));
  });

  it('a running process sees the restored tree and its watcher fires', async () => {
    const c = await boot();
    const snap = await c.snapshot();
    await c.fs.writeFile('src/a.js', 'broken');
    const proc = await c.spawn('node', ['-e', `
      const fs = require('fs');
      fs.watch('/home/project/src', { recursive: true }, (type, name) => {
        console.log('EVENT ' + type + ' ' + name + ' ' + JSON.stringify(fs.readFileSync('/home/project/src/a.js', 'utf8')));
      });
      console.log('READY');
      setInterval(() => {}, 1000);
    `]);
    cleanups.push(() => proc.kill());
    const before = await collect(proc, (t) => t.includes('READY'));
    expect(before).toContain('READY');
    await c.restore(snap.id);
    const after = await collect(proc, (t) => t.includes('EVENT'));
    expect(after).toMatch(/EVENT change a\.js "export const a = 1;\\n"/);
  }, 30_000);
});

describe('fork', () => {
  it('starts as a copy and then diverges both ways', async () => {
    const c = await boot();
    const f = await c.fork();
    cleanups.push(() => f.teardown());
    expect(f).not.toBe(c);
    expect(f.workdir).toBe(c.workdir);
    expect(await f.fs.readFile('node_modules/dep/index.js', 'utf8')).toBe('module.exports = 42;\n');

    await f.fs.writeFile('src/a.js', 'fork');
    await c.fs.writeFile('src/b.js', 'origin');
    expect(await c.fs.readFile('src/a.js', 'utf8')).toBe('export const a = 1;\n');
    expect(await f.fs.readFile('src/b.js', 'utf8')).toBe('export const b = 2;\n');

    // A fork has snapshots of its own, starting from none.
    await c.snapshot();
    expect(await f.listSnapshots()).toEqual([]);
  });

  it('forks from a snapshot', async () => {
    const c = await boot();
    const snap = await c.snapshot();
    await c.fs.writeFile('src/a.js', 'later');
    const f = await c.fork({ from: snap.id });
    cleanups.push(() => f.teardown());
    expect(await f.fs.readFile('src/a.js', 'utf8')).toBe('export const a = 1;\n');
    await expect(c.fork({ from: 'snap-999' })).rejects.toThrow(/ENOENT/);
  });

  it('runs processes and servers of its own; tearing it down leaves the origin running', async () => {
    const c = await boot();
    const f = await c.fork();
    const run = async (w: WebContainer) => {
      const p = await w.spawn('node', ['-e', 'console.log(require("/home/project/node_modules/dep"), require("fs").readFileSync("/home/project/src/a.js", "utf8").trim())']);
      return collect(p, (t) => t.includes('42'));
    };
    await f.fs.writeFile('src/a.js', 'forked');
    expect(await run(f)).toContain('42 forked');
    // Each gets its own port space: a server on the same port in both.
    const serve = async (w: WebContainer, body: string) => {
      const p = await w.spawn('node', ['-e', `require('http').createServer((q, s) => s.end(${JSON.stringify(body)})).listen(4321, () => console.log('UP'))`]);
      cleanups.push(() => p.kill());
      await collect(p, (t) => t.includes('UP'));
    };
    await serve(c, 'origin');
    await serve(f, 'fork');
    let nextId = 1;
    const get = async (w: WebContainer) => {
      const res = await w.bridge.dispatch({ id: nextId++, method: 'GET', url: '/', headers: {}, port: 4321 });
      return new TextDecoder().decode(res.body);
    };
    expect(await get(c)).toBe('origin');
    expect(await get(f)).toBe('fork');

    f.teardown();
    expect(await run(c)).toContain('42 export const a = 1;');
    expect(await get(c)).toBe('origin');
  }, 30_000);
});
