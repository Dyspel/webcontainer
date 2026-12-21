/**
 * WebSocket upgrades reach a container server with the handshake headers a
 * real browser sends. Vite's bundled `ws` library checks them: it takes only
 * the `vite-hmr` / `vite-ping` subprotocols, and a key that is not 16 bytes
 * in base64 gets a 400. A preview page's socket carried neither, so Vite never
 * took the connection and an open preview got no hot updates.
 */
import { describe, expect, test } from 'vitest';
import { NetworkBridge, createHttpModule } from '../worker/builtins/http.js';
import { upgradeRequestHeaders } from '../src/ws-upgrade.js';

const WS_KEY = /^[+/0-9A-Za-z]{22}==$/;

function upgrade(headers: Record<string, string>): Promise<Record<string, string>> {
  const bridge = new NetworkBridge();
  return new Promise((resolve) => {
    bridge.registerUpgrade(4100, (req) => resolve({ ...req.headers }));
    expect(bridge.dispatchUpgrade({ id: 1, method: 'GET', url: '/?token=t', headers, port: 4100 })).not.toBeNull();
  });
}

describe('WebSocket upgrade headers', () => {
  test('a bare request gets upgrade, connection, version 13 and a valid key', async () => {
    const h = await upgrade({ host: 'localhost:4100' });
    expect(h.upgrade).toBe('websocket');
    expect(h.connection).toBe('Upgrade');
    expect(h['sec-websocket-version']).toBe('13');
    expect(h['sec-websocket-key']).toMatch(WS_KEY);
    expect(atob(h['sec-websocket-key'])).toHaveLength(16);
  });

  test('an invalid key is replaced and a valid one kept', async () => {
    const bad = await upgrade({ 'sec-websocket-key': 'd2ViY29udGFpbmVyLWNsaWVudA==' });
    expect(bad['sec-websocket-key']).toMatch(WS_KEY);
    const good = await upgrade({ 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' });
    expect(good['Sec-WebSocket-Key']).toBe('dGhlIHNhbXBsZSBub25jZQ==');
    expect(Object.keys(good).filter((k) => k.toLowerCase() === 'sec-websocket-key')).toHaveLength(1);
  });

  test("a preview page's socket carries its subprotocols and the server's own host", () => {
    const req = { wsId: 1, url: 'ws://app.example.com/?token=t', port: 5173, headers: { host: 'app.example.com' } };
    expect(upgradeRequestHeaders({ ...req, protocols: 'vite-hmr' })).toEqual({ host: 'localhost:5173', 'sec-websocket-protocol': 'vite-hmr' });
    expect(upgradeRequestHeaders({ ...req, protocols: ['a', 'b'] })['sec-websocket-protocol']).toBe('a, b');
    expect(upgradeRequestHeaders({ ...req, protocols: null })).toEqual({ host: 'localhost:5173' });
  });

  test("an upgrade request's req.socket is the socket the handler gets, as in Node", async () => {
    const bridge = new NetworkBridge();
    const http = createHttpModule({ addHandle() {}, removeHandle() {}, getCwd: () => '/', getBridge: () => bridge } as never);
    const server = http.createServer(() => {}) as unknown as { on(e: string, f: (...a: unknown[]) => void): void; listen(p: number): void; close(): void };
    const seen = new Promise<boolean>((resolve) => server.on('upgrade', (req, socket) => resolve((req as { socket: unknown }).socket === socket && typeof (socket as { on?: unknown }).on === 'function')));
    server.listen(4101);
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.dispatchUpgrade({ id: 2, method: 'GET', url: '/_next/webpack-hmr', headers: {}, port: 4101 })).not.toBeNull();
    expect(await seen).toBe(true);
    server.close();
  });
});
