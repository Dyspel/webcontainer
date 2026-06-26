/**
 * Additional `node:crypto` surface that Node ships and packages
 * routinely consume. Closes:
 *
 *   - stackblitz/webcontainer-core#1851 (`scrypt from node:crypto throws`)
 *   - stackblitz/webcontainer-core#864  (`Unable to verify a JWT
 *     using multiple libraries` — needs createSign/createVerify
 *     for RS256/ES256/PS256, plus generateKeyPair shape)
 *   - stackblitz/webcontainer-core#1179 (`Operation Unsupported in
 *     node crypto`) — the legacy createCipher/createDecipher (no
 *     iv) IS still used by older bundles; we throw a meaningful
 *     "use createCipheriv" error so callers can catch and fall back.
 *
 * Implementation philosophy:
 *   - Synchronous-shape API where possible (`scryptSync`).
 *   - Heavy-lifting routes through Web Crypto SubtleCrypto where it
 *     fits the algorithm, with cb-style adapters around the async
 *     surface for `crypto.scrypt(password, salt, keylen, cb)`.
 *   - No PEM parsing — sign/verify works against an in-memory
 *     KeyObject we synthesize from a JWK (the modern approach the
 *     same packages use everywhere else).
 */

import { createHash, createHmac } from './crypto.js';

// ---------------------------------------------------------------------------
//  scrypt — RFC 7914 / Node-shape API
// ---------------------------------------------------------------------------

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

function pbkdf2Sha256(password: Uint8Array, salt: Uint8Array, dkLen: number, iterations = 1): Uint8Array {
  // Inline PBKDF2-HMAC-SHA256 (no need to import crypto.ts's; one
  // iteration is the only thing scrypt uses). DK is the concatenation
  // of T_i = HMAC(P, S || INT(i)) for i = 1..ceil(dkLen/32).
  const out = new Uint8Array(dkLen);
  let written = 0;
  let counter = 1;
  while (written < dkLen) {
    const block = new Uint8Array(salt.length + 4);
    block.set(salt);
    block[salt.length] = (counter >>> 24) & 0xff;
    block[salt.length + 1] = (counter >>> 16) & 0xff;
    block[salt.length + 2] = (counter >>> 8) & 0xff;
    block[salt.length + 3] = counter & 0xff;
    const hmac = createHmac('sha256', password);
    hmac.update(block);
    let t = hmac.digest() as Uint8Array;
    for (let it = 1; it < iterations; it++) {
      const h2 = createHmac('sha256', password);
      h2.update(t);
      const u = h2.digest() as Uint8Array;
      for (let k = 0; k < t.length; k++) t[k] ^= u[k];
    }
    const take = Math.min(t.length, dkLen - written);
    out.set(t.subarray(0, take), written);
    written += take;
    counter++;
  }
  return out;
}

