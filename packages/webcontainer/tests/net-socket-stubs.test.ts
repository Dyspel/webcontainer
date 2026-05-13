/**
 * The HMR pipeline broke earlier because ws's Sender.sendFrame calls
 * socket.cork() before writing header+payload as two separate writes,
 * and our ws-socket-adapter didn't define cork(). That was a no-op
 * fix in the *adapter*, but the same shape exists in net.Socket:
 * real Node's Socket extends Duplex, so it inherits cork/uncork +
 * pause/resume/ref/unref defensively. Our Socket extends EventEmitter
 * directly and has none of those. Any library that talks to a real
 * net.Socket — `ws` configured to listen on a port, telnet clients,
 * memcached drivers, etc. — would crash the same way HMR broadcast
 * crashed before c4213a3.
 *
 * Pin the stubs so the same TypeError doesn't bite us again.
 */
import { describe, it, expect } from 'vitest';
import { createNetModule } from '../worker/builtins/net.js';

const dummyTracker = { addHandle: () => {}, removeHandle: () => {} } as unknown as Parameters<typeof createNetModule>[0];
const net = createNetModule(dummyTracker);

describe('net.Socket defensive stubs', () => {
  it('has cork() and uncork() (ws.Sender.sendFrame uses these)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = new (net.Socket as any)();
    expect(typeof s.cork).toBe('function');
    expect(typeof s.uncork).toBe('function');
    expect(() => s.cork()).not.toThrow();
    expect(() => s.uncork()).not.toThrow();
  });

  it('has pause() and resume() (Duplex pattern)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = new (net.Socket as any)();
    expect(typeof s.pause).toBe('function');
    expect(typeof s.resume).toBe('function');
    expect(() => s.pause()).not.toThrow();
    expect(() => s.resume()).not.toThrow();
  });

  it('has ref() and unref() (libuv handle pattern)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = new (net.Socket as any)();
    expect(typeof s.ref).toBe('function');
    expect(typeof s.unref).toBe('function');
    expect(() => s.ref()).not.toThrow();
    expect(() => s.unref()).not.toThrow();
  });
});
