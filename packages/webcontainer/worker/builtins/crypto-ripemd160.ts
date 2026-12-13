/**
 * RIPEMD-160 (ISO/IEC 10118-3). 64-byte blocks, 20-byte digest, little-endian
 * words and length — the same framing as MD5, with two parallel lines of five
 * rounds each.
 *
 * Here because Bitcoin-family address derivation is RIPEMD160(SHA256(pubkey)):
 * bitcore-lib, bitcoinjs-lib (via create-hash, which on Node delegates to
 * crypto.createHash('rmd160')) and everything built on them call it at load
 * or on first use.
 */

// Message word order, left and right lines.
const RL = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
  3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12,
  1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
  4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13,
];
const RR = [
  5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12,
  6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
  15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13,
  8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
  12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11,
];
// Rotation amounts, left and right lines.
const SL = [
  11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
  7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
  11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
  11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
  9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6,
];
const SR = [
  8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
  9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
  9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
  15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
  8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11,
];
const KL = [0x00000000, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xa953fd4e];
const KR = [0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0x7a6d76e9, 0x00000000];

const rol = (x: number, n: number): number => (x << n) | (x >>> (32 - n));

/** Round function `round` (0–4) of the left line; the right line uses them in reverse order. */
function f(round: number, x: number, y: number, z: number): number {
  switch (round) {
    case 0: return x ^ y ^ z;
    case 1: return (x & y) | (~x & z);
    case 2: return (x | ~y) ^ z;
    case 3: return (x & z) | (y & ~z);
    default: return x ^ (y | ~z);
  }
}

export class Ripemd160 {
  private readonly h = new Int32Array([0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0]);
  private readonly buffer = new Uint8Array(64);
  private bufferLen = 0;
  private totalLen = 0;
  private readonly x = new Int32Array(16);

  update(bytes: Uint8Array): void {
    this.totalLen += bytes.length;
    let off = 0;
    if (this.bufferLen) {
      const take = Math.min(64 - this.bufferLen, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.bufferLen);
      this.bufferLen += take; off = take;
      if (this.bufferLen < 64) return;
      this.compress(this.buffer, 0); this.bufferLen = 0;
    }
    for (; off + 64 <= bytes.length; off += 64) this.compress(bytes, off);
    if (off < bytes.length) { this.buffer.set(bytes.subarray(off), 0); this.bufferLen = bytes.length - off; }
  }

  digest(): Uint8Array {
    const bitsLo = (this.totalLen * 8) >>> 0;
    const bitsHi = Math.floor(this.totalLen / 0x20000000) >>> 0;
    const padLen = (this.bufferLen < 56 ? 56 : 120) - this.bufferLen;
    const pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(padLen, bitsLo, true);
    dv.setUint32(padLen + 4, bitsHi, true);
    this.update(pad);
    const out = new Uint8Array(20);
    const ov = new DataView(out.buffer);
    for (let i = 0; i < 5; i++) ov.setInt32(i * 4, this.h[i], true);
    return out;
  }

  private compress(block: Uint8Array, off: number): void {
    const x = this.x;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      x[i] = block[j] | (block[j + 1] << 8) | (block[j + 2] << 16) | (block[j + 3] << 24);
    }
    const h = this.h;
    let al = h[0], bl = h[1], cl = h[2], dl = h[3], el = h[4];
    let ar = h[0], br = h[1], cr = h[2], dr = h[3], er = h[4];
    for (let j = 0; j < 80; j++) {
      const round = j >>> 4;
      let t = (rol((al + f(round, bl, cl, dl) + x[RL[j]] + KL[round]) | 0, SL[j]) + el) | 0;
      al = el; el = dl; dl = rol(cl, 10); cl = bl; bl = t;
      t = (rol((ar + f(4 - round, br, cr, dr) + x[RR[j]] + KR[round]) | 0, SR[j]) + er) | 0;
      ar = er; er = dr; dr = rol(cr, 10); cr = br; br = t;
    }
    const t = (h[1] + cl + dr) | 0;
    h[1] = (h[2] + dl + er) | 0;
    h[2] = (h[3] + el + ar) | 0;
    h[3] = (h[4] + al + br) | 0;
    h[4] = (h[0] + bl + cr) | 0;
    h[0] = t;
  }
}
