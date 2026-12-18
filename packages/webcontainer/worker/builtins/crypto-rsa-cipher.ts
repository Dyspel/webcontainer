/**
 * RSA encryption: `crypto.publicEncrypt`, `privateDecrypt`, `privateEncrypt`
 * and `publicDecrypt` (RFC 8017). OAEP with any hash createHash has, PKCS#1
 * v1.5, and no padding.
 *
 * Like crypto-rsa.ts, not constant-time. One difference from Node 24: data
 * that does not decrypt under PKCS#1 v1.5 throws, where OpenSSL's implicit
 * rejection returns random bytes.
 */
import { createHash, randomBytes } from './crypto.js';
import { i2osp, byteLen, modPow, modPowCrt, os2ip, parsePrivPem, parsePubPem, pemToDer, type RsaPrivKey, type RsaPubKey } from './crypto-rsa.js';

const PKCS1 = 1;
const NONE = 3;
const OAEP = 4;

interface Options { key?: unknown; padding?: number; oaepHash?: string; oaepLabel?: ArrayBufferView | ArrayBuffer; encoding?: string }

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

function bytes(data: unknown, encoding?: string): Uint8Array {
  if (typeof data === 'string') {
    const B = (globalThis as { Buffer?: { from(s: string, e?: string): Uint8Array } }).Buffer;
    return B && encoding ? B.from(data, encoding) : new TextEncoder().encode(data);
  }
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw Object.assign(new TypeError('The "buffer" argument must be of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView.'), { code: 'ERR_INVALID_ARG_TYPE' });
}

function keyOf(input: unknown): { key: RsaPrivKey | RsaPubKey; opts: Options } {
  const material = (k: unknown) => (k as { _material?: RsaPrivKey | RsaPubKey } | null)?._material;
  const opts = (input && typeof input === 'object' && 'key' in input ? input : {}) as Options;
  const source = opts.key ?? input;
  const ready = material(source);
  if (ready) return { key: ready, opts };
  const pem = typeof source === 'string' ? source : new TextDecoder().decode(bytes(source));
  return { key: pemToDer(pem).label.endsWith('PRIVATE KEY') ? parsePrivPem(pem) : parsePubPem(pem), opts };
}

