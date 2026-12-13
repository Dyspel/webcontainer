/**
 * Node.js `crypto` built-in polyfill with real hashing.
 *
 * Provides synchronous pure-JS implementations of SHA-256, SHA-1, and MD5
 * to support packages that rely on `crypto.createHash()`.
 *
 * These are not constant-time and should not be used for cryptographic
 * key derivation or signature verification on untrusted input, but they
 * are correct for non-security-critical uses (ETags, content-addressed
 * hashing, integrity checks of trusted data).
 *
 * `randomBytes` / `randomUUID` delegate to the global `crypto` object
 * (WebCrypto), which is cryptographically secure.
 */

import { createSha512Family, hashBlockSize, sha224InitialState } from './crypto-sha2.js';
import { Ripemd160 } from './crypto-ripemd160.js';
type Digestable = Uint8Array | string;

/** Supported hash algorithms. */
export type HashAlgorithm = 'sha256' | 'sha224' | 'sha384' | 'sha512' | 'sha512224' | 'sha512256' | 'sha1' | 'md5' | 'ripemd160' | 'rmd160' | 'ripemd';

/**
 * Convert a message to bytes.
 */
function toBytes(data: Digestable, encoding: string = 'utf8'): Uint8Array {
  if (data instanceof Uint8Array) return data;
  // Buffer is a Uint8Array but in some runtimes it ends up as a
  // detached view that doesn't pass the prototype check above
  // (subclass with overridden Symbol.toStringTag); fall back to a
  // duck-type check.
  if (data && typeof data === 'object' && typeof (data as { byteLength?: unknown }).byteLength === 'number' && typeof (data as ArrayBufferView).buffer === 'object') {
    const v = data as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  // KeyObject from createSecretKey carries the raw bytes under an
  // `export()` method; let it through transparently so HMAC sign
  // works with secret keys returned by the modern crypto API.
  if (data && typeof (data as unknown as { export?: unknown }).export === 'function') {
    const exp = (data as unknown as { export: () => Uint8Array }).export();
    if (exp instanceof Uint8Array) return exp;
  }
  if (typeof data !== 'string') {
    throw new TypeError('hash.update: data must be a string or Uint8Array');
  }
  if (encoding === 'hex') {
    const out = new Uint8Array(data.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(data.substr(i * 2, 2), 16);
    }
    return out;
  }
  if (encoding === 'base64') {
    const bin = atob(data);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new TextEncoder().encode(data);
}

/**
 * Convert a digest byte array to the requested output encoding.
 */
function encodeDigest(bytes: Uint8Array, encoding?: string): string | Uint8Array {
  if (!encoding) return bytes;
  if (encoding === 'hex') {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }
  if (encoding === 'base64') {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  if (encoding === 'base64url') {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  if (encoding === 'binary' || encoding === 'latin1') {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }
  throw new Error(`Unsupported digest encoding: ${encoding}`);
}

// ---------- SHA-256 ----------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INITIAL_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

class Sha256 {
  private h: Uint32Array;
  private buffer: Uint8Array;
  private bufferLen: number;
  private totalLen: number;
  private W: Uint32Array;

  constructor(initialState: Uint32Array = SHA256_INITIAL_H) {
    this.h = new Uint32Array(initialState);
    this.buffer = new Uint8Array(64);
    this.bufferLen = 0;
    this.totalLen = 0;
    this.W = new Uint32Array(64);
  }

  update(bytes: Uint8Array): void {
    this.totalLen += bytes.length;
    let offset = 0;

    // Fill partial buffer
    if (this.bufferLen > 0) {
      const need = 64 - this.bufferLen;
      const take = Math.min(need, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.bufferLen);
      this.bufferLen += take;
      offset = take;
      if (this.bufferLen === 64) {
        this.processBlock(this.buffer, 0);
        this.bufferLen = 0;
      }
    }

    // Process full blocks directly from input
    while (bytes.length - offset >= 64) {
      this.processBlock(bytes, offset);
      offset += 64;
    }

    // Buffer the remainder
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset));
      this.bufferLen = bytes.length - offset;
    }
  }

  digest(): Uint8Array {
    // Padding: append 0x80, then zeros, then 64-bit length
    const pad = new Uint8Array(this.bufferLen < 56 ? 64 - this.bufferLen : 128 - this.bufferLen);
    pad[0] = 0x80;
    const bitLenHigh = Math.floor(this.totalLen / 0x20000000) >>> 0;
    const bitLenLow = (this.totalLen * 8) >>> 0;
    const lenOffset = pad.length - 8;
    pad[lenOffset] = (bitLenHigh >>> 24) & 0xff;
    pad[lenOffset + 1] = (bitLenHigh >>> 16) & 0xff;
    pad[lenOffset + 2] = (bitLenHigh >>> 8) & 0xff;
    pad[lenOffset + 3] = bitLenHigh & 0xff;
    pad[lenOffset + 4] = (bitLenLow >>> 24) & 0xff;
    pad[lenOffset + 5] = (bitLenLow >>> 16) & 0xff;
    pad[lenOffset + 6] = (bitLenLow >>> 8) & 0xff;
    pad[lenOffset + 7] = bitLenLow & 0xff;
    this.update(pad);

    // Serialize state as big-endian
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      const v = this.h[i];
      out[i * 4] = (v >>> 24) & 0xff;
      out[i * 4 + 1] = (v >>> 16) & 0xff;
      out[i * 4 + 2] = (v >>> 8) & 0xff;
      out[i * 4 + 3] = v & 0xff;
    }
    return out;
  }

  private processBlock(block: Uint8Array, start: number): void {
    const W = this.W;
    for (let i = 0; i < 16; i++) {
      const j = start + i * 4;
      W[i] = (block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const w15 = W[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = W[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }

    let a = this.h[0], b = this.h[1], c = this.h[2], d = this.h[3];
    let e = this.h[4], f = this.h[5], g = this.h[6], h = this.h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    this.h[0] = (this.h[0] + a) | 0;
    this.h[1] = (this.h[1] + b) | 0;
    this.h[2] = (this.h[2] + c) | 0;
    this.h[3] = (this.h[3] + d) | 0;
    this.h[4] = (this.h[4] + e) | 0;
    this.h[5] = (this.h[5] + f) | 0;
    this.h[6] = (this.h[6] + g) | 0;
    this.h[7] = (this.h[7] + h) | 0;
  }
}

// ---------- SHA-1 ----------

class Sha1 {
  private h: Uint32Array;
  private buffer: Uint8Array;
  private bufferLen: number;
  private totalLen: number;
  private W: Uint32Array;

  constructor() {
    this.h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
    this.buffer = new Uint8Array(64);
    this.bufferLen = 0;
    this.totalLen = 0;
    this.W = new Uint32Array(80);
  }

  update(bytes: Uint8Array): void {
    this.totalLen += bytes.length;
    let offset = 0;
    if (this.bufferLen > 0) {
      const need = 64 - this.bufferLen;
      const take = Math.min(need, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.bufferLen);
      this.bufferLen += take;
      offset = take;
      if (this.bufferLen === 64) {
        this.processBlock(this.buffer, 0);
        this.bufferLen = 0;
      }
    }
    while (bytes.length - offset >= 64) {
      this.processBlock(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset));
      this.bufferLen = bytes.length - offset;
    }
  }

  digest(): Uint8Array {
    const pad = new Uint8Array(this.bufferLen < 56 ? 64 - this.bufferLen : 128 - this.bufferLen);
    pad[0] = 0x80;
    const bitLenHigh = Math.floor(this.totalLen / 0x20000000) >>> 0;
    const bitLenLow = (this.totalLen * 8) >>> 0;
    const lenOffset = pad.length - 8;
    pad[lenOffset] = (bitLenHigh >>> 24) & 0xff;
    pad[lenOffset + 1] = (bitLenHigh >>> 16) & 0xff;
    pad[lenOffset + 2] = (bitLenHigh >>> 8) & 0xff;
    pad[lenOffset + 3] = bitLenHigh & 0xff;
    pad[lenOffset + 4] = (bitLenLow >>> 24) & 0xff;
    pad[lenOffset + 5] = (bitLenLow >>> 16) & 0xff;
    pad[lenOffset + 6] = (bitLenLow >>> 8) & 0xff;
    pad[lenOffset + 7] = bitLenLow & 0xff;
    this.update(pad);

    const out = new Uint8Array(20);
    for (let i = 0; i < 5; i++) {
      const v = this.h[i];
      out[i * 4] = (v >>> 24) & 0xff;
      out[i * 4 + 1] = (v >>> 16) & 0xff;
      out[i * 4 + 2] = (v >>> 8) & 0xff;
      out[i * 4 + 3] = v & 0xff;
    }
    return out;
  }

  private processBlock(block: Uint8Array, start: number): void {
    const W = this.W;
    for (let i = 0; i < 16; i++) {
      const j = start + i * 4;
      W[i] = (block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3];
    }
    for (let i = 16; i < 80; i++) {
      const x = W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16];
      W[i] = (x << 1) | (x >>> 31);
    }

    let a = this.h[0], b = this.h[1], c = this.h[2], d = this.h[3], e = this.h[4];

    for (let i = 0; i < 80; i++) {
      let f: number, k: number;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + W[i]) | 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) | 0;
      b = a;
      a = temp;
    }

    this.h[0] = (this.h[0] + a) | 0;
    this.h[1] = (this.h[1] + b) | 0;
    this.h[2] = (this.h[2] + c) | 0;
    this.h[3] = (this.h[3] + d) | 0;
    this.h[4] = (this.h[4] + e) | 0;
  }
}

