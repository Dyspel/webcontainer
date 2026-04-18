import { describe, it, expect } from 'vitest';
import { createBufferModule, type BufferLike } from '../worker/builtins/buffer.js';

const { Buffer } = createBufferModule();

describe('Buffer.from', () => {
  it('creates from string (utf8 default)', () => {
    const buf = Buffer.from('hello');
    expect(buf.length).toBe(5);
    expect(buf[0]).toBe(0x68); // 'h'
    expect(buf.toString()).toBe('hello');
  });

  it('creates from string with hex encoding', () => {
    const buf = Buffer.from('48656c6c6f', 'hex');
    expect(buf.toString('utf8')).toBe('Hello');
  });

  it('hex decoding truncates odd-length input', () => {
    // Node silently drops the trailing nibble on odd-length hex.
    const buf = Buffer.from('abc', 'hex');
    expect(buf.length).toBe(1);
    expect(buf[0]).toBe(0xab);
  });

  it('hex decoding stops at first non-hex pair', () => {
    // Node stops at the first invalid char; does not skip it.
    const buf = Buffer.from('ab!!cd', 'hex');
    expect(buf.length).toBe(1);
    expect(buf[0]).toBe(0xab);
  });

  it('hex decoding handles empty string', () => {
    const buf = Buffer.from('', 'hex');
    expect(buf.length).toBe(0);
  });

  it('creates from string with base64 encoding', () => {
    const buf = Buffer.from('SGVsbG8=', 'base64');
    expect(buf.toString('utf8')).toBe('Hello');
  });

  it('creates from string with latin1 encoding', () => {
    const buf = Buffer.from('\xff\xfe', 'latin1');
    expect(buf[0]).toBe(0xff);
    expect(buf[1]).toBe(0xfe);
  });

  it('creates from Uint8Array', () => {
    const orig = new Uint8Array([1, 2, 3]);
    const buf = Buffer.from(orig);
    expect(buf.length).toBe(3);
    expect(buf[0]).toBe(1);
  });

  it('creates from array', () => {
    const buf = Buffer.from([65, 66, 67]);
    expect(buf.toString('ascii')).toBe('ABC');
  });

  it('creates from ArrayBuffer with offset and length', () => {
    const ab = new ArrayBuffer(8);
    new Uint8Array(ab).set([0, 0, 72, 105, 0, 0, 0, 0]);
    const buf = Buffer.from(ab, 2, 2);
    expect(buf.toString('ascii')).toBe('Hi');
  });
});

describe('Buffer.alloc / allocUnsafe', () => {
  it('alloc creates zero-filled buffer', () => {
    const buf = Buffer.alloc(10);
    expect(buf.length).toBe(10);
    for (let i = 0; i < 10; i++) expect(buf[i]).toBe(0);
  });

  it('alloc with fill value', () => {
    const buf = Buffer.alloc(5, 0x41);
    expect(buf.toString('ascii')).toBe('AAAAA');
  });

  it('allocUnsafe creates buffer of given size', () => {
    const buf = Buffer.allocUnsafe(16);
    expect(buf.length).toBe(16);
  });
});

describe('Buffer.toString', () => {
  it('utf8 (default)', () => {
    expect(Buffer.from('hello world').toString()).toBe('hello world');
  });

  it('hex encoding', () => {
    expect(Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString('hex')).toBe('deadbeef');
  });

  it('base64 encoding', () => {
    expect(Buffer.from('Hello').toString('base64')).toBe('SGVsbG8=');
  });

  it('base64url encoding', () => {
    // base64url omits padding and uses - and _
    expect(Buffer.from('Hello').toString('base64url')).toBe('SGVsbG8');
  });

  it('with start and end parameters', () => {
    const buf = Buffer.from('hello world');
    expect(buf.toString('utf8', 6, 11)).toBe('world');
  });

  it('latin1 round-trip preserves bytes', () => {
    const buf = Buffer.from('\x80\x90\xa0\xb0', 'latin1');
    expect(buf.toString('latin1')).toBe('\x80\x90\xa0\xb0');
  });
});

describe('Buffer.slice / subarray', () => {
  it('slice returns a Buffer with the specified range', () => {
    const buf = Buffer.from('abcdef');
    const sliced = buf.slice(2, 4);
    expect(sliced.toString()).toBe('cd');
    expect(typeof sliced.copy).toBe('function'); // still a Buffer
  });

  it('subarray returns a Buffer', () => {
    const buf = Buffer.from('abcdef');
    const sub = buf.subarray(1, 3);
    expect(sub.toString()).toBe('bc');
    expect(typeof sub.compare).toBe('function');
  });
});

describe('Buffer.compare / equals', () => {
  it('compare equal buffers returns 0', () => {
    expect(Buffer.from('abc').compare(Buffer.from('abc'))).toBe(0);
  });

  it('compare less-than returns -1', () => {
    expect(Buffer.from('abc').compare(Buffer.from('abd'))).toBe(-1);
  });

  it('compare greater-than returns 1', () => {
    expect(Buffer.from('abd').compare(Buffer.from('abc'))).toBe(1);
  });

  it('compare shorter vs longer', () => {
    expect(Buffer.from('ab').compare(Buffer.from('abc'))).toBe(-1);
  });

  it('equals returns true for identical content', () => {
    expect(Buffer.from('test').equals(Buffer.from('test'))).toBe(true);
    expect(Buffer.from('test').equals(Buffer.from('nope'))).toBe(false);
  });
});

