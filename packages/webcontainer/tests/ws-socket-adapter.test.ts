/**
 * Socket-adapter test. Simulates what Vite's ws library does:
 *   1. Take a Socket-shaped object.
 *   2. Write an HTTP/1.1 101 response to it (absorbed by the adapter).
 *   3. Write WS frames (text messages) to it.
 *   4. Listen on .on('data') for incoming frames.
 *
 * The adapter's paired peer is driven by the "browser-side" of the
 * test, so we can assert that both directions round-trip cleanly.
 */
import { describe, it, expect } from 'vitest';
import { WsSocketAdapter, type BridgePeer } from '../worker/builtins/ws-socket-adapter.js';
import { encodeFrame, FrameDecoder, OP } from '../worker/builtins/ws-frame.js';

/** In-memory peer mirroring NetworkBridge.dispatchUpgrade's shape. */
function mockPeer(): { peer: BridgePeer; sent: string[]; fireMessage: (s: string) => void; fireClose: () => void } {
  let onMsg: ((d: string | Uint8Array) => void) | null = null;
  let onClose: (() => void) | null = null;
  const sent: string[] = [];
  const peer: BridgePeer = {
    send: (d) => {
      sent.push(typeof d === 'string' ? d : new TextDecoder().decode(d));
    },
    close: () => { onClose?.(); },
    onMessage: (cb) => { onMsg = cb; },
    onClose: (cb) => { onClose = cb; },
  };
  return {
    peer,
    sent,
    fireMessage: (s) => onMsg?.(s),
    fireClose: () => onClose?.(),
  };
}

describe('ws-socket-adapter', () => {
  it('absorbs the HTTP 101 envelope and routes subsequent frames to the peer', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);

    // ws writes the HTTP 101 first.
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: dummy\r\n\r\n'
    );

    // Then an unmasked text frame with 'hello'.
    const frame = encodeFrame(new TextEncoder().encode('hello'), OP.TEXT, false);
    sock.write(frame);

    expect(m.sent).toEqual(['hello']);
  });

  it('emits a data event with a masked frame when the peer sends', async () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);

    // Transition to ws state by writing the envelope.
    sock.write('HTTP/1.1 101\r\n\r\n');

    const received: Buffer[] = [];
    sock.on('data', (chunk: Buffer) => received.push(chunk));

    // Simulate the browser peer sending a message.
    m.fireMessage('pong-me');
    await new Promise<void>((r) => queueMicrotask(r)); // delivery is a microtask later, not inside send()

    // Decode the bytes that reached ws's listener — expect a masked
    // text frame carrying 'pong-me'.
    expect(received).toHaveLength(1);
    const dec = new FrameDecoder();
    dec.feed(new Uint8Array(received[0]));
    const [frame] = [...dec.take()];
    expect(frame.opcode).toBe(OP.TEXT);
    expect(new TextDecoder().decode(frame.payload)).toBe('pong-me');
  });

  it('splits the HTTP envelope across two writes and still aligns on CRLF+CRLF', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);

    sock.write('HTTP/1.1 101\r\nUpgrade: webso');
    sock.write('cket\r\nConnection: Upgrade\r\n\r\n');
    sock.write(encodeFrame(new TextEncoder().encode('hi'), OP.TEXT, false));

    expect(m.sent).toEqual(['hi']);
  });

  it('responds to a PING frame with a PONG on the data event', () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    sock.write('HTTP/1.1 101\r\n\r\n');

    const emitted: Buffer[] = [];
    sock.on('data', (chunk: Buffer) => emitted.push(chunk));

    sock.write(encodeFrame(new Uint8Array([1, 2, 3]), OP.PING, false));

    expect(emitted).toHaveLength(1);
    const dec = new FrameDecoder();
    dec.feed(new Uint8Array(emitted[0]));
    const [frame] = [...dec.take()];
    expect(frame.opcode).toBe(OP.PONG);
    expect(Array.from(frame.payload)).toEqual([1, 2, 3]);
  });

  it('relays close + destroy events from the peer', async () => {
    const m = mockPeer();
    const sock = new WsSocketAdapter(m.peer);
    let closed = false;
    sock.on('close', () => { closed = true; });
    m.fireClose();
    await new Promise<void>((r) => queueMicrotask(r)); // delivery is a microtask later, not inside send()
    expect(closed).toBe(true);
  });
});