// ---------- MD5 ----------

const MD5_K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

const MD5_S = new Uint32Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

class Md5 {
  private h: Uint32Array;
  private buffer: Uint8Array;
  private bufferLen: number;
  private totalLen: number;
  private M: Uint32Array;

  constructor() {
    this.h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
    this.buffer = new Uint8Array(64);
    this.bufferLen = 0;
    this.totalLen = 0;
    this.M = new Uint32Array(16);
  }

  update(bytes: Uint8Array): void {
    this.totalLen += bytes.length;
    let offset = 0;
    if (this.bufferLen > 0) {
      const need = 64 - this.bufferLen;
      const take = Math.min(need, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.bufferLen);
      this.bufferLen += take;
      offset = take;
      if (this.bufferLen === 64) {
        this.processBlock(this.buffer, 0);
        this.bufferLen = 0;
      }
    }
    while (bytes.length - offset >= 64) {
      this.processBlock(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset));
      this.bufferLen = bytes.length - offset;
    }
  }

  digest(): Uint8Array {
    const pad = new Uint8Array(this.bufferLen < 56 ? 64 - this.bufferLen : 128 - this.bufferLen);
    pad[0] = 0x80;
    // MD5 uses LITTLE-endian length encoding
    const bitLenLow = (this.totalLen * 8) >>> 0;
    const bitLenHigh = Math.floor(this.totalLen / 0x20000000) >>> 0;
    const lenOffset = pad.length - 8;
    pad[lenOffset] = bitLenLow & 0xff;
    pad[lenOffset + 1] = (bitLenLow >>> 8) & 0xff;
    pad[lenOffset + 2] = (bitLenLow >>> 16) & 0xff;
    pad[lenOffset + 3] = (bitLenLow >>> 24) & 0xff;
    pad[lenOffset + 4] = bitLenHigh & 0xff;
    pad[lenOffset + 5] = (bitLenHigh >>> 8) & 0xff;
    pad[lenOffset + 6] = (bitLenHigh >>> 16) & 0xff;
    pad[lenOffset + 7] = (bitLenHigh >>> 24) & 0xff;
    this.update(pad);

    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) {
      const v = this.h[i];
      // MD5 outputs little-endian words
      out[i * 4] = v & 0xff;
      out[i * 4 + 1] = (v >>> 8) & 0xff;
      out[i * 4 + 2] = (v >>> 16) & 0xff;
      out[i * 4 + 3] = (v >>> 24) & 0xff;
    }
    return out;
  }

  private processBlock(block: Uint8Array, start: number): void {
    const M = this.M;
    for (let i = 0; i < 16; i++) {
      const j = start + i * 4;
      // Little-endian word load
      M[i] = block[j] | (block[j + 1] << 8) | (block[j + 2] << 16) | (block[j + 3] << 24);
    }

    let a = this.h[0], b = this.h[1], c = this.h[2], d = this.h[3];

    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const temp = d;
      d = c;
      c = b;
      const sum = (a + f + MD5_K[i] + M[g]) | 0;
      const s = MD5_S[i];
      b = (b + ((sum << s) | (sum >>> (32 - s)))) | 0;
      a = temp;
    }

    this.h[0] = (this.h[0] + a) | 0;
    this.h[1] = (this.h[1] + b) | 0;
    this.h[2] = (this.h[2] + c) | 0;
    this.h[3] = (this.h[3] + d) | 0;
  }
}

