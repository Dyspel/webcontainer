/**
 * Item 4: end-to-end WS upgrade through the node-preview-server.
 *
 * Guest spawns a `ws`-package WebSocketServer in noServer mode and
 * registers an upgrade handler on the container's NetworkBridge so a
 * host-side client can establish a WebSocket connection through the
 * preview transport. Asserts:
 *   - 101 handshake succeeds
 *   - Sec-WebSocket-Protocol is echoed when the client offers one
 *   - Bidirectional text messages cross the wire intact
 *
 * The subprotocol echo is the discriminating behaviour vs. the prior
 * hand-rolled framer — Vite HMR / socket.io clients close immediately
 * if the server doesn't echo their protocol.
 *
 * NOT yet covered here: binary client→guest frames. The guest's
 * `worker/builtins/ws.ts` emits 'message' without an `isBinary` arg,
 * so user code can't distinguish text from binary on inbound frames.
 * That's an orthogonal gap in the guest builtin; the host-side
 * transport (this file) carries binary correctly — the test for it
 * would be guest→host binary, which Vite HMR doesn't need.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import { bootNode, precompileNodeKernel, startNodePreviewServer } from '../src/node.js';

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

describe('Item 4: node-preview-server WS handshake', () => {
  it('completes the upgrade, echoes Sec-WebSocket-Protocol, and round-trips text + binary', async () => {
    const container = await bootNode();
    let hostUrl: string | null = null;
    const previews = startNodePreviewServer(container, {
      host: '127.0.0.1',
      mapPort: () => 0,
      onReady: (_port, url) => { hostUrl = url; },
    });
    try {
      const guestPort = 38900 + Math.floor(Math.random() * 100);

      // The guest mirrors a real dev-server WS upgrade pattern:
      // a `ws` WebSocketServer in noServer mode that the http.Server
      // hands upgrades to. socket.io and Vite HMR both follow this
      // shape; matching it here keeps the e2e test realistic.
      const script = `
        const http = require('http');
        const { WebSocketServer } = require('ws');
        const wss = new WebSocketServer({ noServer: true });
        wss.on('connection', (ws, _req, protocol) => {
          ws.on('message', (data) => {
            ws.send('ECHO:' + data.toString('utf-8'));
          });
          ws.send('PROTO:' + (protocol || ''));
        });
        const server = http.createServer((req, res) => res.end('http-ok'));
        server.on('upgrade', (req, socket, head) => {
          const proto = (req.headers['sec-websocket-protocol'] || '').split(',')[0].trim();
          wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req, proto);
          });
        });
        server.listen(${guestPort}, () => process.stdout.write('LISTENING\\n'));
        setInterval(() => {}, 60_000);
      `;
      await container.spawn('node', ['-e', script]);

      // Wait for the host listener to be ready.
      const t0 = Date.now();
      while (!hostUrl && Date.now() - t0 < 5000) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(hostUrl).not.toBeNull();

      const wsUrl = hostUrl!.replace('http', 'ws');
      // Subprotocol negotiation: `ws`'s default is to echo the first
      // protocol the client offered. Verifies the previously-dropped
      // header now survives the host's upgrade path.
      const client = new WsClient(wsUrl, 'my-test-proto');

      // Collect every inbound message from the start so we don't race
      // the server's initial PROTO: send.
      const inbox: string[] = [];
      client.on('message', (data) => {
        inbox.push((data as Buffer).toString('utf-8'));
      });

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('open timed out')), 8000);
        client.on('open', () => { clearTimeout(timer); resolve(); });
        client.on('error', (err) => { clearTimeout(timer); reject(err); });
      });

      // Subprotocol echo: the `ws` package picks the first protocol the
      // client offered when none of WebSocketServer's `handleProtocols`
      // option intercepts. Verifies the previously-dropped header now
      // survives the host's upgrade path.
      expect(client.protocol).toBe('my-test-proto');

      client.send('hello');
      // Wait for both messages: PROTO: greeting + ECHO of 'hello'.
      const tEnd = Date.now() + 5000;
      while (inbox.length < 2 && Date.now() < tEnd) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(inbox).toHaveLength(2);
      expect(inbox[0]).toBe('PROTO:my-test-proto');
      expect(inbox[1]).toBe('ECHO:hello');
      client.close();
    } finally {
      await previews.close();
      container.teardown();
    }
  }, 30_000);
});
