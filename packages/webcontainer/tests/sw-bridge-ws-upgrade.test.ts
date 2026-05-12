/**
 * ServiceWorkerBridge WebSocket-upgrade routing.
 *
 * Tests the main-thread side of the iframe-side WS shim flow:
 *   shim → SW → mainPort → bridge.handleMessage → upgradeHandler
 *
 * Specifically asserts that:
 *   1. `ws-open` invokes the registered upgrade handler with the
 *      shimmed request shape, and that the bridge posts a
 *      `ws-open-ack` after wiring peer callbacks (NOT before — the
 *      iframe relies on ack ordering to know when it may receive).
 *   2. `ws-send` (string + binary) reaches the paired peer.send().
 *   3. Server-originated frames via peer.onMessage(...) post back as
 *      `ws-message` on the bridge port with the correct isBinary flag.
 *   4. `ws-close` from the iframe closes the peer; peer.onClose
 *      callback posts `ws-close-server` and frees the wsId.
 *   5. A handler that returns null closes the iframe-side socket
 *      with code 1011 (the iframe shim treats this as a refused
 *      upgrade).
 */
import { describe, it, expect, vi } from 'vitest';
import { ServiceWorkerBridge, type UpgradePeer, type UpgradeRequest } from '../src/boot.js';

/**
 * Construct a bridge with a mock port pre-wired. Skips `init()` (which
 * needs `navigator.serviceWorker`) by reaching into private state
 * directly — the public API doesn't expose the constructor wiring.
 */
function bridgeWithMockPort(): {
  bridge: ServiceWorkerBridge;
  port: { postMessage: ReturnType<typeof vi.fn>; sent: unknown[] };
  deliver: (msg: unknown) => Promise<void>;
} {
  const bridge = new ServiceWorkerBridge();
  const sent: unknown[] = [];
  const port = {
    postMessage: vi.fn((msg: unknown) => { sent.push(msg); }),
    sent,
  };
  // Inject mock port; bypass init().
  (bridge as unknown as { port: typeof port }).port = port;
  // handleMessage is private — reach it as well so we can drive it
  // synchronously per test step.
  const handle = (bridge as unknown as {
    handleMessage: (data: unknown) => Promise<void>;
  }).handleMessage.bind(bridge);
  return { bridge, port, deliver: handle };
}

function makeMockPeer(): UpgradePeer & {
  sent: Array<string | Uint8Array>;
  closed: boolean;
  emit(data: string | Uint8Array): void;
  emitClose(): void;
} {
  let onMsg: ((d: string | Uint8Array) => void) | null = null;
  let onCls: (() => void) | null = null;
  const sent: Array<string | Uint8Array> = [];
  return {
    send(d) { sent.push(d); },
    close() { this.closed = true; if (onCls) onCls(); },
    onMessage(cb) { onMsg = cb; },
    onClose(cb) { onCls = cb; },
    emit(data) { if (onMsg) onMsg(data); },
    emitClose() { if (onCls) onCls(); },
    sent,
    closed: false,
  };
}

const sampleReq: UpgradeRequest = {
  wsId: 7,
  url: 'ws://localhost:5173/',
  port: 5173,
  protocols: null,
  headers: { host: 'localhost:5173' },
};

describe('ServiceWorkerBridge — WebSocket upgrade routing', () => {
  it('ws-open invokes upgrade handler and posts ws-open-ack after wiring', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    const peer = makeMockPeer();
    const handler = vi.fn(() => peer);
    bridge.onUpgrade(handler);

    await deliver({ type: 'ws-open', ...sampleReq });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0]).toEqual(expect.objectContaining({
      wsId: 7,
      port: 5173,
    }));
    // Exactly one outbound message — the ack.
    expect(port.sent).toEqual([
      { type: 'ws-open-ack', wsId: 7, protocol: '' },
    ]);
  });

  it('ws-send routes string and binary payloads to peer.send', async () => {
    const { bridge, deliver } = bridgeWithMockPort();
    const peer = makeMockPeer();
    bridge.onUpgrade(() => peer);
    await deliver({ type: 'ws-open', ...sampleReq });

    await deliver({ type: 'ws-send', wsId: 7, data: 'hello', isBinary: false });
    await deliver({ type: 'ws-send', wsId: 7, data: new Uint8Array([1, 2, 3]), isBinary: true });

    expect(peer.sent).toHaveLength(2);
    expect(peer.sent[0]).toBe('hello');
    expect(peer.sent[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(peer.sent[1] as Uint8Array)).toEqual([1, 2, 3]);
  });

  it('peer-originated frames post back as ws-message with isBinary flag', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    const peer = makeMockPeer();
    bridge.onUpgrade(() => peer);
    await deliver({ type: 'ws-open', ...sampleReq });
    port.sent.length = 0; // clear the ack so we only inspect message traffic

    peer.emit('text-frame');
    peer.emit(new Uint8Array([9, 9]));

    expect(port.sent).toHaveLength(2);
    expect(port.sent[0]).toEqual({
      type: 'ws-message',
      wsId: 7,
      data: 'text-frame',
      isBinary: false,
    });
    expect(port.sent[1]).toMatchObject({
      type: 'ws-message',
      wsId: 7,
      isBinary: true,
    });
    expect((port.sent[1] as { data: Uint8Array }).data).toBeInstanceOf(Uint8Array);
  });

  it('ws-close from iframe closes peer and frees wsId', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    const peer = makeMockPeer();
    bridge.onUpgrade(() => peer);
    await deliver({ type: 'ws-open', ...sampleReq });
    port.sent.length = 0;

    await deliver({ type: 'ws-close', wsId: 7 });
    expect(peer.closed).toBe(true);

    // After close, further ws-send for this wsId is a no-op.
    await deliver({ type: 'ws-send', wsId: 7, data: 'late', isBinary: false });
    expect(peer.sent).not.toContain('late');
  });

  it('peer-originated close posts ws-close-server upstream', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    const peer = makeMockPeer();
    bridge.onUpgrade(() => peer);
    await deliver({ type: 'ws-open', ...sampleReq });
    port.sent.length = 0;

    peer.emitClose();
    expect(port.sent).toEqual([
      { type: 'ws-close-server', wsId: 7, code: 1000, reason: '' },
    ]);
  });

  it('handler returning null refuses with code 1011', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    bridge.onUpgrade(() => null);

    await deliver({ type: 'ws-open', ...sampleReq });
    expect(port.sent).toEqual([
      { type: 'ws-close-server', wsId: 7, code: 1011, reason: 'Upgrade declined' },
    ]);
  });

  it('ws-open with no registered handler also refuses with 1011', async () => {
    const { port, deliver } = bridgeWithMockPort();
    // No onUpgrade() call.
    await deliver({ type: 'ws-open', ...sampleReq });
    expect(port.sent).toEqual([
      { type: 'ws-close-server', wsId: 7, code: 1011, reason: 'No upgrade handler' },
    ]);
  });
});