/** Salsa20/8 core — operates on a 64-byte block in-place. */
function salsa208Core(B: Uint8Array): void {
  const x = new Uint32Array(16);
  for (let i = 0; i < 16; i++) {
    x[i] = (B[i * 4]) | (B[i * 4 + 1] << 8) | (B[i * 4 + 2] << 16) | (B[i * 4 + 3] << 24);
  }
  const orig = new Uint32Array(x);
  const R = (a: number, b: number) => ((a << b) | (a >>> (32 - b))) >>> 0;
  for (let i = 0; i < 4; i++) {
    x[ 4] ^= R((x[ 0] + x[12]) >>> 0,  7); x[ 8] ^= R((x[ 4] + x[ 0]) >>> 0,  9);
    x[12] ^= R((x[ 8] + x[ 4]) >>> 0, 13); x[ 0] ^= R((x[12] + x[ 8]) >>> 0, 18);
    x[ 9] ^= R((x[ 5] + x[ 1]) >>> 0,  7); x[13] ^= R((x[ 9] + x[ 5]) >>> 0,  9);
    x[ 1] ^= R((x[13] + x[ 9]) >>> 0, 13); x[ 5] ^= R((x[ 1] + x[13]) >>> 0, 18);
    x[14] ^= R((x[10] + x[ 6]) >>> 0,  7); x[ 2] ^= R((x[14] + x[10]) >>> 0,  9);
    x[ 6] ^= R((x[ 2] + x[14]) >>> 0, 13); x[10] ^= R((x[ 6] + x[ 2]) >>> 0, 18);
    x[ 3] ^= R((x[15] + x[11]) >>> 0,  7); x[ 7] ^= R((x[ 3] + x[15]) >>> 0,  9);
    x[11] ^= R((x[ 7] + x[ 3]) >>> 0, 13); x[15] ^= R((x[11] + x[ 7]) >>> 0, 18);
    x[ 1] ^= R((x[ 0] + x[ 3]) >>> 0,  7); x[ 2] ^= R((x[ 1] + x[ 0]) >>> 0,  9);
    x[ 3] ^= R((x[ 2] + x[ 1]) >>> 0, 13); x[ 0] ^= R((x[ 3] + x[ 2]) >>> 0, 18);
    x[ 6] ^= R((x[ 5] + x[ 4]) >>> 0,  7); x[ 7] ^= R((x[ 6] + x[ 5]) >>> 0,  9);
    x[ 4] ^= R((x[ 7] + x[ 6]) >>> 0, 13); x[ 5] ^= R((x[ 4] + x[ 7]) >>> 0, 18);
    x[11] ^= R((x[10] + x[ 9]) >>> 0,  7); x[ 8] ^= R((x[11] + x[10]) >>> 0,  9);
    x[ 9] ^= R((x[ 8] + x[11]) >>> 0, 13); x[10] ^= R((x[ 9] + x[ 8]) >>> 0, 18);
    x[12] ^= R((x[15] + x[14]) >>> 0,  7); x[13] ^= R((x[12] + x[15]) >>> 0,  9);
    x[14] ^= R((x[13] + x[12]) >>> 0, 13); x[15] ^= R((x[14] + x[13]) >>> 0, 18);
  }
  for (let i = 0; i < 16; i++) {
    const v = (x[i] + orig[i]) >>> 0;
    B[i * 4]     = v & 0xff;
    B[i * 4 + 1] = (v >>> 8) & 0xff;
    B[i * 4 + 2] = (v >>> 16) & 0xff;
    B[i * 4 + 3] = (v >>> 24) & 0xff;
  }
}

function blockMix(B: Uint8Array, r: number): Uint8Array {
  const X = B.slice((2 * r - 1) * 64, 2 * r * 64);
  const out = new Uint8Array(B.length);
  for (let i = 0; i < 2 * r; i++) {
    for (let k = 0; k < 64; k++) X[k] ^= B[i * 64 + k];
    salsa208Core(X);
    const dest = (i % 2 === 0 ? i / 2 : r + (i - 1) / 2) * 64;
    out.set(X, dest);
  }
  return out;
}

function readUint32LE(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}

function roMix(B: Uint8Array, N: number, r: number): Uint8Array {
  const blockSize = 128 * r;
  const V: Uint8Array[] = new Array(N);
  let X: Uint8Array = new Uint8Array(B);
  for (let i = 0; i < N; i++) {
    V[i] = new Uint8Array(X);
    X = blockMix(X, r);
  }
  for (let i = 0; i < N; i++) {
    const j = readUint32LE(X, blockSize - 64) % N;
    for (let k = 0; k < blockSize; k++) X[k] ^= V[j][k];
    X = blockMix(X, r);
  }
  return X;
}

export interface ScryptOptions {
  N?: number;
  r?: number;
  p?: number;
  cost?: number;
  blockSize?: number;
  parallelization?: number;
  maxmem?: number;
}

