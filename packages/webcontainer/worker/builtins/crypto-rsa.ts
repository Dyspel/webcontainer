/**
 * Pure-JS RSA PKCS#1 v1.5 sign/verify + SHA-256 + ASN.1/PEM key parsing.
 *
 * Synchronous Node `crypto.sign` / `crypto.createSign(...).sign(privKey)` needs
 * to return bytes immediately. `globalThis.crypto.subtle.sign` is async, so we
 * can't delegate — we have to implement the primitive ourselves. BigInt modPow
 * is fast enough for RS256 (~10ms / sig at 2048 bits).
 *
 * Scope: RS256 only, which is the vast majority of JWT traffic. RS384/RS512
 * throw with an actionable error — SHA-384/SHA-512 require 64-bit ops; defer
 * until needed.
 *
 * Not constant-time. Side-channel-vulnerable. Suitable for the WebContainer
 * use case (signing user-supplied tokens with user-supplied keys); NOT suitable
 * for protecting secrets against a timing-side-channel-equipped attacker.
 */

export interface RsaPrivKey { n: bigint; e: bigint; d: bigint; p: bigint; q: bigint; dp: bigint; dq: bigint; qInv: bigint; }
export interface RsaPubKey { n: bigint; e: bigint; }

// ---------- base64 ----------
function b64dec(s: string): Uint8Array {
  const bin = atob(s.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- PEM ----------
export function pemToDer(pem: string): { label: string; der: Uint8Array } {
  const m = pem.match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]+?)-----END \1-----/);
  if (!m) throw new Error('ERR_OSSL_PEM_NO_START_LINE');
  return { label: m[1], der: b64dec(m[2]) };
}

// ---------- ASN.1 DER (minimal: only what RSA keys need) ----------
function readLen(buf: Uint8Array, off: number): { len: number; next: number } {
  const b = buf[off++];
  if (b < 0x80) return { len: b, next: off };
  const n = b & 0x7f;
  let len = 0;
  for (let i = 0; i < n; i++) len = (len << 8) | buf[off++];
  return { len, next: off };
}
function readTLV(buf: Uint8Array, off: number) {
  const tag = buf[off++];
  const { len, next } = readLen(buf, off);
  return { tag, val: buf.subarray(next, next + len), next: next + len };
}
function readINT(buf: Uint8Array, off: number) {
  const t = readTLV(buf, off);
  if (t.tag !== 0x02) throw new Error('ASN.1: expected INTEGER');
  let v = t.val;
  if (v.length > 1 && v[0] === 0x00) v = v.subarray(1);
  let n = 0n;
  for (const x of v) n = (n << 8n) | BigInt(x);
  return { n, next: t.next };
}
function readSEQ(buf: Uint8Array, off: number) {
  const t = readTLV(buf, off);
  if (t.tag !== 0x30) throw new Error('ASN.1: expected SEQUENCE');
  return { body: t.val, next: t.next };
}

// ---------- PKCS#1 / PKCS#8 / SPKI ----------
export function parsePkcs1Priv(der: Uint8Array): RsaPrivKey {
  const seq = readSEQ(der, 0).body;
  let o = 0;
  o = readINT(seq, o).next;                       // version
  const n = readINT(seq, o); o = n.next;
  const e = readINT(seq, o); o = e.next;
  const d = readINT(seq, o); o = d.next;
  const p = readINT(seq, o); o = p.next;
  const q = readINT(seq, o); o = q.next;
  const dp = readINT(seq, o); o = dp.next;
  const dq = readINT(seq, o); o = dq.next;
  const qInv = readINT(seq, o);
  return { n: n.n, e: e.n, d: d.n, p: p.n, q: q.n, dp: dp.n, dq: dq.n, qInv: qInv.n };
}
export function parsePkcs8Priv(der: Uint8Array): RsaPrivKey {
  const outer = readSEQ(der, 0).body;
  let o = 0;
  o = readINT(outer, o).next;                     // version
  o = readSEQ(outer, o).next;                     // AlgorithmIdentifier
  const oct = readTLV(outer, o);                  // OCTET STRING wrapping PKCS#1
  if (oct.tag !== 0x04) throw new Error('PKCS#8: expected OCTET STRING');
  return parsePkcs1Priv(oct.val);
}
export function parsePkcs1Pub(der: Uint8Array): RsaPubKey {
  const seq = readSEQ(der, 0).body;
  const n = readINT(seq, 0);
  const e = readINT(seq, n.next);
  return { n: n.n, e: e.n };
}
export function parseSpkiPub(der: Uint8Array): RsaPubKey {
  const outer = readSEQ(der, 0).body;
  const algEnd = readSEQ(outer, 0).next;          // AlgorithmIdentifier
  const bit = readTLV(outer, algEnd);
  if (bit.tag !== 0x03) throw new Error('SPKI: expected BIT STRING');
  const inner = bit.val.subarray(1);              // skip unused-bits byte
  return parsePkcs1Pub(inner);
}
export function parsePrivPem(pem: string): RsaPrivKey {
  const { label, der } = pemToDer(pem);
  if (label === 'RSA PRIVATE KEY') return parsePkcs1Priv(der);
  if (label === 'PRIVATE KEY') return parsePkcs8Priv(der);
  throw new Error('Unsupported PEM label: ' + label);
}
export function parsePubPem(pem: string): RsaPubKey {
  const { label, der } = pemToDer(pem);
  if (label === 'RSA PUBLIC KEY') return parsePkcs1Pub(der);
  if (label === 'PUBLIC KEY') return parseSpkiPub(der);
  throw new Error('Unsupported PEM label: ' + label);
}

