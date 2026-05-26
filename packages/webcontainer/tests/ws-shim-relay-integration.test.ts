/**
 * Phase 4 — full iframe-shim → SW relay → bridge.dispatchUpgrade →
 * registered onUpgrade-handler round-trip.
 *
 * Unlike `sw-bridge-ws-upgrade.test.ts` (which mocks the peer side),
 * this test wires REAL `ServiceWorkerBridge` (src/boot.ts) ↔ REAL
 * `NetworkBridge` (worker/builtins/http.ts) the same way
 * `webcontainer.ts:621` wires them in production. The Service Worker
 * is simulated by a `MessagePort`-shaped mock that delivers
 * iframe-side traffic into `swBridge.handleMessage` and captures the
 * outbound traffic the bridge posts back through the SW.
 *
 * What this proves end-to-end:
 *   - iframe `{type:'ws-open',...}` lands on the
 *     `bridge.registerUpgrade(port, handler)` server-side handler
 *     registered against `NetworkBridge`.
 *   - The server handler's `peer.send()` / `peer.close()` appear
 *     upstream as `ws-message` / `ws-close-server` on the SW port.
 *   - iframe `{type:'ws-send',...}` reaches the server handler's
 *     `peer.onMessage` callback (string + binary).
 *   - iframe `{type:'ws-close',...}` fires `peer.onClose` on the
 *     server side.
 *
 * A separate describe block exercises a Vite-shaped HMR fixture: the
 * server-side handler greets every fresh upgrade with the JSON
 * `{"type":"connected"}` frame that Vite's HMR client expects; the
 * iframe-side mock observes that frame as the first `ws-message`
 * after `ws-open-ack`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ServiceWorkerBridge } from '../src/boot.js';
import { NetworkBridge, type IncomingHttpRequest } from '../worker/builtins/http.js';

type PortEnvelope = Record<string, unknown> & { type: string };

/**
 * Wire a fresh `ServiceWorkerBridge` against a fresh `NetworkBridge`
 * using the same `onUpgrade(...) → dispatchUpgrade(...)` adapter
 * webcontainer.ts:621 uses in production.
 *
 * Returns:
 *   - `iframeSend(msg)`  — simulates "iframe → SW relay → mainPort";
 *     resolves after the next microtask so async dispatchUpgrade
 *     callbacks settle.
 *   - `inbox`           — array of envelopes posted back through the
 *     SW port toward the iframe (ack / message / close-server).
 *   - `network`         — the NetworkBridge to register server-side
 *     upgrade handlers against.
 */
function wireSwAdapter() {
  const network = new NetworkBridge();
  const sw = new ServiceWorkerBridge();
  const inbox: PortEnvelope[] = [];

  const port = {
    postMessage: vi.fn((msg: PortEnvelope) => { inbox.push(msg); }),
  };
  (sw as unknown as { port: typeof port }).port = port;

  sw.onUpgrade((req) => {
    const parsed = new URL(req.url);
    return network.dispatchUpgrade({
      id: req.wsId,
      method: 'GET',
      url: parsed.pathname + parsed.search,
      headers: req.headers,
      port: req.port,
    });
  });

  const deliver = (sw as unknown as {
    handleMessage: (data: unknown) => Promise<void>;
  }).handleMessage.bind(sw);

  const iframeSend = async (msg: PortEnvelope) => {
    await deliver(msg);
    // dispatchUpgrade queues the server handler via queueMicrotask;
    // yield one microtask + macrotask so the handler runs and any
    // ack-time peer.send calls land in `inbox` before assertions.
    await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 0));
  };

  return { network, sw, inbox, iframeSend };
}

const sampleOpen = (wsId: number, port: number): PortEnvelope => ({
  type: 'ws-open',
  wsId,
  url: `ws://localhost:${port}/`,
  port,
  protocols: null,
  headers: { host: `localhost:${port}` },
});

