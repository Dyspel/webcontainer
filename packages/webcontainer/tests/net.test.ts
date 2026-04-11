import { describe, it, expect, beforeEach } from 'vitest';
import { createNetModule, getTcpBridge, Socket } from '../worker/builtins/net.js';
import type { HandleTracker } from '../worker/node-runtime.js';

class MockTracker implements HandleTracker {
  handles = new Set<object>();
  addHandle(h: object) { this.handles.add(h); }
  removeHandle(h: object) { this.handles.delete(h); }
  getCwd() { return '/'; }
}

beforeEach(() => {
  const b = getTcpBridge();
  for (const p of b.ports()) b.unregister(p);
});

describe('net.createServer / net.connect', () => {
  it('server + connect pair exchanges data bidirectionally', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    const decode = (chunk: unknown) =>
      chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : String(chunk);

    const serverReceived: string[] = [];
    const clientReceived: string[] = [];

    const server = net.createServer((sock: Socket) => {
      sock.on('data', (chunk: unknown) => serverReceived.push(decode(chunk)));
      sock.write('hello from server');
    });
    server.listen(6100);
    await new Promise((r) => setTimeout(r, 5));

    const client = net.connect(6100);
    client.on('data', (chunk: unknown) => clientReceived.push(decode(chunk)));
    await new Promise((r) => setTimeout(r, 5));

    client.write('hi from client');
    await new Promise((r) => setTimeout(r, 10));

    expect(serverReceived.join('')).toContain('hi from client');
    expect(clientReceived.join('')).toContain('hello from server');

    server.close();
  });

  it('tracks server as an active handle; close releases it', () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    const server = net.createServer(() => {});
    server.listen(6101);
    expect(tracker.handles.size).toBe(1);

    server.close();
    expect(tracker.handles.size).toBe(0);
  });

  it('connect to unreachable port emits ECONNREFUSED', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    const client = net.connect(9999);
    const err = await new Promise<Error & { code: string }>((resolve) => {
      client.on('error', (e: unknown) => resolve(e as Error & { code: string }));
    });
    expect(err.code).toBe('ECONNREFUSED');
  });

  it('connect to external host emits ECONNREFUSED (not supported)', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    const client = net.connect({ host: 'example.com', port: 80 });
    const err = await new Promise<Error & { code: string }>((resolve) => {
      client.on('error', (e: unknown) => resolve(e as Error & { code: string }));
    });
    expect(err.code).toBe('ECONNREFUSED');
    expect(err.message).toContain('external TCP not supported');
  });

  it('EADDRINUSE when two servers bind the same port', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    const s1 = net.createServer(() => {});
    s1.listen(6102);

    const s2 = net.createServer(() => {});
    const errPromise = new Promise<Error & { code: string }>((resolve) => {
      s2.on('error', (e: unknown) => resolve(e as Error & { code: string }));
    });
    s2.listen(6102); // kick off the error microtask
    const err = await errPromise;
    expect(err.code).toBe('EADDRINUSE');
    s1.close();
  });

  it('server.address() returns port info', () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);
    const server = net.createServer(() => {});
    expect(server.address()).toBeNull();
    server.listen(6103);
    expect(server.address()).toEqual({ port: 6103, address: '127.0.0.1', family: 'IPv4' });
    server.close();
  });

  it('end() propagates end event to peer', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    let serverEnded = false;
    const server = net.createServer((sock: Socket) => {
      sock.on('end', () => { serverEnded = true; });
    });
    server.listen(6104);

    await Promise.resolve();
    const client = net.connect(6104);
    await Promise.resolve();
    await Promise.resolve();
    client.end();
    await new Promise((r) => setTimeout(r, 10));

    expect(serverEnded).toBe(true);
    server.close();
  });

  it('destroy() emits close on both sides', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    let serverClosed = false;
    const server = net.createServer((sock: Socket) => {
      sock.on('close', () => { serverClosed = true; });
    });
    server.listen(6105);

    await Promise.resolve();
    const client = net.connect(6105);
    let clientClosed = false;
    client.on('close', () => { clientClosed = true; });

    await Promise.resolve();
    await Promise.resolve();
    client.destroy();
    await new Promise((r) => setTimeout(r, 10));

    expect(clientClosed).toBe(true);
    expect(serverClosed).toBe(true);
    server.close();
  });

  it('socket.write with Uint8Array is preserved byte-for-byte', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    let received: Uint8Array | null = null;
    const server = net.createServer((sock: Socket) => {
      sock.on('data', (chunk: unknown) => {
        received = chunk as Uint8Array;
      });
    });
    server.listen(6106);
    await Promise.resolve();

    const client = net.connect(6106);
    await Promise.resolve();
    await Promise.resolve();
    client.write(new Uint8Array([1, 2, 3, 4, 5]));
    await new Promise((r) => setTimeout(r, 10));

    expect(received).not.toBeNull();
    expect(Array.from(received!)).toEqual([1, 2, 3, 4, 5]);
    server.close();
  });

  it('multiple clients to same server', async () => {
    const tracker = new MockTracker();
    const net = createNetModule(tracker);

    const serverConnections: Socket[] = [];
    const server = net.createServer((sock: Socket) => {
      serverConnections.push(sock);
      sock.write('welcome');
    });
    server.listen(6107);
    await Promise.resolve();

    const c1 = net.connect(6107);
    const c2 = net.connect(6107);
    await new Promise((r) => setTimeout(r, 10));

    expect(serverConnections.length).toBe(2);
    server.close();
    c1.destroy();
    c2.destroy();
  });
});

describe('net.isIP / isIPv4 / isIPv6', () => {
  const tracker = new MockTracker();
  const net = createNetModule(tracker);

  it('recognizes IPv4', () => {
    expect(net.isIPv4('127.0.0.1')).toBe(true);
    expect(net.isIP('192.168.1.1')).toBe(4);
  });

  it('recognizes IPv6', () => {
    expect(net.isIPv6('::1')).toBe(true);
    expect(net.isIP('fe80::1')).toBe(6);
  });

  it('returns 0 for non-IPs', () => {
    expect(net.isIP('not-an-ip')).toBe(0);
    expect(net.isIPv4('hostname')).toBe(false);
  });
});
