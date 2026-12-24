/**
 * Node.js `Buffer` polyfill backed by Uint8Array.
 *
 * Implements the Buffer API surface that real npm packages use:
 * toString(encoding), from(data, encoding), slice, subarray, compare,
 * indexOf, write, copy, concat, alloc, allocUnsafe, isBuffer, isEncoding,
 * byteLength, and the commonly-accessed length/[index] semantics.
 *
 * Supports encodings: utf8/utf-8, ascii, latin1/binary, hex, base64,
 * base64url, ucs2/ucs-2/utf16le/utf-16le.
 */

const ENCODINGS = new Set([
  'utf8', 'utf-8', 'ascii', 'latin1', 'binary', 'hex',
  'base64', 'base64url', 'ucs2', 'ucs-2', 'utf16le', 'utf-16le',
]);

/** Returns the hex value of a char code, or -1 if it's not a hex digit. */
function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;        // 0-9
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;   // A-F
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;   // a-f
  return -1;
}

function normalizeEncoding(enc?: string): string {
  if (!enc) return 'utf8';
  const lower = enc.toLowerCase().replace(/-/g, '');
  if (lower === 'utf8') return 'utf8';
  if (lower === 'ascii') return 'ascii';
  if (lower === 'latin1' || lower === 'binary') return 'latin1';
  if (lower === 'hex') return 'hex';
  if (lower === 'base64') return 'base64';
  if (lower === 'base64url') return 'base64url';
  if (lower === 'ucs2' || lower === 'utf16le') return 'utf16le';
  return 'utf8';
}

export function stringToBytes(str: string, encoding: string): Uint8Array {
  const enc = normalizeEncoding(encoding);
  switch (enc) {
    case 'utf8':
      return new TextEncoder().encode(str);
    case 'ascii':
    case 'latin1': {
      const out = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
      return out;
    }
    case 'hex': {
      // Node truncates odd-length input and stops at the first non-hex
      // character pair (does NOT silently skip stray chars in the middle).
      const max = str.length >>> 1;
      const out = new Uint8Array(max);
      let n = 0;
      for (let i = 0; i < max; i++) {
        const hi = hexNibble(str.charCodeAt(i * 2));
        const lo = hexNibble(str.charCodeAt(i * 2 + 1));
        if (hi < 0 || lo < 0) break;
        out[i] = (hi << 4) | lo;
        n++;
      }
      return n === max ? out : out.subarray(0, n);
    }
    case 'base64': {
      const bin = atob(str);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    case 'base64url': {
      let s = str.replace(/-/g, '+').replace(/_/g, '/');
      while (s.length % 4) s += '=';
      return stringToBytes(s, 'base64');
    }
    case 'utf16le': {
      const out = new Uint8Array(str.length * 2);
      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        out[i * 2] = code & 0xff;
        out[i * 2 + 1] = (code >> 8) & 0xff;
      }
      return out;
    }
    default:
      return new TextEncoder().encode(str);
  }
}

function bytesToString(buf: Uint8Array, encoding: string, start = 0, end?: number): string {
  const enc = normalizeEncoding(encoding);
  const slice = buf.subarray(start, end);
  switch (enc) {
    case 'utf8':
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(slice);
    case 'ascii': {
      let out = '';
      for (let i = 0; i < slice.length; i++) out += String.fromCharCode(slice[i] & 0x7f);
      return out;
    }
    case 'latin1': {
      let out = '';
      for (let i = 0; i < slice.length; i++) out += String.fromCharCode(slice[i]);
      return out;
    }
    case 'hex': {
      let out = '';
      for (let i = 0; i < slice.length; i++) out += slice[i].toString(16).padStart(2, '0');
      return out;
    }
    case 'base64': {
      let bin = '';
      for (let i = 0; i < slice.length; i++) bin += String.fromCharCode(slice[i]);
      return btoa(bin);
    }
    case 'base64url': {
      return bytesToString(buf, 'base64', start, end)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    }
    case 'utf16le': {
      let out = '';
      for (let i = 0; i + 1 < slice.length; i += 2) {
        out += String.fromCharCode(slice[i] | (slice[i + 1] << 8));
      }
      return out;
    }
    default:
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(slice);
  }
}

/**
 * Buffer is a Uint8Array augmented with Node.js-compatible methods.
 *
 * We use a duck-typed interface (not `extends Uint8Array`) to avoid
 * TypeScript issues with conflicting toString signatures.
 */