// ---------- Public API ----------

interface HashInstance {
  update(data: Digestable, encoding?: string): HashInstance;
  digest(encoding?: string): string | Uint8Array;
}

/**
 * Create a Hash instance matching Node.js crypto.createHash() API.
 */
export function createHash(algorithm: string): HashInstance {
  const algo = algorithm.toLowerCase().replace(/-/g, '') as HashAlgorithm;
  let impl: { update(bytes: Uint8Array): void; digest(): Uint8Array };
  const wide = createSha512Family(algo);
  if (wide) impl = wide;
  else if (algo === 'sha256') impl = new Sha256();
  else if (algo === 'sha224') {
    // SHA-256's compression function from a different initial state, cut to 28 bytes.
    const inner = new Sha256(sha224InitialState());
    impl = { update: (bytes) => inner.update(bytes), digest: () => inner.digest().slice(0, 28) };
  }
  else if (algo === 'sha1') impl = new Sha1();
  else if (algo === 'md5') impl = new Md5();
  // OpenSSL's names for it: ripemd160, rmd160, ripemd.
  else if (algo === 'ripemd160' || algo === 'rmd160' || algo === 'ripemd') impl = new Ripemd160();
  else throw new Error(`Unsupported hash algorithm: ${algorithm}`);

  let finalized = false;

  const instance: HashInstance = {
    update(data: Digestable, encoding?: string) {
      if (finalized) throw new Error('Hash already finalized');
      impl.update(toBytes(data, encoding));
      return instance;
    },
    digest(encoding?: string) {
      if (finalized) throw new Error('Hash already finalized');
      finalized = true;
      return encodeDigest(impl.digest(), encoding);
    },
  };
  return instance;
}

