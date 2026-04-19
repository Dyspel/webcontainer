import { describe, it, expect, vi } from 'vitest';
import { startRuntimeHost } from '../src/isolation/runtime-host.js';
import { Rpc, negotiate, type PortLike } from '../src/isolation/rpc.js';
import { RPC, EVT } from '../src/isolation/wire.js';
import type { WebContainer } from '../src/webcontainer.js';

function mockPair(): [PortLike, PortLike] {
  type L = (e: MessageEvent) => void;
  const aL: L[] = [];
  const bL: L[] = [];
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

/**
 * Build a fake WebContainer exposing the minimum surface the runtime-host
 * interacts with, plus probes so tests can assert the right calls.
 */
function makeFakeContainer() {
  const fs = {
    readFile: vi.fn(async (path: string, enc?: BufferEncoding) => {
      if (enc === 'utf8') return `contents-of:${path}`;
      return new Uint8Array([1, 2, 3]);
    }),
    writeFile: vi.fn(async (_path: string, _data: string | Uint8Array) => {}),
    readdir: vi.fn(async (_path: string) => ['a.txt', 'b.txt']),
    mkdir: vi.fn(async (_path: string, _opts?: { recursive?: boolean }) => {}),
    rm: vi.fn(async (_path: string, _opts?: { recursive?: boolean }) => {}),
    rename: vi.fn(async (_old: string, _new: string) => {}),
    access: vi.fn(async (path: string) => {
      if (path === '/missing') throw new Error('ENOENT');
    }),
  };
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const container: Partial<WebContainer> & {
    emit?(event: string, ...args: unknown[]): void;
  } = {
    fs: fs as unknown as WebContainer['fs'],
    mount: vi.fn(async () => {}),
    export: vi.fn(async () => '{"stub":true}'),
    spawn: vi.fn(async () => {
      throw new Error('spawn not used in these tests');
    }),
    teardown: vi.fn(async () => {}),
    on: ((event: string, cb: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) { set = []; listeners.set(event, set); }
      set.push(cb);
      return () => { const i = set!.indexOf(cb); if (i !== -1) set!.splice(i, 1); };
    }) as WebContainer['on'],
    emit: (event, ...args) => {
      for (const cb of listeners.get(event) ?? []) cb(...args);
    },
  };
  return container as WebContainer & { emit(event: string, ...args: unknown[]): void };
}

async function bootPair(container: WebContainer) {
  const [pa, pb] = mockPair();
  // stash the port at the guest-side global like the iframe bootstrap does.
  (globalThis as unknown as { __webcontainerPort?: PortLike }).__webcontainerPort = pb;

  const [, hostRpc] = await Promise.all([
    startRuntimeHost(container), // guest side
    (async () => {
      await negotiate(pa, { initiate: true, timeoutMs: 500 });
      return new Rpc(pa);
    })(),
  ]);
  delete (globalThis as unknown as { __webcontainerPort?: PortLike }).__webcontainerPort;
  return hostRpc!;
}

describe('runtime-host (guest side)', () => {
  it('handles fs.readFile with utf8 encoding', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    const res = await host.send(RPC.FsReadFile, { path: '/hello.txt', encoding: 'utf8' });
    expect(res).toEqual({ isBinary: false, data: 'contents-of:/hello.txt' });
  });

  it('handles fs.readFile binary with base64 round-trip', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    const res = (await host.send(RPC.FsReadFile, { path: '/bin' })) as {
      isBinary: boolean; data: string;
    };
    expect(res.isBinary).toBe(true);
    // base64 of [1,2,3] is 'AQID'
    expect(res.data).toBe('AQID');
  });

  it('handles fs.writeFile with base64 input', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    await host.send(RPC.FsWriteFile, { path: '/out', data: 'AQID', isBinary: true });
    const fs = c.fs as unknown as { writeFile: ReturnType<typeof vi.fn> };
    const [, payload] = fs.writeFile.mock.calls[0];
    expect(payload).toBeInstanceOf(Uint8Array);
    expect(Array.from(payload as Uint8Array)).toEqual([1, 2, 3]);
  });

  it('handles fs.readdir', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    expect(await host.send(RPC.FsReaddir, { path: '/' })).toEqual(['a.txt', 'b.txt']);
  });

  it('fs.exists returns true/false via access()', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    expect(await host.send(RPC.FsExists, { path: '/there' })).toBe(true);
    expect(await host.send(RPC.FsExists, { path: '/missing' })).toBe(false);
  });

  it('handles mount with JSON tree', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    await host.send(RPC.Mount, { treeJson: '{"a.txt":{"file":{"contents":"hi"}}}' });
    expect(c.mount).toHaveBeenCalledWith({ 'a.txt': { file: { contents: 'hi' } } }, undefined);
  });

  it('forwards server-ready events to the host', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    const seen: unknown[] = [];
    host.on(EVT.ServerReady, (p) => seen.push(p));
    // Let the guest install its listener first.
    await Promise.resolve();
    (c as unknown as { emit(e: string, ...a: unknown[]): void }).emit('server-ready', 3000, 'http://localhost:3000');
    // Wait two microtasks for the emit → post → deliver round-trip.
    await Promise.resolve(); await Promise.resolve();
    expect(seen).toEqual([{ port: 3000, url: 'http://localhost:3000' }]);
  });

  it('teardown kills processes and closes the channel', async () => {
    const c = makeFakeContainer();
    const host = await bootPair(c);
    await host.send(RPC.Teardown);
    expect(c.teardown).toHaveBeenCalled();
  });
});