export interface BufferLike {
  readonly length: number;
  readonly buffer: ArrayBuffer;
  readonly byteOffset: number;
  readonly byteLength: number;
  [index: number]: number;
  set(array: ArrayLike<number>, offset?: number): void;
  toString(encoding?: string, start?: number, end?: number): string;
  write(string: string, offset?: number, length?: number, encoding?: string): number;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  compare(other: Uint8Array): number;
  equals(other: Uint8Array): boolean;
  indexOf(value: number | string | Uint8Array, byteOffset?: number, encoding?: string): number;
  includes(value: number | string | Uint8Array, byteOffset?: number, encoding?: string): boolean;
  slice(start?: number, end?: number): BufferLike;
  subarray(start?: number, end?: number): BufferLike;
  toJSON(): { type: 'Buffer'; data: number[] };
  fill(value: number | string, offset?: number, end?: number, encoding?: string): this;
}

/**
 * Augment a Uint8Array with Buffer instance methods. Returns the same
 * object with methods attached (avoids a copy). Exported under the name
 * {@link wrapAsBuffer} so other modules (fs) can return Buffer-typed
 * bytes without depending on the createBufferModule() factory's
 * instance identity.
 */
export function wrapAsBuffer(arr: Uint8Array): BufferLike {
  return augment(arr);
}

/*
 * Node's per-encoding Buffer methods (latin1Slice, utf8Write...): internal but
 * on every Buffer, and libraries call them directly (busboy, which Next.js
 * uses for multipart/form-data, calls latin1Slice; protobufjs picks utf8Write
 * when it exists). Shared functions: no per-buffer cost.
 */
const ENCODING_METHODS: Record<string, Function> = {};

/** An error as Node's C++ throws it: a plain RangeError/TypeError with an own `code`. */
function nativeError(Ctor: RangeErrorConstructor | TypeErrorConstructor, code: string, message: string): Error {
  const err = new Ctor(message) as Error & { code?: string };
  err.code = code;
  return err;
}

/** Node's ERR_BUFFER_OUT_OF_BOUNDS for a named argument. */
function outOfBounds(name: string): Error {
  return nativeError(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS', `"${name}" is outside of buffer bounds`);
}

/** node_buffer.cc ParseArrayIndex: undefined is the default, else ToInteger (NaN is 0); negative throws. */
function arrayIndex(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Math.trunc(Number(value));
  const i = Number.isNaN(n) ? 0 : n;
  if (i < 0) throw nativeError(RangeError, 'ERR_OUT_OF_RANGE', 'Index out of range');
  return i;
}

for (const [prefix, enc] of [['ascii', 'ascii'], ['latin1', 'latin1'], ['hex', 'hex'], ['base64', 'base64'],
  ['base64url', 'base64url'], ['ucs2', 'utf16le'], ['utf8', 'utf8']] as const) {
  // Node's StringSlice (C++): an end before start is start, and an end past
  // the buffer throws rather than clamping.
  ENCODING_METHODS[`${prefix}Slice`] = function (this: Uint8Array, start?: unknown, end?: unknown) {
    const s = arrayIndex(start, 0);
    let e = arrayIndex(end, this.length);
    if (e < s) e = s;
    if (e > this.length) throw nativeError(RangeError, 'ERR_OUT_OF_RANGE', 'Index out of range');
    return bytesToString(this, enc, s, e);
  };
  // lib/internal/buffer.js checks offset and length in JS (NaN passes both
  // checks), then the C++ StringWrite takes a string and integer indices.
  ENCODING_METHODS[`${prefix}Write`] = function (this: Uint8Array, string: unknown, offset: unknown = 0, length: unknown = this.byteLength - (offset as number)) {
    if ((offset as number) < 0 || (offset as number) > this.byteLength) throw outOfBounds('offset');
    if ((length as number) < 0 || (length as number) > this.byteLength - (offset as number)) throw outOfBounds('length');
    if (typeof string !== 'string') throw nativeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'argument must be a string');
    const o = arrayIndex(offset, 0);
    const n = Math.min(this.byteLength - o, arrayIndex(length, this.byteLength - o));
    if (n === 0) return 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (augment(this) as any).write(string, o, n, enc);
  };
}

