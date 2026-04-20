/**
 * Minimal RFC 6455 WebSocket framing for the in-container upgrade
 * bridge. Enough for the `ws` npm library's internals to read /
 * write frames through a Node-socket-shaped adapter on top of our
 * peer pair.
 *
 * Supports: FIN=1 single-frame messages, text (opcode 0x1), binary
 * (0x2), close (0x8), ping (0x9), pong (0xA). Payload length
 * extensions (126, 127). Client→server masking.
 *
 * Does NOT support: fragmented messages (FIN=0 + continuation 0x0)
 * or any of the extension/reserved bits. Vite's HMR traffic is all
 * single small JSON frames, so this is enough; if anything more
 * complex is needed later, the decoder's buffering can grow.
 */

/** Opcodes we care about. */
export const OP = {
  CONT: 0x0,
  TEXT: 0x1,
  BIN: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xA,
} as const;

export interface WsFrame {
  fin: boolean;
  opcode: number;
  payload: Uint8Array;
}

/**
 * Encode a single text/binary frame. `mask` determines whether to
 * emit a client-side (masked) frame or a server-side (unmasked) one.
 */
export function encodeFrame(payload: Uint8Array, opcode: number, mask: boolean): Uint8Array {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  if (mask) headerLen += 4;

  const out = new Uint8Array(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f); // FIN=1 + opcode
  if (len <= 125) {
    out[1] = (mask ? 0x80 : 0) | len;
  } else if (len <= 0xffff) {
    out[1] = (mask ? 0x80 : 0) | 126;
    out[2] = (len >> 8) & 0xff;
    out[3] = len & 0xff;
  } else {
    out[1] = (mask ? 0x80 : 0) | 127;
    // 64-bit big-endian. Top four bytes stay 0 — payloads over
    // 2^32 aren't a real use case for HMR chatter.
    for (let i = 0; i < 4; i++) out[2 + i] = 0;
    let n = len;
    for (let i = 7; i >= 4; i--) {
      out[2 + i] = n & 0xff;
      n = Math.floor(n / 256);
    }
  }

  const maskOffset = headerLen - (mask ? 4 : 0) - 0;
  if (mask) {
    // Use a fixed zero mask so the plain payload is visible. Vite's
    // ws library accepts any valid mask — zero is legal and makes
    // the wire format easy to read in traces.
    const maskKey = new Uint8Array(4);
    out[maskOffset] = maskKey[0];
    out[maskOffset + 1] = maskKey[1];
    out[maskOffset + 2] = maskKey[2];
    out[maskOffset + 3] = maskKey[3];
    for (let i = 0; i < len; i++) {
      out[headerLen + i] = payload[i] ^ maskKey[i & 3];
    }
  } else {
    out.set(payload, headerLen);
  }
  return out;
}

/**
 * Streaming decoder. Feed bytes in as they arrive; complete frames
 * drop out of `take()`. Partial data is buffered until the next
 * feed(). Usage:
 *
 *   const d = new FrameDecoder();
 *   d.feed(chunk);
 *   for (const frame of d.take()) { … }
 */
export class FrameDecoder {
  private buf: Uint8Array = new Uint8Array(0);

  feed(chunk: Uint8Array): void {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
  }

  *take(): Generator<WsFrame> {
    while (true) {
      const next = this.decodeOne();
      if (!next) break;
      yield next;
    }
  }

  private decodeOne(): WsFrame | null {
    if (this.buf.length < 2) return null;
    const b0 = this.buf[0];
    const b1 = this.buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let lenField = b1 & 0x7f;
    let offset = 2;
    let payloadLen = lenField;

    if (lenField === 126) {
      if (this.buf.length < offset + 2) return null;
      payloadLen = (this.buf[offset] << 8) | this.buf[offset + 1];
      offset += 2;
    } else if (lenField === 127) {
      if (this.buf.length < offset + 8) return null;
      // Top four bytes must be zero for practical payload sizes;
      // decode only the low 32 bits.
      payloadLen = 0;
      for (let i = 4; i < 8; i++) payloadLen = payloadLen * 256 + this.buf[offset + i];
      offset += 8;
    }

    let maskKey: Uint8Array | null = null;
    if (masked) {
      if (this.buf.length < offset + 4) return null;
      maskKey = this.buf.slice(offset, offset + 4);
      offset += 4;
    }

    if (this.buf.length < offset + payloadLen) return null;

    const rawPayload = this.buf.slice(offset, offset + payloadLen);
    const payload = new Uint8Array(payloadLen);
    if (maskKey) {
      for (let i = 0; i < payloadLen; i++) payload[i] = rawPayload[i] ^ maskKey[i & 3];
    } else {
      payload.set(rawPayload);
    }

    this.buf = this.buf.slice(offset + payloadLen);
    return { fin, opcode, payload };
  }
}