function privateKey(key: RsaPrivKey | RsaPubKey): RsaPrivKey {
  if (!('d' in key)) throw Object.assign(new TypeError('Invalid key object type public, expected private.'), { code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE' });
  return key;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const digest = (hash: string, data: Uint8Array): Uint8Array => createHash(hash).update(data).digest() as unknown as Uint8Array;

/** MGF1, xored into `data`. */
function mask(hash: string, seed: Uint8Array, data: Uint8Array): Uint8Array {
  const out = data.slice();
  for (let at = 0, counter = 0; at < out.length; counter++) {
    const block = digest(hash, concat(seed, i2osp(BigInt(counter), 4)));
    for (let i = 0; i < block.length && at < out.length; i++, at++) out[at] ^= block[i];
  }
  return out;
}

const tooLarge = () => fail('ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE', 'error:0200006E:rsa routines::data too large for key size');

function pad(m: Uint8Array, k: number, padding: number, type: 1 | 2, opts: Options): Uint8Array {
  if (padding === NONE) {
    if (m.length > k) throw tooLarge();
    if (m.length < k) throw fail('ERR_OSSL_RSA_DATA_TOO_SMALL_FOR_KEY_SIZE', 'error:0200007A:rsa routines::data too small for key size');
    return m;
  }
  if (padding === PKCS1) {
    if (m.length > k - 11) throw tooLarge();
    const fill = new Uint8Array(k - m.length - 3).fill(0xff);
    if (type === 2) for (let i = 0; i < fill.length; i++) do { fill[i] = randomBytes(1)[0]; } while (fill[i] === 0);
    return concat(Uint8Array.of(0, type), fill, Uint8Array.of(0), m);
  }
  const hash = opts.oaepHash ?? 'sha1';
  const label = digest(hash, opts.oaepLabel ? bytes(opts.oaepLabel) : new Uint8Array(0));
  const h = label.length;
  if (m.length > k - 2 * h - 2) throw tooLarge();
  const db = concat(label, new Uint8Array(k - m.length - 2 * h - 2), Uint8Array.of(1), m);
  const seed = Uint8Array.from(randomBytes(h));
  const maskedDb = mask(hash, seed, db);
  return concat(Uint8Array.of(0), mask(hash, maskedDb, seed), maskedDb);
}

function unpad(em: Uint8Array, padding: number, type: 1 | 2, opts: Options): Uint8Array {
  if (padding === NONE) return em;
  if (padding === PKCS1) {
    const end = em.indexOf(0, 2);
    const filled = type === 2 || em.subarray(2, end).every((b) => b === 0xff);
    if (em[0] !== 0 || em[1] !== type || end < 10 || !filled) {
      throw type === 1
        ? fail('ERR_OSSL_RSA_INVALID_PADDING', 'error:0200008A:rsa routines::invalid padding')
        : fail('ERR_OSSL_RSA_PADDING_CHECK_FAILED', 'error:02000072:rsa routines::padding check failed');
    }
    return em.slice(end + 1);
  }
  const hash = opts.oaepHash ?? 'sha1';
  const label = digest(hash, opts.oaepLabel ? bytes(opts.oaepLabel) : new Uint8Array(0));
  const h = label.length;
  const bad = () => fail('ERR_OSSL_RSA_OAEP_DECODING_ERROR', 'error:02000079:rsa routines::oaep decoding error');
  if (em.length < 2 * h + 2 || em[0] !== 0) throw bad();
  const seed = mask(hash, em.subarray(1 + h), em.subarray(1, 1 + h));
  const db = mask(hash, seed, em.subarray(1 + h));
  if (!label.every((b, i) => b === db[i])) throw bad();
  let at = h;
  while (db[at] === 0) at++;
  if (db[at] !== 1) throw bad();
  return db.slice(at + 1);
}

function checkPadding(padding: number, allowed: number[]): number {
  if (!allowed.includes(padding)) throw fail('ERR_OSSL_RSA_UNKNOWN_PADDING_TYPE', 'error:02000076:rsa routines::unknown padding type');
  return padding;
}

/** The input as a number below the modulus, one modulus long. */
function cipherNumber(data: Uint8Array, key: RsaPubKey, k: number): bigint {
  if (data.length > k) throw fail('ERR_OSSL_RSA_DATA_GREATER_THAN_MOD_LEN', 'error:0200006C:rsa routines::data greater than mod len');
  const n = os2ip(data);
  if (n >= key.n) throw fail('ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_MODULUS', 'error:02000084:rsa routines::data too large for modulus');
  return n;
}

export function publicEncrypt(key: unknown, buffer: unknown): Uint8Array {
  const { key: pub, opts } = keyOf(key);
  const k = byteLen(pub.n);
  const em = pad(bytes(buffer, opts.encoding), k, checkPadding(opts.padding ?? OAEP, [PKCS1, NONE, OAEP]), 2, opts);
  return i2osp(modPow(cipherNumber(em, pub, k), pub.e, pub.n), k);
}

export function privateDecrypt(key: unknown, buffer: unknown): Uint8Array {
  const { key: any, opts } = keyOf(key);
  const priv = privateKey(any);
  const k = byteLen(priv.n);
  const padding = checkPadding(opts.padding ?? OAEP, [PKCS1, NONE, OAEP]);
  return unpad(i2osp(modPowCrt(cipherNumber(bytes(buffer, opts.encoding), priv, k), priv), k), padding, 2, opts);
}

export function privateEncrypt(key: unknown, buffer: unknown): Uint8Array {
  const { key: any, opts } = keyOf(key);
  const priv = privateKey(any);
  const k = byteLen(priv.n);
  const em = pad(bytes(buffer, opts.encoding), k, checkPadding(opts.padding ?? PKCS1, [PKCS1, NONE]), 1, opts);
  return i2osp(modPowCrt(cipherNumber(em, priv, k), priv), k);
}

export function publicDecrypt(key: unknown, buffer: unknown): Uint8Array {
  const { key: pub, opts } = keyOf(key);
  const k = byteLen(pub.n);
  const padding = checkPadding(opts.padding ?? PKCS1, [PKCS1, NONE]);
  return unpad(i2osp(modPow(cipherNumber(bytes(buffer, opts.encoding), pub, k), pub.e, pub.n), k), padding, 1, opts);
}