function augment(arr: Uint8Array): BufferLike {
  // We augment the Uint8Array in-place. Using `any` for the internal
  // mutations because TS can't express "Uint8Array plus extra methods"
  // cleanly. Type safety is enforced at the BufferLike boundary.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buf = arr as any;

  buf.toString = function (this: Uint8Array, encoding?: string, start?: number, end?: number): string {
    return bytesToString(this, encoding ?? 'utf8', start, end);
  };

  buf.write = function (
    this: Uint8Array,
    string: string,
    offsetOrEncoding?: number | string,
    lengthOrEncoding?: number | string,
    encoding?: string
  ): number {
    let offset = 0;
    let length = this.length;
    let enc = 'utf8';
    if (typeof offsetOrEncoding === 'string') {
      enc = offsetOrEncoding;
    } else if (typeof offsetOrEncoding === 'number') {
      offset = offsetOrEncoding;
      if (typeof lengthOrEncoding === 'string') {
        enc = lengthOrEncoding;
      } else if (typeof lengthOrEncoding === 'number') {
        length = lengthOrEncoding;
        enc = encoding ?? 'utf8';
      }
    }
    const bytes = stringToBytes(string, enc);
    let toCopy = Math.min(bytes.length, length, this.length - offset);
    // Node writes whole characters only: a UTF-8 sequence or UTF-16 code
    // unit that does not fit is left out, not cut.
    if (toCopy < bytes.length) {
      const e = enc.toLowerCase();
      if (e === 'utf8' || e === 'utf-8') {
        while (toCopy > 0 && (bytes[toCopy] & 0xc0) === 0x80) toCopy--;
      } else if (e === 'ucs2' || e === 'ucs-2' || e === 'utf16le' || e === 'utf-16le') {
        toCopy &= ~1;
      }
    }
    this.set(bytes.subarray(0, toCopy), offset);
    return toCopy;
  };

  buf.copy = function (
    this: Uint8Array,
    target: Uint8Array,
    targetStart = 0,
    sourceStart = 0,
    sourceEnd?: number
  ): number {
    const end = sourceEnd ?? this.length;
    const src = this.subarray(sourceStart, end);
    const toCopy = Math.min(src.length, target.length - targetStart);
    target.set(src.subarray(0, toCopy), targetStart);
    return toCopy;
  };

  buf.compare = function (this: Uint8Array, other: Uint8Array): number {
    const len = Math.min(this.length, other.length);
    for (let i = 0; i < len; i++) {
      if (this[i] < other[i]) return -1;
      if (this[i] > other[i]) return 1;
    }
    if (this.length < other.length) return -1;
    if (this.length > other.length) return 1;
    return 0;
  };

  buf.equals = function (this: Uint8Array, other: Uint8Array): boolean {
    if (this.length !== other.length) return false;
    for (let i = 0; i < this.length; i++) {
      if (this[i] !== other[i]) return false;
    }
    return true;
  };

  buf.indexOf = function (
    this: Uint8Array,
    value: number | string | Uint8Array,
    byteOffset = 0,
    encoding?: string
  ): number {
    if (typeof value === 'number') {
      for (let i = byteOffset; i < this.length; i++) {
        if (this[i] === (value & 0xff)) return i;
      }
      return -1;
    }
    const needle = typeof value === 'string'
      ? stringToBytes(value, encoding ?? 'utf8')
      : value;
    if (needle.length === 0) return byteOffset;
    outer: for (let i = byteOffset; i <= this.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (this[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  };

  buf.includes = function (
    this: Uint8Array,
    value: number | string | Uint8Array,
    byteOffset?: number,
    encoding?: string
  ): boolean {
    return (buf.indexOf as Function).call(this, value, byteOffset, encoding) !== -1;
  };

  buf.slice = function (this: Uint8Array, start?: number, end?: number): BufferLike {
    return augment(Uint8Array.prototype.slice.call(this, start, end));
  };

  buf.subarray = function (this: Uint8Array, start?: number, end?: number): BufferLike {
    // subarray shares memory with the original (no copy)
    return augment(Uint8Array.prototype.subarray.call(this, start, end));
  };

  buf.toJSON = function (this: Uint8Array): { type: 'Buffer'; data: number[] } {
    return { type: 'Buffer', data: Array.from(this) };
  };

  buf.fill = function (
    this: Uint8Array,
    value: number | string,
    offset = 0,
    end?: number,
    _encoding?: string
  ): Uint8Array {
    const e = end ?? this.length;
    const v = typeof value === 'string' ? value.charCodeAt(0) : value;
    for (let i = offset; i < e; i++) this[i] = v & 0xff;
    return this;
  };

  // Numeric read/write — packages that touch binary formats (zip,
  // protobuf, crypto packages that pre-allocate a Buffer) go through
  // these. Integers are stored in the given endianness via
  // DataView, which does the byte-order math for us.
  const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  buf.readUInt8 = function (this: Uint8Array, off = 0) { return this[off]; };
  buf.writeUInt8 = function (this: Uint8Array, v: number, off = 0) { this[off] = v & 0xff; return off + 1; };
  buf.readInt8 = function (this: Uint8Array, off = 0) { return viewOf(this).getInt8(off); };
  buf.writeInt8 = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setInt8(off, v); return off + 1; };
  buf.readUInt16BE = function (this: Uint8Array, off = 0) { return viewOf(this).getUint16(off, false); };
  buf.readUInt16LE = function (this: Uint8Array, off = 0) { return viewOf(this).getUint16(off, true); };
  buf.writeUInt16BE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setUint16(off, v, false); return off + 2; };
  buf.writeUInt16LE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setUint16(off, v, true); return off + 2; };
  buf.readInt16BE = function (this: Uint8Array, off = 0) { return viewOf(this).getInt16(off, false); };
  buf.readInt16LE = function (this: Uint8Array, off = 0) { return viewOf(this).getInt16(off, true); };
  buf.writeInt16BE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setInt16(off, v, false); return off + 2; };
  buf.writeInt16LE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setInt16(off, v, true); return off + 2; };
  buf.readUInt32BE = function (this: Uint8Array, off = 0) { return viewOf(this).getUint32(off, false); };
  buf.readUInt32LE = function (this: Uint8Array, off = 0) { return viewOf(this).getUint32(off, true); };
  buf.writeUInt32BE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setUint32(off, v, false); return off + 4; };
  buf.writeUInt32LE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setUint32(off, v, true); return off + 4; };
  buf.readInt32BE = function (this: Uint8Array, off = 0) { return viewOf(this).getInt32(off, false); };
  buf.readInt32LE = function (this: Uint8Array, off = 0) { return viewOf(this).getInt32(off, true); };
  buf.writeInt32BE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setInt32(off, v, false); return off + 4; };
  buf.writeInt32LE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setInt32(off, v, true); return off + 4; };
  buf.readFloatBE = function (this: Uint8Array, off = 0) { return viewOf(this).getFloat32(off, false); };
  buf.readFloatLE = function (this: Uint8Array, off = 0) { return viewOf(this).getFloat32(off, true); };
  buf.writeFloatBE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setFloat32(off, v, false); return off + 4; };
  buf.writeFloatLE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setFloat32(off, v, true); return off + 4; };
  buf.readDoubleBE = function (this: Uint8Array, off = 0) { return viewOf(this).getFloat64(off, false); };
  buf.readDoubleLE = function (this: Uint8Array, off = 0) { return viewOf(this).getFloat64(off, true); };
  buf.writeDoubleBE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setFloat64(off, v, false); return off + 8; };
  buf.writeDoubleLE = function (this: Uint8Array, v: number, off = 0) { viewOf(this).setFloat64(off, v, true); return off + 8; };
  buf.readBigUInt64BE = function (this: Uint8Array, off = 0) { return viewOf(this).getBigUint64(off, false); };
  buf.readBigUInt64LE = function (this: Uint8Array, off = 0) { return viewOf(this).getBigUint64(off, true); };
  buf.writeBigUInt64BE = function (this: Uint8Array, v: bigint, off = 0) { viewOf(this).setBigUint64(off, v, false); return off + 8; };
  buf.writeBigUInt64LE = function (this: Uint8Array, v: bigint, off = 0) { viewOf(this).setBigUint64(off, v, true); return off + 8; };
  buf.readBigInt64BE = function (this: Uint8Array, off = 0) { return viewOf(this).getBigInt64(off, false); };
  buf.readBigInt64LE = function (this: Uint8Array, off = 0) { return viewOf(this).getBigInt64(off, true); };
  buf.writeBigInt64BE = function (this: Uint8Array, v: bigint, off = 0) { viewOf(this).setBigInt64(off, v, false); return off + 8; };
  buf.writeBigInt64LE = function (this: Uint8Array, v: bigint, off = 0) { viewOf(this).setBigInt64(off, v, true); return off + 8; };
  for (const name in ENCODING_METHODS) buf[name] = ENCODING_METHODS[name];

  return buf as BufferLike;
}

