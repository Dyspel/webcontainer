/**
 * WebSocket client-mode in the `ws` builtin.
 *
 * Vite HMR clients (and any in-container code that does
 *   new WebSocket('ws://localhost:PORT/...')
 * ) need a client-shaped constructor that routes through
 * NetworkBridge.dispatchUpgrade. This pins the contract:
 *
 *   1. URL constructor returns a CONNECTING WebSocket.
 *   2. After the next microtask tick, fires 'open' if a server
 *      is registered for that port.
 *   3. send/recv ↔ peer pair works in both directions.
 *   4. External hosts (non-localhost) fire 'error' with code
 *      EPROTONOSUPPORT — same shape as tls.connect's no-relay
 *      branch.
 *   5. Unregistered local port → ECONNREFUSED 'error'.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createWsModule } from '../worker/builtins/ws.js';
import { getNetworkBridge } from '../worker/builtins/http.js';

interface ServerSidePeer {
  send: (data: string | Uint8Array) => void;
  close: () => void;
  onMessage: (cb: (data: string | Uint8Array) => void) => void;
  onClose: (cb: () => void) => void;
}

interface WSCtor {
  new (target: unknown, protocols?: string | string[]): {
    readyState: number;
    on(event: string, fn: (...args: unknown[]) => void): void;
    once(event: string, fn: (...args: unknown[]) => void): void;
    send(data: string | Uint8Array, cb?: (err?: Error) => void): void;
    close(): void;
  };
}

function makeClient(url: string, protocols?: string | string[]) {
  const mod = createWsModule() as { WebSocket: WSCtor };
  return new mod.WebSocket(url, protocols);
}

beforeEach(() => {
  // Fresh bridge state — earlier tests may have registered ports.
  const bridge = getNetworkBridge() as unknown as { reset?: () => void };
  bridge.reset?.();
});

describe('ws client-mode (in-container WebSocket(url))', () => {
  it('connects to a registered local upgrade handler and exchanges frames', async () => {
    const bridge = getNetworkBridge();
    let serverPeer: ServerSidePeer | null = null;
    bridge.registerUpgrade(7777, (_req, peer) => {
      serverPeer = peer as unknown as ServerSidePeer;
    });
    // Server ALSO has a regular handler so dispatch knows the port is "live".
    bridge.register(7777, async () => ({
      id: 'noop',
      status: 200,
      headers: {},
      body: new Uint8Array(),
    }));

    const ws = makeClient('ws://localhost:7777/');
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error('open timed out')), 500);
      ws.on('open', () => { clearTimeout(t); res(); });
      ws.on('error', (e) => { clearTimeout(t); rej(e as Error); });
    });

    // Server posts a frame; client's 'message' fires.
    const received: unknown[] = [];
    ws.on('message', (data) => { received.push(data); });
    serverPeer!.send('hello-from-server');
    await new Promise((res) => setTimeout(res, 20));
    expect(received.length).toBeGreaterThan(0);
    const first = received[0];
    expect(typeof first === 'string' ? first : first?.toString()).toContain('hello-from-server');

    // Client → server.
    let serverGot: string | null = null;
    serverPeer!.onMessage((data) => { serverGot = typeof data === 'string' ? data : new TextDecoder().decode(data); });
    ws.send('hello-from-client');
    await new Promise((res) => setTimeout(res, 20));
    expect(serverGot).toBe('hello-from-client');
  });

  it('external host: deferred error with code EPROTONOSUPPORT', async () => {
    const ws = makeClient('ws://example.com/');
    const err = await new Promise<{ code?: string; message: string }>((res, rej) => {
      const t = setTimeout(() => rej(new Error('error event timed out')), 500);
      ws.on('error', (e) => { clearTimeout(t); res(e as { code?: string; message: string }); });
      ws.on('open', () => { clearTimeout(t); rej(new Error('unexpected open against external host')); });
    });
    expect(err.code).toBe('EPROTONOSUPPORT');
    expect(err.message).toMatch(/external host/);
  });

  it('unregistered local port: deferred error with code ECONNREFUSED', async () => {
    const ws = makeClient('ws://127.0.0.1:9999/');
    const err = await new Promise<{ code?: string; message: string }>((res, rej) => {
      const t = setTimeout(() => rej(new Error('error event timed out')), 500);
      ws.on('error', (e) => { clearTimeout(t); res(e as { code?: string; message: string }); });
    });
    expect(err.code).toBe('ECONNREFUSED');
  });
});