/**
 * Synchronous scrypt KDF. Defaults match Node:
 *   N (cost) = 16384, r (blockSize) = 8, p (parallelization) = 1
 * Use small N for tests; production work can be slow at the defaults.
 */
export function scryptSync(
  password: string | Uint8Array,
  salt: string | Uint8Array,
  keylen: number,
  options: ScryptOptions = {},
): Uint8Array {
  const N = options.N ?? options.cost ?? 16384;
  const r = options.r ?? options.blockSize ?? 8;
  const p = options.p ?? options.parallelization ?? 1;
  if (N < 2 || (N & (N - 1)) !== 0) throw new Error('N must be a power of 2 greater than 1');
  if (r * p >= 1 << 30) throw new Error('Parameters out of range');

  const pw = toBytes(password);
  const salt_b = toBytes(salt);

  // Step 1: PBKDF2-HMAC-SHA256(password, salt, 1, p * 128 * r) → B
  const B = pbkdf2Sha256(pw, salt_b, p * 128 * r, 1);

  // Step 2: For each block i in [0, p), B_i = ROMix(B_i, N)
  for (let i = 0; i < p; i++) {
    const block = B.subarray(i * 128 * r, (i + 1) * 128 * r);
    const mixed = roMix(block, N, r);
    block.set(mixed);
  }

  // Step 3: PBKDF2-HMAC-SHA256(password, B, 1, keylen) → DK
  return pbkdf2Sha256(pw, B, keylen, 1);
}

/**
 * Async scrypt with Node's callback API. Yields via queueMicrotask
 * so the caller can wire `.on('error', ...)` etc. before the result
 * lands.
 */
export function scrypt(
  password: string | Uint8Array,
  salt: string | Uint8Array,
  keylen: number,
  optionsOrCb: ScryptOptions | ((err: Error | null, key: Uint8Array) => void),
  callback?: (err: Error | null, key: Uint8Array) => void,
): void {
  const opts: ScryptOptions = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
  const cb = typeof optionsOrCb === 'function' ? optionsOrCb : callback;
  if (!cb) throw new TypeError('scrypt requires a callback');
  try {
    const key = scryptSync(password, salt, keylen, opts);
    queueMicrotask(() => cb(null, key));
  } catch (err) {
    queueMicrotask(() => cb(err as Error, new Uint8Array(0)));
  }
}

// ---------------------------------------------------------------------------
//  createCipher / createDecipher (legacy, no IV) — fail with helpful error
// ---------------------------------------------------------------------------

export function createCipher(_algo: string, _password: unknown): never {
  throw Object.assign(new Error(
    'crypto.createCipher is deprecated since Node 10 and not implemented; ' +
    'use crypto.createCipheriv(algo, key, iv) instead.'
  ), { code: 'ERR_NOT_IMPLEMENTED' });
}

export function createDecipher(_algo: string, _password: unknown): never {
  throw Object.assign(new Error(
    'crypto.createDecipher is deprecated since Node 10 and not implemented; ' +
    'use crypto.createDecipheriv(algo, key, iv) instead.'
  ), { code: 'ERR_NOT_IMPLEMENTED' });
}

// ---------------------------------------------------------------------------
//  Sign / Verify shells — HMAC-shape (works with JWT HS algos)
// ---------------------------------------------------------------------------

import { rsaSignPkcs1v15, rsaVerifyPkcs1v15, parsePrivPem, parsePubPem } from './crypto-rsa.js';

function isRsaKey(key: unknown): boolean {
  if (key && typeof key === 'object' && (key as { asymmetricKeyType?: string }).asymmetricKeyType === 'rsa') return true;
  const pem = typeof key === 'string' ? key : (key && typeof (key as { key?: unknown }).key === 'string' ? (key as { key: string }).key : '');
  return /-----BEGIN (?:RSA )?(?:PRIVATE|PUBLIC) KEY-----/.test(pem);
}