// ---- Static methods ----

function bufferFrom(
  data: string | ArrayBuffer | Uint8Array | ArrayLike<number> | unknown[],
  encodingOrOffset?: string | number,
  length?: number
): BufferLike {
  if (typeof data === 'string') {
    return augment(stringToBytes(data, (encodingOrOffset as string) ?? 'utf8'));
  }
  if (data instanceof ArrayBuffer) {
    const offset = typeof encodingOrOffset === 'number' ? encodingOrOffset : 0;
    const len = length ?? data.byteLength - offset;
    return augment(new Uint8Array(data, offset, len));
  }
  if (data instanceof Uint8Array) {
    return augment(new Uint8Array(data));
  }
  if (Array.isArray(data)) {
    return augment(new Uint8Array(data as number[]));
  }
  // ArrayLike fallback
  return augment(new Uint8Array(Array.from(data as ArrayLike<number>)));
}

function bufferAlloc(size: number, fill?: number | string, encoding?: string): BufferLike {
  const buf = augment(new Uint8Array(size));
  if (fill !== undefined) buf.fill(fill, 0, size, encoding);
  return buf;
}

function bufferAllocUnsafe(size: number): BufferLike {
  // In practice, allocUnsafe in the browser just allocates — there's no
  // reuse pool or security concern since WASM memory is zero-initialized.
  return augment(new Uint8Array(size));
}