/**
 * Create an Hmac instance matching Node.js crypto.createHmac() API.
 *
 * HMAC: H(K' || H(K' || ipad || message)) where K' is the key padded
 * to block size and ipad/opad are fixed constants.
 */
export function createHmac(algorithm: string, key: Digestable): HashInstance {
  const algo = algorithm.toLowerCase().replace(/-/g, '') as HashAlgorithm;
  // SHA-384/512 compress 128-byte blocks; padding the key to 64 gives a wrong MAC.
  const blockSize = hashBlockSize(algo);
  const keyBytes = toBytes(key);

  // Key preparation: if longer than block, hash it; pad with zeros.
  let keyPadded: Uint8Array;
  if (keyBytes.length > blockSize) {
    const inner = createHash(algo);
    inner.update(keyBytes);
    keyPadded = inner.digest() as Uint8Array;
    const padded = new Uint8Array(blockSize);
    padded.set(keyPadded);
    keyPadded = padded;
  } else {
    keyPadded = new Uint8Array(blockSize);
    keyPadded.set(keyBytes);
  }

  const innerKey = new Uint8Array(blockSize);
  const outerKey = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    innerKey[i] = keyPadded[i] ^ 0x36;
    outerKey[i] = keyPadded[i] ^ 0x5c;
  }

  const innerHash = createHash(algo);
  innerHash.update(innerKey);

  let finalized = false;

  const instance: HashInstance = {
    update(data: Digestable, encoding?: string) {
      if (finalized) throw new Error('Hmac already finalized');
      innerHash.update(toBytes(data, encoding));
      return instance;
    },
    digest(encoding?: string) {
      if (finalized) throw new Error('Hmac already finalized');
      finalized = true;
      const innerDigest = innerHash.digest() as Uint8Array;
      const outerHash = createHash(algo);
      outerHash.update(outerKey);
      outerHash.update(innerDigest);
      return outerHash.digest(encoding);
    },
  };
  return instance;
}

