/**
 * dgram (UDP) polyfill tests — proves the stub answers Node's
 * surface for `require('dgram')` so packages that hold a reference
 * for optional functionality (metric agents, mDNS resolvers)
 * don't crash at import time. Closes
 * stackblitz/webcontainer-core#39 (`dgram.createSocket fails to
 * execute`).
 *
 * Browsers have no UDP API; send() is documented as a no-op that
 * still invokes the callback with the byte count (so libraries
 * that branch on success vs error do the right thing).
 */
import { describe, it, expect } from 'vitest';
import { createDgramModule } from '../worker/builtins/dgram.js';

describe('dgram.createSocket', () => {
  it('returns a Socket EventEmitter for udp4', () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    expect(typeof sock.on).toBe('function');
    expect(typeof sock.bind).toBe('function');
    expect(typeof sock.send).toBe('function');
    expect(typeof sock.close).toBe('function');
  });

  it('accepts the {type} options object form', () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket({ type: 'udp4' });
    expect(typeof sock.bind).toBe('function');
  });

  it('bind fires the listening event and the callback', async () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    const events: string[] = [];
    sock.on('listening', () => events.push('listening'));
    await new Promise<void>((resolve) => {
      sock.bind(0, () => { events.push('callback'); resolve(); });
    });
    expect(events).toEqual(['listening', 'callback']);
  });

  it('address() returns ip+port after bind', async () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    await new Promise<void>((r) => sock.bind(5005, '127.0.0.1', () => r()));
    const addr = sock.address();
    expect(addr).toEqual({ address: '127.0.0.1', family: 'IPv4', port: 5005 });
  });

  it('send invokes callback with byte count', async () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    const result = await new Promise<{ err: Error | null; bytes: number }>((resolve) => {
      sock.send('hello', 5005, '127.0.0.1', (err, bytes) => resolve({ err, bytes }));
    });
    expect(result.err).toBeNull();
    expect(result.bytes).toBe(5); // utf8 length of 'hello'
  });

  it('send with Uint8Array reports its byte length', async () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    const result = await new Promise<number>((resolve) => {
      sock.send(new Uint8Array([1, 2, 3, 4]), 5005, '127.0.0.1', (_err, bytes) => resolve(bytes));
    });
    expect(result).toBe(4);
  });

  it('close fires the close event', async () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    await new Promise<void>((r) => sock.bind(0, () => r()));
    await new Promise<void>((resolve) => {
      sock.on('close', () => resolve());
      sock.close();
    });
  });

  it('address() before bind throws ERR_SOCKET_DGRAM_NOT_RUNNING', () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    expect(() => sock.address()).toThrow(/Not running|ERR_SOCKET_DGRAM_NOT_RUNNING/);
  });

  it('udp6 reports IPv6 family', async () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp6');
    await new Promise<void>((r) => sock.bind(0, () => r()));
    expect(sock.address().family).toBe('IPv6');
  });

  it('multicast methods exist as no-ops', () => {
    const dgram = createDgramModule();
    const sock = dgram.createSocket('udp4');
    expect(() => sock.setBroadcast(true)).not.toThrow();
    expect(() => sock.setMulticastLoopback(true)).not.toThrow();
    expect(() => sock.setMulticastTTL(64)).not.toThrow();
    expect(() => sock.addMembership('224.0.0.1')).not.toThrow();
    expect(() => sock.dropMembership('224.0.0.1')).not.toThrow();
  });
});