function bufferConcat(list: Uint8Array[], totalLength?: number): BufferLike {
  const total = totalLength ?? list.reduce((a, b) => a + b.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const buf of list) {
    const toCopy = Math.min(buf.length, total - offset);
    result.set(buf.subarray(0, toCopy), offset);
    offset += toCopy;
    if (offset >= total) break;
  }
  return augment(result);
}

function bufferCompare(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  if (a.length < b.length) return -1;
  if (a.length > b.length) return 1;
  return 0;
}

function bufferIsBuffer(obj: unknown): boolean {
  // Our Buffers are augmented Uint8Arrays with a toJSON method.
  return obj instanceof Uint8Array && typeof (obj as unknown as BufferLike).copy === 'function';
}

function bufferIsEncoding(encoding: string): boolean {
  return ENCODINGS.has(encoding.toLowerCase().replace(/-/g, ''));
}

function bufferByteLength(
  string: string | Uint8Array,
  encoding?: string
): number {
  if (typeof string !== 'string') return string.length;
  return stringToBytes(string, encoding ?? 'utf8').length;
}

/**
 * Build the Buffer constructor-like object used in the builtins registry.
 * This is what `require('buffer').Buffer` returns. It's callable as
 * `Buffer.from(...)`, `Buffer.alloc(...)`, etc.
 */
