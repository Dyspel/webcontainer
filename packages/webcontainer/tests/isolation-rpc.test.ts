import { describe, it, expect, vi } from 'vitest';
import { Rpc, negotiate, type PortLike } from '../src/isolation/rpc.js';

/**
 * Build a pair of PortLike objects that forward messages to each other
 * synchronously — good enough to drive Rpc without a real MessageChannel.
 */
function mockPair(): [PortLike, PortLike] {
  type L = (e: MessageEvent) => void;
  const aListeners: L[] = [];
  const bListeners: L[] = [];

  const dispatch = (target: L[], data: unknown) => {
    queueMicrotask(() => {
      const e = { data } as MessageEvent;
      for (const l of [...target]) l(e);
    });
  };

  const a: PortLike = {
    postMessage: (data) => dispatch(bListeners, data),
    addEventListener: (_, l) => { aListeners.push(l); },
    removeEventListener: (_, l) => {
      const i = aListeners.indexOf(l);
      if (i !== -1) aListeners.splice(i, 1);
    },
  };
  const b: PortLike = {
    postMessage: (data) => dispatch(aListeners, data),
    addEventListener: (_, l) => { bListeners.push(l); },
    removeEventListener: (_, l) => {
      const i = bListeners.indexOf(l);
      if (i !== -1) bListeners.splice(i, 1);
    },
  };
  return [a, b];
}

describe('isolation/rpc', () => {
  it('request/response round-trips', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    const guest = new Rpc(pb);
    guest.handle('add', (p) => {
      const { a, b } = p as { a: number; b: number };
      return a + b;
    });
    const result = await host.send<number>('add', { a: 2, b: 3 });
    expect(result).toBe(5);
  });

  it('propagates handler errors as rejections', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    const guest = new Rpc(pb);
    guest.handle('boom', () => { throw new Error('handler went bang'); });
    await expect(host.send('boom')).rejects.toThrow('handler went bang');
  });

  it('unknown method rejects with a clear message', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    new Rpc(pb); // guest with no handlers
    await expect(host.send('nope')).rejects.toThrow(/Unknown RPC method: nope/);
  });

  it('await handlers work', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    const guest = new Rpc(pb);
    guest.handle('slow', async (p) => {
      await new Promise((r) => setTimeout(r, 5));
      return (p as number) * 2;
    });
    expect(await host.send('slow', 21)).toBe(42);
  });

  it('emit / on delivers events to subscribers', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    const guest = new Rpc(pb);
    const seen: unknown[] = [];
    host.on('log', (p) => seen.push(p));
    guest.emit('log', 'hello');
    guest.emit('log', 'world');
    await new Promise((r) => queueMicrotask(() => r(null)));
    await new Promise((r) => queueMicrotask(() => r(null)));
    expect(seen).toEqual(['hello', 'world']);
  });

  it('on returns an unsubscribe function', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    const guest = new Rpc(pb);
    const spy = vi.fn();
    const off = host.on('x', spy);
    guest.emit('x', 1);
    await new Promise((r) => queueMicrotask(() => r(null)));
    await new Promise((r) => queueMicrotask(() => r(null)));
    off();
    guest.emit('x', 2);
    await new Promise((r) => queueMicrotask(() => r(null)));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('close() rejects pending requests', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    new Rpc(pb); // guest registers no handlers, so this pends forever
    const p = host.send('never');
    host.close();
    await expect(p).rejects.toThrow(/closed/);
  });

  it('close() prevents new sends', async () => {
    const [pa, pb] = mockPair();
    const host = new Rpc(pa);
    new Rpc(pb);
    host.close();
    await expect(host.send('x')).rejects.toThrow(/closed/);
  });

  it('negotiate() handshake completes for both sides', async () => {
    const [pa, pb] = mockPair();
    const done = Promise.all([
      negotiate(pa, { initiate: true, timeoutMs: 500 }),
      negotiate(pb, { initiate: false, timeoutMs: 500 }),
    ]);
    await expect(done).resolves.toEqual([undefined, undefined]);
  });

  it('negotiate() attaches its listener before port.start and before postMessage', () => {
    // Record every method call on a fake port to pin the ordering.
    const calls: string[] = [];
    const listeners: Array<(e: MessageEvent) => void> = [];
    const port = {
      postMessage: (_: unknown) => { calls.push('postMessage'); },
      addEventListener: (_: 'message', l: (e: MessageEvent) => void) => {
        calls.push('addEventListener');
        listeners.push(l);
      },
      removeEventListener: () => { calls.push('removeEventListener'); },
      start: () => { calls.push('start'); },
      close: () => {},
    };
    // Fire-and-forget — we only care about call ordering, not completion.
    negotiate(port, { initiate: true, timeoutMs: 10 }).catch(() => {});
    expect(calls.slice(0, 3)).toEqual(['addEventListener', 'start', 'postMessage']);
  });

  it('negotiate() times out if peer never responds', async () => {
    const [pa] = mockPair(); // pb discarded → nothing on the other end
    await expect(
      negotiate(pa, { initiate: true, timeoutMs: 30 })
    ).rejects.toThrow(/timed out/);
  });
});
