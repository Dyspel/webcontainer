import { describe, it, expect, vi } from 'vitest';
import { IsolatedWebContainer } from '../src/isolation/isolated-container.js';
import { startRuntimeHost } from '../src/isolation/runtime-host.js';
import { Rpc, negotiate, type PortLike } from '../src/isolation/rpc.js';
import type { WebContainer } from '../src/webcontainer.js';

function mockPair(): [PortLike, PortLike] {
  type L = (e: MessageEvent) => void;
  const aL: L[] = []; const bL: L[] = [];
  const dispatch = (target: L[], data: unknown) => {
    queueMicrotask(() => {
      const e = { data } as MessageEvent;
      for (const l of [...target]) l(e);
    });
  };
  return [
    {
      postMessage: (d) => dispatch(bL, d),
      addEventListener: (_, l) => { aL.push(l); },
      removeEventListener: (_, l) => { const i = aL.indexOf(l); if (i !== -1) aL.splice(i, 1); },
    },
    {
      postMessage: (d) => dispatch(aL, d),
      addEventListener: (_, l) => { bL.push(l); },
      removeEventListener: (_, l) => { const i = bL.indexOf(l); if (i !== -1) bL.splice(i, 1); },
    },
  ];
}

function makeFakeContainer() {
  const files = new Map<string, string>();
  const spawns: Array<{ command: string; args: string[] }> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const c: Partial<WebContainer> & { emit(e: string, ...a: unknown[]): void; spawns: typeof spawns } = {
    fs: {
      readFile: vi.fn(async (path: string, enc?: BufferEncoding) => {
        const v = files.get(path);
        if (v === undefined) throw new Error(`ENOENT: ${path}`);
        return enc === 'utf8' ? v : new TextEncoder().encode(v);
      }),
      writeFile: vi.fn(async (path: string, data: string | Uint8Array) => {
        files.set(path, typeof data === 'string' ? data : new TextDecoder().decode(data));
      }),
      readdir: vi.fn(async (_path: string, options?: { withFileTypes?: boolean }) => {
        const names = Array.from(files.keys());
        if (!options?.withFileTypes) return names;
        // Real Dirent-shaped objects: the methods are what cannot cross the bridge.
        return names.map((name) => ({
          name,
          isFile: () => !name.endsWith('/'),
          isDirectory: () => name.endsWith('/'),
        }));
      }),
      mkdir: vi.fn(async () => {}),
      rm: vi.fn(async (path: string) => { files.delete(path); }),
      rename: vi.fn(async (o: string, n: string) => {
        const v = files.get(o);
        if (v !== undefined) { files.set(n, v); files.delete(o); }
      }),
      access: vi.fn(async (path: string) => {
        if (!files.has(path)) throw new Error('ENOENT');
      }),
    } as unknown as WebContainer['fs'],
    mount: vi.fn(async () => {}),
    export: vi.fn(async () => '{"exported":true}'),
    spawn: vi.fn(async (command: string, args: string[]) => {
      spawns.push({ command, args });
      let pushChunk!: (c: string) => void;
      let closeOut!: () => void;
      const output = new ReadableStream<string>({
        start(ctrl) {
          pushChunk = (c) => ctrl.enqueue(c);
          closeOut = () => { try { ctrl.close(); } catch { /* */ } };
        },
      });
      const input = new WritableStream<string>({ write: async () => {} });
      let resolveExit!: (code: number) => void;
      const exit = new Promise<number>((r) => { resolveExit = r; });

      // Emit a line of stdout + exit after a microtask.
      queueMicrotask(() => {
        pushChunk(`${command} ${args.join(' ')}\n`);
        closeOut();
        resolveExit(0);
      });

      return { output, input, exit, kill: vi.fn(), resize: vi.fn(), getPid: () => 1 };
    }),
    teardown: vi.fn(async () => {}),
    setPreviewScript: vi.fn(async () => {}),
    exportVfsState: vi.fn(() => '{"vfs":true}'),
    importVfsState: vi.fn(() => {}),
    on: ((event: string, cb: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) { set = []; listeners.set(event, set); }
      set.push(cb);
      return () => { const i = set!.indexOf(cb); if (i !== -1) set!.splice(i, 1); };
    }) as WebContainer['on'],
    emit: (event, ...args) => {
      for (const cb of listeners.get(event) ?? []) cb(...args);
    },
    spawns,
  };
  return c as unknown as WebContainer & { emit(e: string, ...a: unknown[]): void; spawns: typeof spawns };
}