export function createBufferModule() {
  // Buffer needs to be a real constructor so that:
  //   - `new Buffer(...)` returns an augmented Uint8Array (deprecated but
  //     still used by packages like safe-buffer)
  //   - `Buffer.prototype` is a non-null object, so polyfills can chain
  //     `SomeBuffer.prototype = Object.create(Buffer.prototype)` (which
  //     is exactly what safe-buffer does; without a prototype it throws
  //     "Object prototype may only be an Object or null: undefined").
  //
  // We inherit from Uint8Array.prototype so `instanceof Uint8Array` keeps
  // working and byte-level ops stay native.
  function Buffer(arg: unknown, encodingOrOffset?: unknown, length?: unknown): BufferLike {
    // P31c: the deprecated NUMERIC form allocates — `new Buffer(4)` is
    // alloc(4) in Node. Routing the number through bufferFrom produced an
    // empty buffer, and unzipper's `new Buffer(4).writeUInt32LE(sig, 0)`
    // overran its DataView ("Offset is outside the bounds").
    if (typeof arg === 'number') return bufferAlloc(arg);
    return bufferFrom(arg as ArrayLike<number> | string, encodingOrOffset as string);
    void encodingOrOffset; void length;
  }
  Buffer.prototype = Object.create(Uint8Array.prototype);
  Buffer.prototype.constructor = Buffer;
  /*
   * P31c: the full read/write int-float family ON THE PROTOTYPE, not just on
   * augmented instances. buffer-more-ints builds its API from
   * `Buffer.prototype['readUInt8'].call` — a prototype READ — and got
   * undefined. Forwarders through augment(this), like the write/copy/toString
   * stubs below, so instance own-properties still shadow them at call time.
   */
  for (const m of [
    'readInt8', 'writeInt8', 'readUInt8', 'writeUInt8',
    'readInt16LE', 'readInt16BE', 'writeInt16LE', 'writeInt16BE',
    'readUInt16LE', 'readUInt16BE', 'writeUInt16LE', 'writeUInt16BE',
    'readInt32LE', 'readInt32BE', 'writeInt32LE', 'writeInt32BE',
    'readUInt32LE', 'readUInt32BE', 'writeUInt32LE', 'writeUInt32BE',
    'readBigInt64LE', 'readBigInt64BE', 'writeBigInt64LE', 'writeBigInt64BE',
    'readBigUInt64LE', 'readBigUInt64BE', 'writeBigUInt64LE', 'writeBigUInt64BE',
    'readFloatLE', 'readFloatBE', 'writeFloatLE', 'writeFloatBE',
    'readDoubleLE', 'readDoubleBE', 'writeDoubleLE', 'writeDoubleBE',
  ]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Buffer.prototype as any)[m] = function (this: Uint8Array, ...args: unknown[]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return ((augment(this) as any)[m] as (...a: unknown[]) => unknown)(...args);
    };
  }
  // Arity-correct stubs on Buffer.prototype so packages that
  // feature-detect method signatures (e.g. buffer-writer index.js:45
  // does `if (Buffer.prototype.write.length === 3)`) see a callable
  // function instead of undefined. augment()-installed own-properties
  // on real Buffer instances continue to shadow these at call time,
  // so call semantics are unchanged. Each stub re-routes through
  // augment(this) so a Buffer that somehow skipped augmentation
  // still gets correct behavior on a direct prototype call.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (Buffer.prototype as any).write = function (this: Uint8Array, string: string, offset?: number, length?: number) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (augment(this) as any).write(string, offset, length, arguments[3]);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (Buffer.prototype as any).copy = function (this: Uint8Array, target: Uint8Array) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (augment(this) as any).copy(target, arguments[1], arguments[2], arguments[3]);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (Buffer.prototype as any).toString = function (this: Uint8Array) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (augment(this) as any).toString(arguments[0], arguments[1], arguments[2]);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (Buffer.prototype as any).slice = function (this: Uint8Array, start?: number, end?: number) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (augment(this) as any).slice(start, end);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (Buffer.prototype as any).fill = function (this: Uint8Array, value: unknown) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (augment(this) as any).fill(value, arguments[1], arguments[2], arguments[3]);
  };
  for (const name in ENCODING_METHODS) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Buffer.prototype as any)[name] = ENCODING_METHODS[name];
  }
  Object.assign(Buffer, {
    from: bufferFrom,
    alloc: bufferAlloc,
    allocUnsafe: bufferAllocUnsafe,
    allocUnsafeSlow: bufferAllocUnsafe,
    concat: bufferConcat,
    compare: bufferCompare,
    isBuffer: bufferIsBuffer,
    isEncoding: bufferIsEncoding,
    byteLength: bufferByteLength,
    poolSize: 8192,
  });

  // Re-export Web platform Blob + File from globalThis. Node 18+
  // exports `Blob` from `node:buffer` and Node 20+ adds `File`. Next's
  // bundled undici (@edge-runtime/primitives) does
  //   var { Blob: Blob2, File: NativeFile } = require("buffer");
  // and immediately defines `class File extends Blob2`. If our module
  // doesn't expose them, Blob2 is undefined and the class extension
  // throws "Class extends value undefined is not a constructor". The
  // host globalThis already has both (Node 20+).
  const g = globalThis as Record<string, unknown>;
  return {
    Buffer,
    Blob: g.Blob,
    File: g.File,
    resolveObjectURL: (g.URL as { revokeObjectURL?: (u: string) => void })?.revokeObjectURL ?? (() => undefined),
    // Node's buffer module also exports these top-level constants
    kMaxLength: 0x7fffffff,
    kStringMaxLength: 0x3fffffffe,
    constants: {
      MAX_LENGTH: 0x7fffffff,
      MAX_STRING_LENGTH: 0x3fffffffe,
    },
    // SlowBuffer is deprecated but some packages check for its existence
    SlowBuffer: Buffer,
  };
}
