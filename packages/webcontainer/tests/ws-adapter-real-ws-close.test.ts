/**
 * The real `ws` server over a WsSocketAdapter: when the browser side goes
 * away, the server-side WebSocket closes cleanly. ws's close handler reads
 * the socket's `_readableState` (as on a net.Socket); the adapter had none,
 * so it threw "Cannot read properties of undefined (reading 'endEmitted')"
 * and the server never marked the client closed. Found by the Vite stress
 * run (scripts/stress): two page errors per run, one per closed socket.
 */
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { WsSocketAdapter, type BridgePeer } from '../worker/builtins/ws-socket-adapter.js';

function peerPair(): { server: BridgePeer; closeFromBrowser: () => void } {
  let onClose: (() => void) | null = null;
  const server: BridgePeer = {
    send: () => {},
    close: () => { const f = onClose; onClose = null; f?.(); },
    onMessage: () => {},
    onClose: (cb) => { onClose = cb; },
  };
  return { server, closeFromBrowser: () => { const f = onClose; onClose = null; f?.(); } };
}

const upgradeReq = () => ({
  method: 'GET',
  url: '/',
  headers: {
    host: 'localhost:5173',
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  },
});

describe('real ws server over WsSocketAdapter', () => {
  it('closes cleanly when the browser side goes away', async () => {
    const wss = new WebSocketServer({ noServer: true });
    const { server, closeFromBrowser } = peerPair();
    const sock = new WsSocketAdapter(server);
    const ws = await new Promise<import('ws').WebSocket>((resolve) =>
      wss.handleUpgrade(upgradeReq() as never, sock as never, Buffer.alloc(0), resolve));
    expect(wss.clients.size).toBe(1);
    expect(ws.bufferedAmount).toBe(0);

    const errors: unknown[] = [];
    const onUncaught = (e: unknown) => errors.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
      closeFromBrowser();
      const code = await Promise.race([closed, new Promise<string>((r) => setTimeout(() => r('timeout'), 3000))]);
      expect(errors).toEqual([]);
      expect(code).toBe(1006);              // abnormal closure: no close frame, as in Node
      expect(ws.readyState).toBe(ws.CLOSED);
      expect(wss.clients.size).toBe(0);
    } finally {
      process.off('uncaughtException', onUncaught);
      wss.close();
    }
  });
});