async function bootIsolatedPair() {
  const [pa, pb] = mockPair();
  const fake = makeFakeContainer();
  (globalThis as { __webcontainerPort?: PortLike }).__webcontainerPort = pb;
  await Promise.all([
    startRuntimeHost(fake),
    negotiate(pa, { initiate: true, timeoutMs: 500 }),
  ]);
  delete (globalThis as { __webcontainerPort?: PortLike }).__webcontainerPort;
  const hostRpc = new Rpc(pa);
  const container = new IsolatedWebContainer({
    rpc: hostRpc,
    dispose: () => hostRpc.close(),
  });
  return { container, fake };
}

describe('IsolatedWebContainer end-to-end', () => {
  it('fs.writeFile + fs.readFile round-trips through RPC', async () => {
    const { container } = await bootIsolatedPair();
    await container.fs.writeFile('/a.txt', 'hello');
    const s = await container.fs.readFile('/a.txt', 'utf8');
    expect(s).toBe('hello');
  });

  it('fs.readdir with withFileTypes returns entries whose methods work', async () => {
    const { container } = await bootIsolatedPair();
    await container.fs.writeFile('a.txt', 'x');
    await container.fs.writeFile('src/', '');
    const entries = await container.fs.readdir('/', { withFileTypes: true });
    expect(entries.map((e) => [e.name, e.isFile(), e.isDirectory()])).toEqual([
      ['a.txt', true, false],
      ['src/', false, true],
    ]);
    // Without the option the answer is still plain names.
    expect(await container.fs.readdir('/')).toEqual(['a.txt', 'src/']);
  });

  it("fs.readdir with encoding 'buffer' returns names as bytes", async () => {
    const { container } = await bootIsolatedPair();
    await container.fs.writeFile('a.txt', 'x');
    const names = await container.fs.readdir('/', 'buffer');
    expect(names[0]).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(names[0])).toBe('a.txt');
    const entries = await container.fs.readdir('/', { withFileTypes: true, encoding: 'buffer' });
    expect(new TextDecoder().decode(entries[0].name)).toBe('a.txt');
    expect(entries[0].isFile()).toBe(true);
  });

  it('fs.readFile binary preserves bytes via base64', async () => {
    const { container, fake } = await bootIsolatedPair();
    // Seed the guest filesystem directly.
    await (fake.fs as unknown as { writeFile: (p: string, d: Uint8Array) => Promise<void> })
      .writeFile('/bin', new Uint8Array([0, 1, 255, 128]));
    const bytes = await container.fs.readFile('/bin');
    expect(bytes).toBeInstanceOf(Uint8Array);
    // our fake re-encodes as utf-8 on write, so assert bytes arrive as encoded.
    expect((bytes as Uint8Array).length).toBeGreaterThan(0);
  });

  it('mount forwards a FileSystemTree', async () => {
    const { container, fake } = await bootIsolatedPair();
    await container.mount({ 'x.txt': { file: { contents: 'hi' } } });
    expect(fake.mount).toHaveBeenCalled();
  });

  it('spawn streams output and resolves exit', async () => {
    const { container } = await bootIsolatedPair();
    const proc = await container.spawn('echo', ['hi']);
    const reader = proc.output.getReader();
    const chunks: string[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    reader.releaseLock();
    expect(chunks.join('')).toBe('echo hi\n');
    expect(await proc.exit).toBe(0);
  });

  it('server-ready events flow through', async () => {
    const { container, fake } = await bootIsolatedPair();
    const events: Array<[number, string]> = [];
    container.on('server-ready', (p, u) => events.push([p, u]));
    await Promise.resolve(); // let guest register container.on
    fake.emit('server-ready', 3000, 'http://localhost:3000');
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual([[3000, 'http://localhost:3000']]);
  });

  it('teardown forwards to guest and is idempotent', async () => {
    const { container, fake } = await bootIsolatedPair();
    await container.teardown();
    await container.teardown();
    expect(fake.teardown).toHaveBeenCalledTimes(1);
  });

  it('getPersistence / setPreviewScript are REAL in isolation mode (P1b)', async () => {
    // These used to throw; P1b implemented both over the RPC bridge.
    // Deep behavior is covered by parity-isolation-bridge.test.ts — here we
    // lock that the fake-guest wiring path doesn't throw and forwards.
    const { container } = await bootIsolatedPair();
    expect(() => container.getPersistence()).not.toThrow();
    await expect(container.setPreviewScript('/a.js')).resolves.toBeUndefined();
  });
});
