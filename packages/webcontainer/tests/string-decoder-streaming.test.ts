/**
 * string_decoder.StringDecoder must buffer partial multi-byte UTF-8
 * sequences across write() calls. If you split a 3-byte char like
 * '€' (E2 82 AC) into two writes — first byte then last two — real
 * Node returns '' on the first write (buffered), and '€' on the
 * second.
 *
 * Our impl called TextDecoder(...).decode(buf) without `{stream:true}`
 * so the first byte was emitted as the replacement char (U+FFFD)
 * and the rest got mangled too. Anything streaming UTF-8 over a
 * byte-oriented transport — fetch with manual stream reader,
 * websocket text frames, log shippers, JSON-Lines parsers — would
 * produce corrupted strings.
 */
import { describe, it, expect } from 'vitest';
import { createBuiltins } from '../worker/builtins/index.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dummyRpc = {} as any;
const map = createBuiltins(dummyRpc, { addHandle() {}, removeHandle() {} } as unknown as Parameters<typeof createBuiltins>[1]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { StringDecoder } = (map as any).string_decoder;

describe('StringDecoder partial UTF-8 buffering', () => {
  it("splits '€' (0xE2 0x82 0xAC) across two writes correctly", () => {
    const d = new StringDecoder('utf8');
    const first = d.write(new Uint8Array([0xe2]));
    const second = d.write(new Uint8Array([0x82, 0xac]));
    expect(first).toBe('');
    expect(second).toBe('€');
  });

  it("buffers a partial chunk and flushes on end()", () => {
    const d = new StringDecoder('utf8');
    const first = d.write(new Uint8Array([0xe2, 0x82]));
    expect(first).toBe('');
    const tail = d.end(new Uint8Array([0xac]));
    expect(tail).toBe('€');
  });

  it("ASCII paths are unaffected", () => {
    const d = new StringDecoder('utf8');
    expect(d.write(new Uint8Array([0x68, 0x69]))).toBe('hi');
  });
});
