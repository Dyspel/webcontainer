/**
 * Synchronous AES cipher implementation for Node's `crypto.createCipheriv` /
 * `createDecipheriv`. Supports AES-128/192/256 in CBC and CTR modes.
 *
 * WebCrypto would be more correct, but it's async — and Node's Cipher API is
 * synchronous (update/final return bytes immediately). A pure-JS AES core
 * lets us match the expected API without buffering everything until final().
 *
 * Not constant-time. Not intended for high-throughput or for code that
 * processes attacker-controlled ciphertext under a secret key for which
 * timing leaks matter. Suitable for the common case: encrypting/decrypting
 * small config blobs with a known key.
 */

// ---------------------------------------------------------------------------
//   AES core (block-level ECB) — compact, not optimized for bulk throughput
// ---------------------------------------------------------------------------

const SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const INV_SBOX = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[SBOX[i]] = i;
  return t;
})();

const RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36, 0x6c, 0xd8, 0xab, 0x4d, 0x9a]);

function xtime(a: number): number {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function keyExpansion(key: Uint8Array): Uint8Array {
  const Nk = key.length >>> 2;
  const Nr = Nk + 6;
  const totalWords = 4 * (Nr + 1);
  const w = new Uint8Array(totalWords * 4);
  w.set(key);
  let i = Nk;
  while (i < totalWords) {
    let t0 = w[(i - 1) * 4];
    let t1 = w[(i - 1) * 4 + 1];
    let t2 = w[(i - 1) * 4 + 2];
    let t3 = w[(i - 1) * 4 + 3];
    if (i % Nk === 0) {
      const tmp = t0; t0 = SBOX[t1] ^ RCON[i / Nk - 1];
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[tmp];
    } else if (Nk > 6 && i % Nk === 4) {
      t0 = SBOX[t0]; t1 = SBOX[t1]; t2 = SBOX[t2]; t3 = SBOX[t3];
    }
    w[i * 4] = w[(i - Nk) * 4] ^ t0;
    w[i * 4 + 1] = w[(i - Nk) * 4 + 1] ^ t1;
    w[i * 4 + 2] = w[(i - Nk) * 4 + 2] ^ t2;
    w[i * 4 + 3] = w[(i - Nk) * 4 + 3] ^ t3;
    i++;
  }
  return w;
}

function encryptBlock(state: Uint8Array, rk: Uint8Array): void {
  const Nr = (rk.length / 16) - 1;
  // AddRoundKey round 0
  for (let i = 0; i < 16; i++) state[i] ^= rk[i];
  for (let round = 1; round < Nr; round++) {
    // SubBytes + ShiftRows
    const s = new Uint8Array(16);
    s[0] = SBOX[state[0]];  s[4] = SBOX[state[4]];  s[8]  = SBOX[state[8]];   s[12] = SBOX[state[12]];
    s[1] = SBOX[state[5]];  s[5] = SBOX[state[9]];  s[9]  = SBOX[state[13]];  s[13] = SBOX[state[1]];
    s[2] = SBOX[state[10]]; s[6] = SBOX[state[14]]; s[10] = SBOX[state[2]];   s[14] = SBOX[state[6]];
    s[3] = SBOX[state[15]]; s[7] = SBOX[state[3]];  s[11] = SBOX[state[7]];   s[15] = SBOX[state[11]];
    // MixColumns
    for (let c = 0; c < 4; c++) {
      const a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
      state[c * 4]     = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
      state[c * 4 + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
      state[c * 4 + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
      state[c * 4 + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
    }
    for (let i = 0; i < 16; i++) state[i] ^= rk[round * 16 + i];
  }
  // Final round (no MixColumns)
  const s = new Uint8Array(16);
  s[0] = SBOX[state[0]];  s[4] = SBOX[state[4]];  s[8]  = SBOX[state[8]];   s[12] = SBOX[state[12]];
  s[1] = SBOX[state[5]];  s[5] = SBOX[state[9]];  s[9]  = SBOX[state[13]];  s[13] = SBOX[state[1]];
  s[2] = SBOX[state[10]]; s[6] = SBOX[state[14]]; s[10] = SBOX[state[2]];   s[14] = SBOX[state[6]];
  s[3] = SBOX[state[15]]; s[7] = SBOX[state[3]];  s[11] = SBOX[state[7]];   s[15] = SBOX[state[11]];
  for (let i = 0; i < 16; i++) state[i] = s[i] ^ rk[Nr * 16 + i];
}

/**
 * GF(2^8) multiply by a small constant — canonical bit-decomposition
 * of the AES InvMixColumns multipliers (0x09, 0x0b, 0x0d, 0x0e).
 * Each multiplier is decomposed into a sum of powers of 2 (i.e.,
 * xtime applications) via its binary representation.
 */
function gmul9(a: number): number  { const x2 = xtime(a), x4 = xtime(x2), x8 = xtime(x4); return x8 ^ a; }
function gmul11(a: number): number { const x2 = xtime(a), x4 = xtime(x2), x8 = xtime(x4); return x8 ^ x2 ^ a; }
function gmul13(a: number): number { const x2 = xtime(a), x4 = xtime(x2), x8 = xtime(x4); return x8 ^ x4 ^ a; }
function gmul14(a: number): number { const x2 = xtime(a), x4 = xtime(x2), x8 = xtime(x4); return x8 ^ x4 ^ x2; }

function decryptBlock(state: Uint8Array, rk: Uint8Array): void {
  const Nr = (rk.length / 16) - 1;
  for (let i = 0; i < 16; i++) state[i] ^= rk[Nr * 16 + i];
  for (let round = Nr - 1; round > 0; round--) {
    // InvShiftRows + InvSubBytes
    const s = new Uint8Array(16);
    s[0] = INV_SBOX[state[0]];  s[4] = INV_SBOX[state[4]];  s[8]  = INV_SBOX[state[8]];   s[12] = INV_SBOX[state[12]];
    s[1] = INV_SBOX[state[13]]; s[5] = INV_SBOX[state[1]];  s[9]  = INV_SBOX[state[5]];   s[13] = INV_SBOX[state[9]];
    s[2] = INV_SBOX[state[10]]; s[6] = INV_SBOX[state[14]]; s[10] = INV_SBOX[state[2]];   s[14] = INV_SBOX[state[6]];
    s[3] = INV_SBOX[state[7]];  s[7] = INV_SBOX[state[11]]; s[11] = INV_SBOX[state[15]];  s[15] = INV_SBOX[state[3]];
    for (let i = 0; i < 16; i++) state[i] = s[i] ^ rk[round * 16 + i];
    // InvMixColumns — direct 14/11/13/9 multiply via the gmul* helpers
    // above. The "compact" XOR-trick formula previously used here was
    // incorrect (missing 8*t and 4*(a0^a2) terms in each row), so
    // decryption garbage'd the plaintext and triggered "Invalid PKCS7
    // padding" on every round-trip.
    for (let c = 0; c < 4; c++) {
      const a0 = state[c * 4], a1 = state[c * 4 + 1], a2 = state[c * 4 + 2], a3 = state[c * 4 + 3];
      state[c * 4]     = gmul14(a0) ^ gmul11(a1) ^ gmul13(a2) ^ gmul9(a3);
      state[c * 4 + 1] = gmul9(a0)  ^ gmul14(a1) ^ gmul11(a2) ^ gmul13(a3);
      state[c * 4 + 2] = gmul13(a0) ^ gmul9(a1)  ^ gmul14(a2) ^ gmul11(a3);
      state[c * 4 + 3] = gmul11(a0) ^ gmul13(a1) ^ gmul9(a2)  ^ gmul14(a3);
    }
  }
  // Final round (no InvMixColumns)
  const s = new Uint8Array(16);
  s[0] = INV_SBOX[state[0]];  s[4] = INV_SBOX[state[4]];  s[8]  = INV_SBOX[state[8]];   s[12] = INV_SBOX[state[12]];
  s[1] = INV_SBOX[state[13]]; s[5] = INV_SBOX[state[1]];  s[9]  = INV_SBOX[state[5]];   s[13] = INV_SBOX[state[9]];
  s[2] = INV_SBOX[state[10]]; s[6] = INV_SBOX[state[14]]; s[10] = INV_SBOX[state[2]];   s[14] = INV_SBOX[state[6]];
  s[3] = INV_SBOX[state[7]];  s[7] = INV_SBOX[state[11]]; s[11] = INV_SBOX[state[15]];  s[15] = INV_SBOX[state[3]];
  for (let i = 0; i < 16; i++) state[i] = s[i] ^ rk[i];
}

// ---------------------------------------------------------------------------
//   Cipher / Decipher — Node-compatible update/final interface
// ---------------------------------------------------------------------------

type Mode = 'cbc' | 'ctr';

function parseAlgorithm(algo: string): { keyBits: 128 | 192 | 256; mode: Mode } {
  const m = algo.toLowerCase().match(/^aes-(128|192|256)-(cbc|ctr)$/);
  if (!m) {
    throw new Error(
      `Unsupported cipher '${algo}'. Supported: aes-{128,192,256}-{cbc,ctr}. ` +
      `For GCM or asymmetric ciphers, use crypto.webcrypto.subtle.`
    );
  }
  return { keyBits: parseInt(m[1], 10) as 128 | 192 | 256, mode: m[2] as Mode };
}

function toBytes(data: string | Uint8Array, encoding?: string): Uint8Array {
  if (typeof data !== 'string') return data;
  if (encoding === 'hex') {
    const out = new Uint8Array(data.length >>> 1);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(data.substr(i * 2, 2), 16);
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

function encodeOut(bytes: Uint8Array, encoding?: string): string | Uint8Array {
  if (!encoding) return bytes;
  if (encoding === 'hex') {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
    return s;
  }
  if (encoding === 'base64') {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  return new TextDecoder().decode(bytes);
}

class CipherBase {
  protected rk: Uint8Array;
  protected mode: Mode;
  protected iv: Uint8Array;
  protected buffer: Uint8Array = new Uint8Array(0);
  protected isEncrypt: boolean;
  /** CTR keystream remainder (bytes from previously-generated block). */
  protected ctrBlock: Uint8Array = new Uint8Array(0);
  /** CBC running state (previous ciphertext block, or IV). */
  protected prev: Uint8Array;

  constructor(key: Uint8Array, iv: Uint8Array, mode: Mode, isEncrypt: boolean) {
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
      throw new Error(`Invalid key length ${key.length}; expected 16, 24, or 32`);
    }
    if (iv.length !== 16) throw new Error(`Invalid IV length ${iv.length}; expected 16`);
    this.rk = keyExpansion(key);
    this.iv = new Uint8Array(iv);
    this.prev = new Uint8Array(iv);
    this.mode = mode;
    this.isEncrypt = isEncrypt;
  }

  private concat(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a); out.set(b, a.length);
    return out;
  }

  update(data: string | Uint8Array, inEncoding?: string, outEncoding?: string): string | Uint8Array {
    const bytes = toBytes(data, inEncoding);
    if (this.mode === 'ctr') {
      const out = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) {
        if (this.ctrBlock.length === 0) {
          const block = new Uint8Array(this.prev);
          encryptBlock(block, this.rk);
          this.ctrBlock = block;
          // Increment counter (big-endian over the whole 16 bytes)
          for (let j = 15; j >= 0; j--) {
            this.prev[j] = (this.prev[j] + 1) & 0xff;
            if (this.prev[j] !== 0) break;
          }
        }
        out[i] = bytes[i] ^ this.ctrBlock[0];
        this.ctrBlock = this.ctrBlock.subarray(1);
      }
      return encodeOut(out, outEncoding);
    }
    // CBC: process full 16-byte blocks; stash remainder for next update/final.
    const all = this.concat(this.buffer, bytes);
    const fullBlocks = Math.floor(all.length / 16);
    // For decrypt, hold back the last block so final() can strip padding
    const keep = this.isEncrypt ? fullBlocks : Math.max(fullBlocks - 1, 0);
    const out = new Uint8Array(keep * 16);
    for (let b = 0; b < keep; b++) {
      const blk = all.slice(b * 16, (b + 1) * 16);
      if (this.isEncrypt) {
        for (let i = 0; i < 16; i++) blk[i] ^= this.prev[i];
        encryptBlock(blk, this.rk);
        this.prev = blk;
      } else {
        const ct = new Uint8Array(blk);
        decryptBlock(blk, this.rk);
        for (let i = 0; i < 16; i++) blk[i] ^= this.prev[i];
        this.prev = ct;
      }
      out.set(blk, b * 16);
    }
    this.buffer = all.slice(keep * 16);
    return encodeOut(out, outEncoding);
  }

  final(outEncoding?: string): string | Uint8Array {
    if (this.mode === 'ctr') {
      return encodeOut(new Uint8Array(0), outEncoding);
    }
    if (this.isEncrypt) {
      // PKCS7 pad and encrypt the final block
      const pad = 16 - this.buffer.length;
      const blk = new Uint8Array(16);
      blk.set(this.buffer);
      for (let i = this.buffer.length; i < 16; i++) blk[i] = pad;
      for (let i = 0; i < 16; i++) blk[i] ^= this.prev[i];
      encryptBlock(blk, this.rk);
      return encodeOut(blk, outEncoding);
    }
    // Decrypt the last block and strip PKCS7 padding
    if (this.buffer.length !== 16) throw new Error('Invalid ciphertext length (not multiple of 16)');
    const blk = new Uint8Array(this.buffer);
    const ct = new Uint8Array(blk);
    decryptBlock(blk, this.rk);
    for (let i = 0; i < 16; i++) blk[i] ^= this.prev[i];
    this.prev = ct;
    const pad = blk[15];
    if (pad < 1 || pad > 16) throw new Error('Invalid PKCS7 padding');
    for (let i = 16 - pad; i < 16; i++) {
      if (blk[i] !== pad) throw new Error('Invalid PKCS7 padding');
    }
    return encodeOut(blk.slice(0, 16 - pad), outEncoding);
  }

  /** Node's Cipher#setAutoPadding (stub — we always pad). */
  setAutoPadding(_on: boolean): this {
    return this;
  }
}

/**
 * ⚠ SECURITY: pure-JS AES is NOT constant-time. Key-dependent timing can
 * be observed by an attacker who controls the input. Do not use for:
 *   - encrypting attacker-influenced data under long-lived secret keys
 *   - authentication tokens or password material
 *   - anything where timing side-channels matter
 *
 * For sensitive work, use `crypto.webcrypto.subtle.encrypt` — WebCrypto
 * runs in native code with hardware acceleration and side-channel hardening.
 *
 * Supported: aes-{128,192,256}-{cbc,ctr}. GCM / authenticated modes are
 * not implemented here; use webcrypto.subtle for those.
 */
function validateKeyForAlgo(algo: string, keyBits: number, keyBytes: number): void {
  const expected = keyBits / 8;
  if (keyBytes !== expected) {
    throw new Error(`Invalid key length ${keyBytes} for ${algo}; expected ${expected} bytes`);
  }
}

export function createCipheriv(
  algorithm: string,
  key: Uint8Array | string,
  iv: Uint8Array | string
): CipherBase {
  const { keyBits, mode } = parseAlgorithm(algorithm);
  const keyBytes = toBytes(key);
  validateKeyForAlgo(algorithm, keyBits, keyBytes.length);
  return new CipherBase(keyBytes, toBytes(iv), mode, true);
}

/** See {@link createCipheriv} — same timing caveats apply. */
export function createDecipheriv(
  algorithm: string,
  key: Uint8Array | string,
  iv: Uint8Array | string
): CipherBase {
  const { keyBits, mode } = parseAlgorithm(algorithm);
  const keyBytes = toBytes(key);
  validateKeyForAlgo(algorithm, keyBits, keyBytes.length);
  return new CipherBase(keyBytes, toBytes(iv), mode, false);
}

// ---------------------------------------------------------------------------
//   Key / sign — minimal wrappers over WebCrypto
// ---------------------------------------------------------------------------

/**
 * Asymmetric key + sign/verify. RSA PKCS#1-v1.5 with SHA-256 is implemented
 * synchronously via crypto-rsa.ts (pure-JS BigInt modPow). ECDSA / EdDSA still
 * throw with an actionable WebCrypto-pointer error; the dominant JWT use case
 * (RS256) works end-to-end.
 */
import {
  parsePrivPem, parsePubPem,
  rsaSignPkcs1v15, rsaVerifyPkcs1v15,
  type RsaPrivKey, type RsaPubKey,
} from './crypto-rsa.js';

export interface RsaKeyObject {
  type: 'private' | 'public';
  asymmetricKeyType: 'rsa';
  _material: RsaPrivKey | RsaPubKey;
}

function pemFromInput(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input && typeof (input as { key?: unknown }).key === 'string') return (input as { key: string }).key;
  if (input instanceof Uint8Array) return new TextDecoder().decode(input);
  throw new TypeError('Expected PEM string, { key: PEM }, or Uint8Array');
}

function dataToBytes(d: unknown): Uint8Array {
  if (d instanceof Uint8Array) return d;
  if (typeof d === 'string') return new TextEncoder().encode(d);
  if (d && typeof (d as { buffer?: ArrayBufferLike }).buffer !== 'undefined') {
    const v = d as { buffer: ArrayBufferLike; byteOffset?: number; byteLength: number };
    return new Uint8Array(v.buffer, v.byteOffset ?? 0, v.byteLength);
  }
  throw new TypeError('Expected string or BufferSource');
}

function keyToPriv(key: unknown): RsaPrivKey {
  if (key && typeof key === 'object' && (key as RsaKeyObject).asymmetricKeyType === 'rsa' && (key as RsaKeyObject).type === 'private') {
    return (key as RsaKeyObject)._material as RsaPrivKey;
  }
  return parsePrivPem(pemFromInput(key));
}

function keyToPub(key: unknown): RsaPubKey {
  if (key && typeof key === 'object' && (key as RsaKeyObject).asymmetricKeyType === 'rsa') {
    return (key as RsaKeyObject)._material as RsaPubKey;
  }
  return parsePubPem(pemFromInput(key));
}

export function createPrivateKey(input: unknown): RsaKeyObject {
  return { type: 'private', asymmetricKeyType: 'rsa', _material: parsePrivPem(pemFromInput(input)) };
}

export function createPublicKey(input: unknown): RsaKeyObject {
  return { type: 'public', asymmetricKeyType: 'rsa', _material: parsePubPem(pemFromInput(input)) };
}

export function sign(algo: string | null, data: Uint8Array | string, key: unknown): Uint8Array {
  // Node accepts `null` for the algo when key carries a default. For our RSA
  // path we always need a hash; default to sha256 (the JWT/JWS workhorse).
  const a = algo ?? 'sha256';
  return rsaSignPkcs1v15(a, dataToBytes(data), keyToPriv(key));
}

export function verify(algo: string | null, data: Uint8Array | string, key: unknown, signature: Uint8Array): boolean {
  const a = algo ?? 'sha256';
  const sig = signature instanceof Uint8Array ? signature : new Uint8Array(signature as ArrayBufferLike);
  return rsaVerifyPkcs1v15(a, dataToBytes(data), sig, keyToPub(key));
}
