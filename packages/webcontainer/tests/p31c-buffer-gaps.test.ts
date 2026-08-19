/**
 * P31c — two Buffer gaps from the second corpus sample (seed 300818), both
 * differentialed: real Node loads both packages.
 *
 * buffer-more-ints builds its exports from `Buffer.prototype['readUInt8'].call`
 * — METHODS READ OFF THE PROTOTYPE. Ours lived only as instance own-properties
 * (augment()), so the prototype read was undefined and `.call` threw
 * "Cannot read properties of undefined (reading 'call')".
 *
 * unzipper does `new Buffer(4)` (deprecated numeric ctor = alloc) then
 * `writeUInt32LE(0x06054b50, 0)`. Our ctor routed the NUMBER through
 * bufferFrom, producing an empty buffer, and the write overran its DataView:
 * "Offset is outside the bounds of the DataView".
 */
import { describe, it, expect } from 'vitest';
import { createBufferModule } from '../worker/builtins/buffer.js';

const { Buffer } = createBufferModule() as unknown as {
  Buffer: {
    new (n: number): Uint8Array & Record<string, (...a: number[]) => number>;
    (n: number): Uint8Array & Record<string, (...a: number[]) => number>;
    alloc(n: number): Uint8Array;
    prototype: Record<string, (...a: unknown[]) => unknown>;
  };
};

describe('P31c — Buffer.prototype int methods (buffer-more-ints)', () => {
  it('exposes the read/write int family ON THE PROTOTYPE', () => {
    for (const m of ['readUInt8', 'writeUInt8', 'readInt8', 'writeInt8', 'readUInt16LE', 'readInt32BE', 'writeUInt32LE', 'readDoubleLE', 'writeFloatBE']) {
      expect(typeof Buffer.prototype[m], `Buffer.prototype.${m}`).toBe('function');
    }
  });

  it('prototype methods work via .call — the exact buffer-more-ints pattern', () => {
    const read16 = Buffer.prototype.readUInt16LE as (this: Uint8Array, off?: number) => number;
    const b = Buffer.alloc(4);
    (b as unknown as { writeUInt16LE: (v: number, o: number) => number }).writeUInt16LE(0xBEEF, 0);
    expect(read16.call(b, 0)).toBe(0xBEEF);
  });
});

describe('P31c — numeric new Buffer(n) allocates (unzipper)', () => {
  it('new Buffer(4) has length 4 and takes a 4-byte write at offset 0', () => {
    const sig = new Buffer(4);
    expect(sig.length, 'new Buffer(4) must allocate 4 bytes').toBe(4);
    expect(sig.writeUInt32LE(0x06054b50, 0)).toBe(4);
    expect(sig.readUInt32LE(0)).toBe(0x06054b50);
  });
});