describe('Phase 4 — full iframe-shim → SW → bridge.dispatchUpgrade relay', () => {
  let env: ReturnType<typeof wireSwAdapter>;
  beforeEach(() => { env = wireSwAdapter(); });
  afterEach(() => {
    // Clean up the global bridge state we never touched, just in case.
    env.network.resetWithLog('test-teardown');
  });

  it('iframe ws-open lands on a registered NetworkBridge upgrade handler; ack posted after wiring', async () => {
    const serverSawReq: IncomingHttpRequest[] = [];
    const peerOpened = vi.fn();
    env.network.registerUpgrade(5173, (req, peer) => {
      serverSawReq.push(req);
      peer.onMessage(() => { /* receive-only here */ });
      peer.onClose(() => { /* close-only here */ });
      peerOpened();
    });

    await env.iframeSend(sampleOpen(11, 5173));

    expect(serverSawReq, 'server-side handler invoked').toHaveLength(1);
    expect(serverSawReq[0].id).toBe(11);
    expect(serverSawReq[0].port).toBe(5173);
    expect(peerOpened).toHaveBeenCalledOnce();

    // The first thing the iframe sees is the ack — proves bridge
    // wired peer callbacks before posting it. Any subsequent
    // server-originated frames would queue after the ack.
    expect(env.inbox[0]).toEqual({
      type: 'ws-open-ack',
      wsId: 11,
      protocol: '',
    });
  });

  it('server peer.send delivers ws-message upstream with isBinary flag (text + binary)', async () => {
    let serverPeer: { send: (d: string | Uint8Array) => void; close: () => void } | null = null;
    env.network.registerUpgrade(5173, (_req, peer) => { serverPeer = peer; });

    await env.iframeSend(sampleOpen(12, 5173));
    expect(serverPeer, 'server peer captured').not.toBeNull();
    env.inbox.length = 0; // drop the ack

    serverPeer!.send('text-from-server');
    serverPeer!.send(new Uint8Array([42, 7]));

    expect(env.inbox).toHaveLength(2);
    expect(env.inbox[0]).toEqual({
      type: 'ws-message',
      wsId: 12,
      data: 'text-from-server',
      isBinary: false,
    });
    expect(env.inbox[1]).toMatchObject({
      type: 'ws-message',
      wsId: 12,
      isBinary: true,
    });
    const bin = (env.inbox[1] as { data: Uint8Array }).data;
    expect(bin).toBeInstanceOf(Uint8Array);
    expect(Array.from(bin)).toEqual([42, 7]);
  });

  it('iframe ws-send delivers to server peer.onMessage (text + binary, both directions of the relay)', async () => {
    const got: Array<{ data: string | Uint8Array; isBinary: boolean }> = [];
    env.network.registerUpgrade(5173, (_req, peer) => {
      peer.onMessage((d) => { got.push({ data: d, isBinary: d instanceof Uint8Array }); });
    });

    await env.iframeSend(sampleOpen(13, 5173));
    env.inbox.length = 0;

    await env.iframeSend({ type: 'ws-send', wsId: 13, data: 'hello-server', isBinary: false });
    await env.iframeSend({ type: 'ws-send', wsId: 13, data: new Uint8Array([1, 2, 3]), isBinary: true });

    expect(got).toHaveLength(2);
    expect(got[0]).toEqual({ data: 'hello-server', isBinary: false });
    expect(got[1].isBinary).toBe(true);
    expect(got[1].data).toBeInstanceOf(Uint8Array);
    expect(Array.from(got[1].data as Uint8Array)).toEqual([1, 2, 3]);
  });

  it('server peer.close fires ws-close-server upstream and frees the wsId', async () => {
    let serverPeer: { send: (d: string | Uint8Array) => void; close: () => void } | null = null;
    env.network.registerUpgrade(5173, (_req, peer) => { serverPeer = peer; });

    await env.iframeSend(sampleOpen(14, 5173));
    env.inbox.length = 0;

    serverPeer!.close();
    // peer.close fires the other end's onClose via queueMicrotask
    // (worker/builtins/http.ts makePeerPair). Yield once.
    await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 0));

    expect(env.inbox).toEqual([
      { type: 'ws-close-server', wsId: 14, code: 1000, reason: '' },
    ]);
  });

  it('iframe ws-close fires server peer.onClose; subsequent ws-send for that wsId is dropped', async () => {
    const closed = vi.fn();
    let serverSent = 0;
    env.network.registerUpgrade(5173, (_req, peer) => {
      peer.onClose(closed);
      peer.onMessage(() => { serverSent++; });
    });

    await env.iframeSend(sampleOpen(15, 5173));
    env.inbox.length = 0;

    await env.iframeSend({ type: 'ws-close', wsId: 15 });
    expect(closed).toHaveBeenCalledOnce();

    // After close the server peer is detached from the wsPeers map;
    // a stray ws-send for the same wsId is a no-op.
    await env.iframeSend({ type: 'ws-send', wsId: 15, data: 'late', isBinary: false });
    expect(serverSent).toBe(0);
  });

  it('ws-open against a port with NO server handler refuses with 1011', async () => {
    // Nothing registered against port 9999.
    await env.iframeSend(sampleOpen(16, 9999));
    expect(env.inbox).toEqual([
      { type: 'ws-close-server', wsId: 16, code: 1011, reason: 'Upgrade declined' },
    ]);
  });
});

describe('Phase 4 — Vite-shaped HMR fixture relays through the shim', () => {
  it('server greets each upgrade with {"type":"connected"}; iframe observes it as a ws-message', async () => {
    const env = wireSwAdapter();

    // Vite's HMR ws server posts a JSON greeting frame to every new
    // client. Replicate that shape: as soon as the upgrade lands, the
    // server pushes the connected greeting through peer.send().
    env.network.registerUpgrade(5173, (_req, peer) => {
      peer.send(JSON.stringify({ type: 'connected' }));
    });

    await env.iframeSend(sampleOpen(21, 5173));

    // The first envelope is the ack; the second is the greeting.
    expect(env.inbox).toHaveLength(2);
    expect(env.inbox[0]).toMatchObject({ type: 'ws-open-ack', wsId: 21 });
    expect(env.inbox[1]).toMatchObject({
      type: 'ws-message',
      wsId: 21,
      isBinary: false,
    });
    const payload = (env.inbox[1] as { data: string }).data;
    expect(JSON.parse(payload)).toEqual({ type: 'connected' });
  });

  it('iframe responding to ping reaches the server (HMR client → server traffic survives the relay)', async () => {
    const env = wireSwAdapter();
    const clientFrames: Array<string> = [];
    env.network.registerUpgrade(5173, (_req, peer) => {
      peer.send(JSON.stringify({ type: 'connected' }));
      peer.onMessage((d) => { if (typeof d === 'string') clientFrames.push(d); });
    });

    await env.iframeSend(sampleOpen(22, 5173));

    // Vite HMR uses JSON envelopes; ping is { type: 'ping' }.
    await env.iframeSend({
      type: 'ws-send',
      wsId: 22,
      data: JSON.stringify({ type: 'ping' }),
      isBinary: false,
    });

    expect(clientFrames).toEqual([JSON.stringify({ type: 'ping' })]);
  });
});
