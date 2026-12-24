/**
 * Buffer.prototype's per-encoding methods (latin1Slice, utf8Write, ...):
 * undocumented, but on every Node Buffer, and called directly by packages
 * such as busboy (Next.js's multipart/form-data parser calls latin1Slice).
 * Issue #8: they were missing. latin1 must map each byte to the code point
 * of the same value: a browser's TextDecoder('latin1') is windows-1252 and
 * turns 0x80 into U+20AC. Bounds follow Node's C++: an index past the
 * buffer throws instead of clamping. Writes leave out a character that
 * does not fit whole. (Each Buffer here still carries its methods as own
 * properties, so the own-key count differs from Node and is not compared.)
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const b = Buffer.from([0x68, 0x80, 0xe9, 0x21]);
const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const slices = ['asciiSlice', 'base64Slice', 'base64urlSlice', 'hexSlice', 'latin1Slice', 'ucs2Slice', 'utf8Slice'];
const writes = ['asciiWrite', 'base64Write', 'base64urlWrite', 'hexWrite', 'latin1Write', 'ucs2Write', 'utf8Write'];
const t = (f) => { try { return f(); } catch (e) { return [e.name, e.code, e.message]; } };
const w = () => Buffer.alloc(4);
const lone = String.fromCharCode(0xd800);
const r = {
  types: [...slices, ...writes].map((m) => typeof Buffer.prototype[m]),
  issue: [b.latin1Slice(0, 3) === 'h\x80\xe9', b.latin1Slice(0, 3).charCodeAt(1)],
  identity: Array.from(all.latin1Slice(0, 256), (c) => c.charCodeAt(0)).every((c, i) => c === i),
  c1: Array.from(all.latin1Slice(0x80, 0xa0), (c) => c.charCodeAt(0)),
  slices: slices.map((m) => all[m](10, 200)),
  defaults: [b.latin1Slice(), b.hexSlice(1), b.utf8Slice(undefined, 1), b.latin1Slice(4)],
  coerced: [b.hexSlice(1.5, 3), b.latin1Slice('1', 3), b.latin1Slice(NaN, 2), b.latin1Slice(null, 2), b.latin1Slice(3, 1)],
  sliceBounds: [t(() => b.latin1Slice(2, 99)), t(() => b.latin1Slice(-1, 2)), t(() => b.utf8Slice(5)), t(() => b.latin1Slice(0, Infinity)), t(() => b.latin1Slice(0, -1))],
  sub: b.subarray(1).latin1Slice(0, 2),
  write: (() => { const x = w(); return [x.latin1Write('h\x80\xe9!', 0), [...x]]; })(),
  writes: writes.map((m) => { const x = Buffer.alloc(8); return [x[m]('aGk=', 1), [...x]]; }),
  writeArgs: [t(() => w().utf8Write('abc', NaN)), t(() => w().utf8Write('abc', '1', 2)), t(() => w().utf8Write('abc', 4)), t(() => w().utf8Write('abc', undefined, 2)), t(() => w().hexWrite('zz')), t(() => w().hexWrite('abc'))],
  wholeChars: [Buffer.alloc(1).write('é'), Buffer.alloc(3).write('a€'), Buffer.alloc(4).write('a€'), Buffer.alloc(3).write('😀'), Buffer.alloc(5).write('a😀'), Buffer.alloc(3).write('ab', 'UCS-2'), Buffer.alloc(2).write(lone + 'x'), (() => { const x = Buffer.alloc(3); x.write(lone); return [...x]; })(), Buffer.alloc(3).ucs2Write('ab'), Buffer.alloc(2).utf8Write('é€')],
  writeBounds: [t(() => Buffer.alloc(2).utf8Write('abc', 5)), t(() => w().utf8Write('abc', -1)), t(() => w().utf8Write('abc', 1, 9)), t(() => w().utf8Write('abc', 1, -1)), t(() => w().utf8Write('abc', 1.7, 2.9)), t(() => w().utf8Write('abc', Infinity)), t(() => w().latin1Write(5))],
};
console.log('@@' + JSON.stringify(r));
`;

describe('Buffer per-encoding methods like Node', () => {
  beforeAll(loadKernel);

  it('same results as real Node', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    for (const key of Object.keys(real)) expect(ours[key], key).toEqual(real[key]);
  }, 60_000);
});