describe('Buffer.indexOf / includes', () => {
  it('finds a byte value', () => {
    const buf = Buffer.from([1, 2, 3, 4, 5]);
    expect(buf.indexOf(3)).toBe(2);
    expect(buf.indexOf(99)).toBe(-1);
  });

  it('finds a string', () => {
    const buf = Buffer.from('hello world');
    expect(buf.indexOf('world')).toBe(6);
    expect(buf.indexOf('xyz')).toBe(-1);
  });

  it('finds a Uint8Array needle', () => {
    const buf = Buffer.from([10, 20, 30, 40, 50]);
    expect(buf.indexOf(new Uint8Array([30, 40]))).toBe(2);
  });

  it('respects byteOffset', () => {
    const buf = Buffer.from('abcabc');
    expect(buf.indexOf('c', 3)).toBe(5);
  });

  it('includes returns boolean', () => {
    const buf = Buffer.from('hello');
    expect(buf.includes('ell')).toBe(true);
    expect(buf.includes('xyz')).toBe(false);
  });
});

describe('Buffer.write', () => {
  it('writes a string into the buffer', () => {
    const buf = Buffer.alloc(10);
    const written = buf.write('hello', 0);
    expect(written).toBe(5);
    expect(buf.toString('utf8', 0, 5)).toBe('hello');
  });

  it('respects offset', () => {
    const buf = Buffer.alloc(10);
    buf.write('AB', 3);
    expect(buf[3]).toBe(0x41);
    expect(buf[4]).toBe(0x42);
  });

  it('writes with hex encoding', () => {
    const buf = Buffer.alloc(4);
    buf.write('deadbeef', 0, 4, 'hex');
    expect(buf.toString('hex')).toBe('deadbeef');
  });
});

describe('Buffer.copy', () => {
  it('copies bytes to target', () => {
    const src = Buffer.from('hello');
    const dst = Buffer.alloc(10);
    const copied = src.copy(dst, 2);
    expect(copied).toBe(5);
    expect(dst.toString('utf8', 2, 7)).toBe('hello');
  });

  it('copies a sub-range', () => {
    const src = Buffer.from('abcdef');
    const dst = Buffer.alloc(5);
    src.copy(dst, 0, 2, 4);
    expect(dst.toString('utf8', 0, 2)).toBe('cd');
  });
});

describe('Buffer.concat', () => {
  it('concatenates multiple buffers', () => {
    const a = Buffer.from('hello ');
    const b = Buffer.from('world');
    const c = Buffer.concat([a, b]);
    expect(c.toString()).toBe('hello world');
    expect(typeof c.copy).toBe('function');
  });

  it('respects totalLength', () => {
    const a = Buffer.from('abc');
    const b = Buffer.from('def');
    const c = Buffer.concat([a, b], 4);
    expect(c.length).toBe(4);
    expect(c.toString()).toBe('abcd');
  });
});

describe('Buffer.isBuffer / isEncoding / byteLength', () => {
  it('isBuffer detects augmented Uint8Arrays', () => {
    expect(Buffer.isBuffer(Buffer.from('x'))).toBe(true);
    expect(Buffer.isBuffer(new Uint8Array(1))).toBe(false);
    expect(Buffer.isBuffer('not a buffer')).toBe(false);
  });

  it('isEncoding recognizes valid encodings', () => {
    expect(Buffer.isEncoding('utf8')).toBe(true);
    expect(Buffer.isEncoding('hex')).toBe(true);
    expect(Buffer.isEncoding('base64')).toBe(true);
    expect(Buffer.isEncoding('ascii')).toBe(true);
    expect(Buffer.isEncoding('nope')).toBe(false);
  });

  it('byteLength for strings', () => {
    expect(Buffer.byteLength('hello')).toBe(5);
    expect(Buffer.byteLength('deadbeef', 'hex')).toBe(4);
  });

  it('byteLength for Uint8Array returns .length', () => {
    expect(Buffer.byteLength(new Uint8Array(10))).toBe(10);
  });
});

describe('Buffer.fill', () => {
  it('fills with a numeric value', () => {
    const buf = Buffer.alloc(5);
    buf.fill(42);
    for (let i = 0; i < 5; i++) expect(buf[i]).toBe(42);
  });

  it('fills a range', () => {
    const buf = Buffer.alloc(5, 0);
    buf.fill(0xff, 1, 3);
    expect(Array.from(buf)).toEqual([0, 0xff, 0xff, 0, 0]);
  });
});

describe('Buffer edge cases', () => {
  it('byte wrapping: assigning 256 stores 0', () => {
    const buf = Buffer.alloc(2);
    buf[0] = 256;
    buf[1] = -1;
    // Uint8Array wraps: 256 → 0, -1 → 255
    expect(buf[0]).toBe(0);
    expect(buf[1]).toBe(255);
  });

  it('slice shares memory with original (subarray semantics)', () => {
    const orig = Buffer.from('abcdef');
    const sub = orig.subarray(1, 4);
    // Modifying the subarray should affect the original
    sub[0] = 0x58; // 'X'
    expect(orig.toString('ascii', 1, 2)).toBe('X');
  });

  it('concat with empty list returns empty buffer', () => {
    const buf = Buffer.concat([]);
    expect(buf.length).toBe(0);
  });

  it('from with utf8 multibyte characters', () => {
    const buf = Buffer.from('héllo 世界');
    // Re-decode should produce the same string
    expect(buf.toString('utf8')).toBe('héllo 世界');
  });

  it('write does not exceed buffer bounds', () => {
    const buf = Buffer.alloc(3);
    const written = buf.write('hello');
    expect(written).toBe(3); // truncated to buffer size
    expect(buf.toString('ascii')).toBe('hel');
  });
});

describe('Buffer.toJSON', () => {
  it('returns { type, data } format', () => {
    const buf = Buffer.from([1, 2, 3]);
    const json = buf.toJSON();
    expect(json.type).toBe('Buffer');
    expect(json.data).toEqual([1, 2, 3]);
  });
});