/**
 * Return cryptographically secure random bytes via WebCrypto.
 */
export function randomBytes(
  size: number,
  callback?: (err: Error | null, bytes: Uint8Array) => void
): Uint8Array {
  const out = new Uint8Array(size);
  (globalThis.crypto as Crypto).getRandomValues(out);
  if (callback) {
    queueMicrotask(() => callback(null, out));
  }
  return out;
}

/**
 * Fill an existing buffer with cryptographically secure random bytes.
 * Matches Node's `crypto.randomFillSync(buf[, offset[, size]])`.
 */
export function randomFillSync(
  buf: Uint8Array,
  offset: number = 0,
  size?: number
): Uint8Array {
  const length = size ?? buf.length - offset;
  const view = buf.subarray(offset, offset + length);
  (globalThis.crypto as Crypto).getRandomValues(view);
  return buf;
}

/**
 * Async version of randomFillSync.
 */
export function randomFill(
  buf: Uint8Array,
  offsetOrCb: number | ((err: Error | null, buf: Uint8Array) => void),
  sizeOrCb?: number | ((err: Error | null, buf: Uint8Array) => void),
  cb?: (err: Error | null, buf: Uint8Array) => void
): void {
  let offset = 0;
  let size: number | undefined;
  let callback: (err: Error | null, buf: Uint8Array) => void;

  if (typeof offsetOrCb === 'function') {
    callback = offsetOrCb;
  } else {
    offset = offsetOrCb;
    if (typeof sizeOrCb === 'function') {
      callback = sizeOrCb;
    } else {
      size = sizeOrCb;
      callback = cb!;
    }
  }

  try {
    randomFillSync(buf, offset, size);
    queueMicrotask(() => callback(null, buf));
  } catch (err) {
    queueMicrotask(() => callback(err as Error, buf));
  }
}

/**
 * Return a cryptographically secure random integer in the range
 * [min, max) or [0, max) if min is omitted. Matches Node's API.
 */
export function randomInt(
  minOrMax: number,
  maxOrCb?: number | ((err: Error | null, n: number) => void),
  cb?: (err: Error | null, n: number) => void
): number {
  let min: number;
  let max: number;
  let callback: ((err: Error | null, n: number) => void) | undefined;

  if (typeof maxOrCb === 'number') {
    min = minOrMax;
    max = maxOrCb;
    callback = cb;
  } else {
    min = 0;
    max = minOrMax;
    callback = maxOrCb;
  }

  if (!Number.isInteger(min) || !Number.isInteger(max) || max <= min) {
    throw new RangeError('randomInt: invalid range');
  }

  const range = max - min;
  // Use rejection sampling to avoid modulo bias
  const maxUint32 = 0xffffffff;
  const limit = Math.floor((maxUint32 + 1) / range) * range;
  const buf = new Uint32Array(1);
  let n: number;
  do {
    (globalThis.crypto as Crypto).getRandomValues(buf);
    n = buf[0];
  } while (n >= limit);

  const result = min + (n % range);
  if (callback) {
    queueMicrotask(() => callback(null, result));
  }
  return result;
}

