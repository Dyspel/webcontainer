/**
 * Round-trip tests for the minimal RFC 6455 frame codec that backs
 * the HTTP upgrade → Socket adapter.
 */
import { describe, it, expect } from 'vitest';
import { encodeFrame, FrameDecoder, OP } from '../worker/builtins/ws-frame.js';

describe('ws-frame — round trip', () => {
  it('encodes and decodes a short unmasked text frame', () => {
    const payload = new TextEncoder().encode('hello');
    const bytes = encodeFrame(payload, OP.TEXT, /* mask */ false);
    const dec = new FrameDecoder();
    dec.feed(bytes);
    const frames = [...dec.take()];
    expect(frames).toHaveLength(1);
    expect(frames[0].fin).toBe(true);
    expect(frames[0].opcode).toBe(OP.TEXT);
    expect(new TextDecoder().decode(frames[0].payload)).toBe('hello');
  });

  it('encodes and decodes a masked text frame', () => {
    const payload = new TextEncoder().encode('hi from client');
    const bytes = encodeFrame(payload, OP.TEXT, /* mask */ true);
    // Masked frames set bit 0x80 in byte 1.
    expect(bytes[1] & 0x80).toBe(0x80);
    const dec = new FrameDecoder();
    dec.feed(bytes);
    const [f] = [...dec.take()];
    expect(new TextDecoder().decode(f.payload)).toBe('hi from client');
  });

  it('handles mid-range payloads (126-byte length extension)', () => {
    const n = 200;
    const payload = new Uint8Array(n);
    for (let i = 0; i < n; i++) payload[i] = i & 0xff;
    const bytes = encodeFrame(payload, OP.BIN, false);
    // Length field should be 126 followed by 2-byte big-endian length.
    expect(bytes[1] & 0x7f).toBe(126);
    const dec = new FrameDecoder();
    dec.feed(bytes);
    const [f] = [...dec.take()];
    expect(f.payload).toEqual(payload);
  });

  it('handles large payloads (127-byte length extension)', () => {
    const n = 70_000;
    const payload = new Uint8Array(n);
    for (let i = 0; i < n; i++) payload[i] = i & 0xff;
    const bytes = encodeFrame(payload, OP.BIN, false);
    expect(bytes[1] & 0x7f).toBe(127);
    const dec = new FrameDecoder();
    dec.feed(bytes);
    const [f] = [...dec.take()];
    expect(f.payload.length).toBe(n);
    // Spot-check content rather than deep-equaling 70k bytes
    expect(f.payload[0]).toBe(0);
    expect(f.payload[n - 1]).toBe(payload[n - 1]);
  });

  it('decodes a stream delivered in fragmented chunks', () => {
    const a = encodeFrame(new TextEncoder().encode('one'), OP.TEXT, false);
    const b = encodeFrame(new TextEncoder().encode('two'), OP.TEXT, false);
    const combined = new Uint8Array(a.length + b.length);
    combined.set(a, 0);
    combined.set(b, a.length);

    const dec = new FrameDecoder();
    // Split in the middle of frame b so the decoder has to buffer.
    const split = a.length + Math.floor(b.length / 2);
    dec.feed(combined.slice(0, split));
    let frames = [...dec.take()];
    expect(frames).toHaveLength(1);
    expect(new TextDecoder().decode(frames[0].payload)).toBe('one');

    dec.feed(combined.slice(split));
    frames = [...dec.take()];
    expect(frames).toHaveLength(1);
    expect(new TextDecoder().decode(frames[0].payload)).toBe('two');
  });

  it('passes close/ping/pong opcodes through', () => {
    for (const op of [OP.CLOSE, OP.PING, OP.PONG]) {
      const bytes = encodeFrame(new Uint8Array([0x03, 0xe8]), op, false);
      const dec = new FrameDecoder();
      dec.feed(bytes);
      const [f] = [...dec.take()];
      expect(f.opcode).toBe(op);
    }
  });
});