// ---------- SHA-256 (FIPS-180-4 sync) ----------
function rotr32(x: number, n: number) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
export function sha256(msg: Uint8Array): Uint8Array {
  const bitLen = BigInt(msg.length) * 8n;
  const padTarget = msg.length % 64 < 56 ? 56 : 120;
  const padLen = padTarget - (msg.length % 64);
  const buf = new Uint8Array(msg.length + padLen + 8);
  buf.set(msg); buf[msg.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(buf.length - 8, Number(bitLen >> 32n));
  dv.setUint32(buf.length - 4, Number(bitLen & 0xffffffffn));
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(W[i - 15], 7) ^ rotr32(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr32(W[i - 2], 17) ^ rotr32(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const mj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + mj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i]);
  return out;
}

// ---------- BigInt RSA core ----------
export function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n; b = ((b % m) + m) % m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; e >>= 1n; b = (b * b) % m; }
  return r;
}
export function modPowCrt(c: bigint, k: RsaPrivKey): bigint {
  const m1 = modPow(c % k.p, k.dp, k.p);
  const m2 = modPow(c % k.q, k.dq, k.q);
  let diff = m1 - m2;
  diff = ((diff % k.p) + k.p) % k.p;
  const h = (k.qInv * diff) % k.p;
  return m2 + h * k.q;
}
export function i2osp(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}
export function os2ip(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}
export function byteLen(n: bigint): number {
  if (n === 0n) return 0;
  let bits = 0;
  let x = n;
  while (x > 0n) { bits++; x >>= 1n; }
  return Math.ceil(bits / 8);
}

// ---------- EMSA-PKCS1-v1_5 ----------
const DIGEST_PREFIX: Record<string, Uint8Array> = {
  sha256: Uint8Array.of(0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20),
};
function digestOf(h: string, m: Uint8Array): Uint8Array {
  if (h === 'sha256') return sha256(m);
  throw new Error(`Unsupported hash '${h}' in crypto-rsa; only sha256 is implemented`);
}
function emsaEncode(h: string, msg: Uint8Array, emLen: number): Uint8Array {
  const H = digestOf(h, msg);
  const prefix = DIGEST_PREFIX[h];
  const T = new Uint8Array(prefix.length + H.length);
  T.set(prefix); T.set(H, prefix.length);
  if (emLen < T.length + 11) throw new Error('intended encoded message length too short');
  const PS = new Uint8Array(emLen - T.length - 3).fill(0xff);
  const EM = new Uint8Array(emLen);
  EM[0] = 0x00; EM[1] = 0x01; EM.set(PS, 2); EM[2 + PS.length] = 0x00; EM.set(T, 3 + PS.length);
  return EM;
}

// ---------- Public API ----------
export function normHash(alg: string): string {
  const s = alg.toLowerCase().replace(/^rsa-/, '').replace(/-/g, '');
  if (s === 'sha256') return 'sha256';
  if (s === 'sha384' || s === 'sha512') {
    throw new Error(`crypto-rsa: ${s} not yet implemented (requires 64-bit hash core). Use sha256.`);
  }
  throw new Error('Unsupported algorithm: ' + alg);
}
export function rsaSignPkcs1v15(alg: string, msg: Uint8Array, key: RsaPrivKey): Uint8Array {
  const k = byteLen(key.n);
  const EM = emsaEncode(normHash(alg), msg, k);
  const s = modPowCrt(os2ip(EM), key);
  return i2osp(s, k);
}
export function rsaVerifyPkcs1v15(alg: string, msg: Uint8Array, sig: Uint8Array, key: RsaPubKey): boolean {
  const k = byteLen(key.n);
  if (sig.length !== k) return false;
  const m = modPow(os2ip(sig), key.e, key.n);
  const EM1 = i2osp(m, k);
  const EM2 = emsaEncode(normHash(alg), msg, k);
  if (EM1.length !== EM2.length) return false;
  let diff = 0;
  for (let i = 0; i < EM1.length; i++) diff |= EM1[i] ^ EM2[i];
  return diff === 0;
}