/**
 * Return a random UUID v4 via WebCrypto.
 */
export function randomUUID(): string {
  return (globalThis.crypto as Crypto).randomUUID();
}

/**
 * Constant-time comparison of two byte arrays. Returns true iff the
 * arrays are the same length and contain the same bytes.
 *
 * Matches Node's `crypto.timingSafeEqual(a, b)` but throws on length
 * mismatch to match Node's behavior exactly.
 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    throw new RangeError('Input buffers must have the same byte length');
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * PBKDF2 synchronous implementation (RFC 2898).
 *
 * Derives a key from a password and salt using HMAC as the pseudo-random
 * function. Supports sha256, sha1, and md5 (which is the hash universe
 * our createHmac supports).
 */
export function pbkdf2Sync(
  password: Digestable,
  salt: Digestable,
  iterations: number,
  keylen: number,
  digest: string
): Uint8Array {
  if (iterations <= 0) throw new Error('iterations must be positive');
  if (keylen <= 0) throw new Error('keylen must be positive');

  const passwordBytes = toBytes(password);
  const saltBytes = toBytes(salt);
  const algo = digest.toLowerCase().replace(/-/g, '');
  // Whatever createHash implements, PBKDF2 can run over.
  let hashLen: number;
  try { hashLen = (createHash(algo).digest() as Uint8Array).length; }
  catch { throw new Error(`Unsupported digest: ${digest}`); }

  // Block counter is big-endian 4-byte integer
  const l = Math.ceil(keylen / hashLen);
  const result = new Uint8Array(l * hashLen);

  // Pre-compute the HMAC of password (reused for all blocks).
  // Node/OpenSSL optimizes this way; we don't (re-create HMAC each time)
  // because our HMAC API doesn't expose key reuse. Still fast enough.
  for (let i = 1; i <= l; i++) {
    const blockIdx = new Uint8Array(4);
    blockIdx[0] = (i >>> 24) & 0xff;
    blockIdx[1] = (i >>> 16) & 0xff;
    blockIdx[2] = (i >>> 8) & 0xff;
    blockIdx[3] = i & 0xff;

    // U_1 = HMAC(password, salt || blockIdx)
    let u = createHmac(algo, passwordBytes);
    u.update(saltBytes);
    u.update(blockIdx);
    let uBytes = u.digest() as Uint8Array;
    const tBlock = new Uint8Array(uBytes);

    // U_j = HMAC(password, U_{j-1}), T_i = U_1 XOR U_2 XOR ...
    for (let j = 2; j <= iterations; j++) {
      u = createHmac(algo, passwordBytes);
      u.update(uBytes);
      uBytes = u.digest() as Uint8Array;
      for (let k = 0; k < hashLen; k++) {
        tBlock[k] ^= uBytes[k];
      }
    }

    result.set(tBlock, (i - 1) * hashLen);
  }

  return result.subarray(0, keylen);
}

/**
 * Async PBKDF2 matching Node's callback API. The callback is invoked
 * on the next microtask with the derived key.
 */
export function pbkdf2(
  password: Digestable,
  salt: Digestable,
  iterations: number,
  keylen: number,
  digest: string,
  callback: (err: Error | null, derivedKey: Uint8Array) => void
): void {
  try {
    const key = pbkdf2Sync(password, salt, iterations, keylen, digest);
    queueMicrotask(() => callback(null, key));
  } catch (err) {
    queueMicrotask(() => callback(err as Error, new Uint8Array(0)));
  }
}
