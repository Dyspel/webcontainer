/**
 * P4: binary-frame round-trip through `WsSocketAdapter`.
 *
 * The existing ws-socket-adapter.test.ts exercises the text-frame
 * happy path. This file adds the cases that matter when a guest dev
 * server (Vite HMR is the load-bearing example) ships non-text
 * payloads — binary diffs, source-map bytes, large WS messages that
 * cross the 16-bit length boundary, and proper close-frame
 * propagation back through the bridge peer.
 *
 * Run: `npx vitest run tests/ws-binary-roundtrip.test.ts`
 */
import { describe, it, expect } from 'vitest';
import { WsSocketAdapter, type BridgePeer } from '../worker/builtins/ws-socket-adapter.js';
import { encodeFrame, FrameDecoder, OP } from '../worker/builtins/ws-frame.js';

/**
 * In-memory peer that records every send + lets the test simulate
 * inbound messages and the peer closing on its own (browser tab
 * navigated away, kernel teardown, etc.).
 */
function mockPeer(): {
  peer: BridgePeer;
  sentBytes: Uint8Array[];
  sentStrings: string[];
  fireMessage: (d: string | Uint8Array) => void;
  fireClose: () => void;
  closeCalls: number;
} {
  let onMsg: ((d: string | Uint8Array) => void) | null = null;
  let onClose: (() => void) | null = null;
  const sentBytes: Uint8Array[] = [];
  const sentStrings: string[] = [];
  let closeCalls = 0;
  const peer: BridgePeer = {
    send: (d) => {
      if (typeof d === 'string') sentStrings.push(d);
      else sentBytes.push(d);
    },
    close: () => {
      closeCalls++;
      onClose?.();
    },
    onMessage: (cb) => { onMsg = cb; },
    onClose: (cb) => { onClose = cb; },
  };
  return {
    peer,
    sentBytes,
    sentStrings,
    fireMessage: (d) => onMsg?.(d),
    fireClose: () => onClose?.(),
    get closeCalls() { return closeCalls; },
  } as unknown as ReturnType<typeof mockPeer>;
}

/** Skip the HTTP 101 envelope so the adapter is in `ws` frame state. */
function handshake(sock: WsSocketAdapter): void {
  sock.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
}

describe('WsSocketAdapter — binary + close propagation', () => {
  it('relays a small unmasked BIN frame to the peer as Uint8Array (not string)', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    handshake(sock);

    const payload = new Uint8Array([0x00, 0x7f, 0x80, 0xff, 0x42]);
    sock.write(encodeFrame(payload, OP.BIN, /* mask */ false));

    expect(m.sentStrings).toHaveLength(0);
    expect(m.sentBytes).toHaveLength(1);
    expect(Array.from(m.sentBytes[0])).toEqual(Array.from(payload));
  });

  it('preserves all 256 byte values (no UTF-8 corruption)', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    handshake(sock);

    const payload = new Uint8Array(256);
    for (let i = 0; i < 256; i++) payload[i] = i;
    sock.write(encodeFrame(payload, OP.BIN, false));

    expect(m.sentBytes).toHaveLength(1);
    expect(Array.from(m.sentBytes[0])).toEqual(Array.from(payload));
  });

  it('decodes a large binary frame that crosses the 16-bit length boundary', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    handshake(sock);

    // 75 KB — forces the 8-byte length encoding path in ws-frame.ts.
    const size = 75 * 1024;
    const payload = new Uint8Array(size);
    for (let i = 0; i < size; i++) payload[i] = (i * 31) & 0xff;
    sock.write(encodeFrame(payload, OP.BIN, false));

    expect(m.sentBytes).toHaveLength(1);
    expect(m.sentBytes[0].length).toBe(size);
    // Spot-check the deterministic bytes rather than the whole buffer.
    expect(m.sentBytes[0][0]).toBe(payload[0]);
    expect(m.sentBytes[0][12345]).toBe(payload[12345]);
    expect(m.sentBytes[0][size - 1]).toBe(payload[size - 1]);
  });

  it('handles an empty-payload BIN frame without emitting spurious data', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    handshake(sock);

    sock.write(encodeFrame(new Uint8Array(0), OP.BIN, false));

    expect(m.sentBytes).toHaveLength(1);
    expect(m.sentBytes[0].length).toBe(0);
  });

  it('parses a BIN+TEXT pair coalesced in a single write call', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    handshake(sock);

    const bin = encodeFrame(new Uint8Array([0xde, 0xad, 0xbe, 0xef]), OP.BIN, false);
    const txt = encodeFrame(new TextEncoder().encode('after'), OP.TEXT, false);
    const merged = new Uint8Array(bin.length + txt.length);
    merged.set(bin, 0);
    merged.set(txt, bin.length);
    sock.write(merged);

    expect(m.sentBytes).toHaveLength(1);
    expect(Array.from(m.sentBytes[0])).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(m.sentStrings).toEqual(['after']);
  });

  it('CLOSE frame from server-side ws() calls peer.close() and emits close', async () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    handshake(sock);

    let closed = false;
    sock.on('close', () => { closed = true; });
    sock.write(encodeFrame(new Uint8Array(0), OP.CLOSE, false));
    await new Promise<void>((r) => queueMicrotask(r)); // delivery is a microtask later, not inside send()

    expect(m.closeCalls).toBe(1);
    expect(closed).toBe(true);
  });

  it('PING returns a PONG echoing the payload (mirrors RFC 6455 §5.5.2)', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    handshake(sock);

    const emitted: Uint8Array[] = [];
    sock.on('data', (chunk: Uint8Array) => emitted.push(new Uint8Array(chunk)));

    const pingPayload = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);
    sock.write(encodeFrame(pingPayload, OP.PING, false));

    expect(emitted).toHaveLength(1);
    const dec = new FrameDecoder();
    dec.feed(emitted[0]);
    const [frame] = [...dec.take()];
    expect(frame.opcode).toBe(OP.PONG);
    expect(Array.from(frame.payload)).toEqual(Array.from(pingPayload));
  });

  it('peer-initiated close propagates the close event to socket listeners', async () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);

    let closed = false;
    sock.on('close', () => { closed = true; });
    m.fireClose();
    await new Promise<void>((r) => queueMicrotask(r)); // delivery is a microtask later, not inside send()

    expect(closed).toBe(true);
    // `destroyed` flips on close so node-http's keep-alive logic
    // doesn't try to reuse the socket.
    expect(sock.destroyed).toBe(true);
  });
});