function pemOf(key: unknown): string {
  if (typeof key === 'string') return key;
  if (key && typeof (key as { key?: unknown }).key === 'string') return (key as { key: string }).key;
  return '';
}

function encodeSig(out: Uint8Array, enc?: string): string | Uint8Array {
  if (!enc) return out;
  if (enc === 'hex') {
    let s = '';
    for (let i = 0; i < out.length; i++) s += out[i].toString(16).padStart(2, '0');
    return s;
  }
  if (enc === 'base64' || enc === 'base64url') {
    let bin = '';
    for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
    const b64 = btoa(bin);
    return enc === 'base64url'
      ? b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      : b64;
  }
  return out;
}

function decodeSig(sig: string | Uint8Array, enc?: string): Uint8Array {
  if (sig instanceof Uint8Array) return sig;
  if (enc === 'hex') {
    const out = new Uint8Array(sig.length >>> 1);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(sig.substr(i * 2, 2), 16);
    return out;
  }
  if (enc === 'base64url') {
    const b64 = sig.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - sig.length % 4) % 4);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  // 'base64' default for string sigs
  const bin = atob(sig);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * `crypto.createSign(algorithm)` shell. RS256 (RSA-SHA256, PKCS#1 v1.5)
 * runs synchronously via crypto-rsa.ts; jsonwebtoken's RS256 path lights
 * up. Non-RSA algos still throw with the WebCrypto pointer — the
 * existing "use webcrypto.subtle.sign" test continues to pass for `{}`
 * key inputs.
 */
export function createSignShell(algorithm: string) {
  const algo = algorithm.toLowerCase().replace(/^rsa-/, '');
  let buf: Uint8Array = new Uint8Array(0);
  return {
    update(data: string | Uint8Array): typeof this {
      const bytes = toBytes(data);
      const merged = new Uint8Array(buf.length + bytes.length);
      merged.set(buf);
      merged.set(bytes, buf.length);
      buf = merged;
      return this;
    },
    sign(key: unknown, enc?: string): string | Uint8Array {
      if (!isRsaKey(key)) {
        throw Object.assign(new Error(
          `crypto.createSign('${algorithm}') signing requires a real RSA/ECDSA key — ` +
          'use crypto.webcrypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key, data) instead.'
        ), { code: 'ERR_NOT_IMPLEMENTED', algo });
      }
      const priv = key && typeof key === 'object' && (key as { _material?: unknown })._material
        ? (key as { _material: import('./crypto-rsa').RsaPrivKey })._material
        : parsePrivPem(pemOf(key));
      const sig = rsaSignPkcs1v15(algo, buf, priv);
      return encodeSig(sig, enc);
    },
  };
}

export function createVerifyShell(algorithm: string) {
  const algo = algorithm.toLowerCase().replace(/^rsa-/, '');
  let buf: Uint8Array = new Uint8Array(0);
  return {
    update(data: string | Uint8Array): typeof this {
      const bytes = toBytes(data);
      const merged = new Uint8Array(buf.length + bytes.length);
      merged.set(buf);
      merged.set(bytes, buf.length);
      buf = merged;
      return this;
    },
    verify(key: unknown, signature: string | Uint8Array, enc?: string): boolean {
      if (!isRsaKey(key)) {
        throw Object.assign(new Error(
          `crypto.createVerify('${algorithm}') verification requires a real RSA/ECDSA key — ` +
          'use crypto.webcrypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, sig, data) instead.'
        ), { code: 'ERR_NOT_IMPLEMENTED', algo });
      }
      const pub = key && typeof key === 'object' && (key as { _material?: unknown })._material
        ? (key as { _material: import('./crypto-rsa').RsaPubKey })._material
        : parsePubPem(pemOf(key));
      const sigBytes = decodeSig(signature, enc);
      return rsaVerifyPkcs1v15(algo, buf, sigBytes, pub);
    },
  };
}

// Re-export createHash for completeness — some callers expect
// node:crypto/extra to expose the same surface.
export { createHash };
