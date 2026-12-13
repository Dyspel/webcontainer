/**
 * SHA-512, SHA-384, SHA-512/224, SHA-512/256 and the SHA-224 initial state.
 *
 * createHash / createHmac knew sha256, sha1 and md5 only; anything asking for
 * sha512 ("Unsupported hash algorithm: sha512") failed — HS512 JWTs,
 * PBKDF2-SHA512, npm-style `sha512-…` integrity strings.
 *
 * 64-bit words are kept as two Int32 halves (BigInt arithmetic is an order of
 * magnitude slower in the compression loop). The round constants and initial
 * states are not typed in: they are derived once from their definitions
 * (FIPS 180-4 §4.2.3, §5.3) — fractional parts of cube / square roots of the
 * first primes — so there is no 80-entry table to get one digit wrong in.
 */

const MASK64 = (1n << 64n) - 1n;

/** floor(n ** (1/k)) for BigInt n, by Newton's method from above. */
function iroot(n: bigint, k: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << (BigInt(n.toString(2).length) / k + 1n);
  for (;;) {
    const y = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (y >= x) return x;
    x = y;
  }
}

function firstPrimes(count: number): bigint[] {
  const primes: bigint[] = [];
  for (let n = 2; primes.length < count; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (prime) primes.push(BigInt(n));
  }
  return primes;
}

interface Tables {
  kh: Int32Array; kl: Int32Array;
  /** Initial states as 64-bit words. */
  iv512: bigint[]; iv384: bigint[];
}
let tables: Tables | undefined;
function getTables(): Tables {
  if (tables) return tables;
  const primes = firstPrimes(80);
  const kh = new Int32Array(80);
  const kl = new Int32Array(80);
  primes.forEach((p, i) => {
    const k = iroot(p << 192n, 3n) & MASK64; // frac(cbrt(p)) · 2^64
    kh[i] = Number(k >> 32n) | 0;
    kl[i] = Number(k & 0xffffffffn) | 0;
  });
  const fracSqrt = (p: bigint): bigint => iroot(p << 128n, 2n) & MASK64; // frac(sqrt(p)) · 2^64
  tables = { kh, kl, iv512: primes.slice(0, 8).map(fracSqrt), iv384: primes.slice(8, 16).map(fracSqrt) };
  return tables;
}

/** SHA-224's initial state: the low 32 bits of SHA-384's. */
export function sha224InitialState(): Uint32Array {
  return new Uint32Array(getTables().iv384.map((w) => Number(w & 0xffffffffn)));
}

export class Sha512 {
  private readonly hh = new Int32Array(8);
  private readonly hl = new Int32Array(8);
  private readonly buffer = new Uint8Array(128);
  private bufferLen = 0;
  private totalLen = 0;
  private readonly wh = new Int32Array(80);
  private readonly wl = new Int32Array(80);
  private readonly outLen: number;

  constructor(iv: bigint[], outLen: number) {
    iv.forEach((w, i) => { this.hh[i] = Number(w >> 32n) | 0; this.hl[i] = Number(w & 0xffffffffn) | 0; });
    this.outLen = outLen;
  }

  update(bytes: Uint8Array): void {
    this.totalLen += bytes.length;
    let offset = 0;
    if (this.bufferLen > 0) {
      const take = Math.min(128 - this.bufferLen, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.bufferLen);
      this.bufferLen += take;
      offset = take;
      if (this.bufferLen === 128) { this.processBlock(this.buffer, 0); this.bufferLen = 0; }
    }
    while (bytes.length - offset >= 128) { this.processBlock(bytes, offset); offset += 128; }
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset), this.bufferLen);
      this.bufferLen += bytes.length - offset;
    }
  }

  /** The eight state words, as 64-bit values (used to derive the SHA-512/t initial states). */
  state(): bigint[] {
    const out: bigint[] = [];
    for (let i = 0; i < 8; i++) out.push((BigInt(this.hh[i] >>> 0) << 32n) | BigInt(this.hl[i] >>> 0));
    return out;
  }

  digest(): Uint8Array {
    // 0x80, zeros, then the message length in bits as a 128-bit big-endian
    // integer (only the low 64 bits can be non-zero here).
    const total = this.totalLen;
    const pad = new Uint8Array(this.bufferLen < 112 ? 128 - this.bufferLen : 256 - this.bufferLen);
    pad[0] = 0x80;
    const bitsHigh = Math.floor(total / 0x20000000);
    const bitsLow = (total * 8) >>> 0;
    const at = pad.length - 8;
    pad[at] = (bitsHigh >>> 24) & 0xff; pad[at + 1] = (bitsHigh >>> 16) & 0xff; pad[at + 2] = (bitsHigh >>> 8) & 0xff; pad[at + 3] = bitsHigh & 0xff;
    pad[at + 4] = (bitsLow >>> 24) & 0xff; pad[at + 5] = (bitsLow >>> 16) & 0xff; pad[at + 6] = (bitsLow >>> 8) & 0xff; pad[at + 7] = bitsLow & 0xff;
    this.update(pad);
    const full = new Uint8Array(64);
    for (let i = 0; i < 8; i++) {
      const h = this.hh[i], l = this.hl[i];
      full[i * 8] = h >>> 24; full[i * 8 + 1] = h >>> 16; full[i * 8 + 2] = h >>> 8; full[i * 8 + 3] = h;
      full[i * 8 + 4] = l >>> 24; full[i * 8 + 5] = l >>> 16; full[i * 8 + 6] = l >>> 8; full[i * 8 + 7] = l;
    }
    return full.slice(0, this.outLen);
  }

  private processBlock(data: Uint8Array, offset: number): void {
    const { kh, kl } = getTables();
    const wh = this.wh, wl = this.wl;
    for (let i = 0; i < 16; i++) {
      const o = offset + i * 8;
      wh[i] = (data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3];
      wl[i] = (data[o + 4] << 24) | (data[o + 5] << 16) | (data[o + 6] << 8) | data[o + 7];
    }
    for (let i = 16; i < 80; i++) {
      let xh = wh[i - 15], xl = wl[i - 15];
      // σ0 = rotr 1 ^ rotr 8 ^ shr 7
      const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
      const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
      xh = wh[i - 2]; xl = wl[i - 2];
      // σ1 = rotr 19 ^ rotr 61 ^ shr 6
      const s1h = ((xh >>> 19) | (xl << 13)) ^ ((xl >>> 29) | (xh << 3)) ^ (xh >>> 6);
      const s1l = ((xl >>> 19) | (xh << 13)) ^ ((xh >>> 29) | (xl << 3)) ^ ((xl >>> 6) | (xh << 26));
      const lo = (wl[i - 16] >>> 0) + (s0l >>> 0) + (wl[i - 7] >>> 0) + (s1l >>> 0);
      wl[i] = lo | 0;
      wh[i] = (wh[i - 16] + s0h + wh[i - 7] + s1h + Math.floor(lo / 4294967296)) | 0;
    }

    let ah = this.hh[0], al = this.hl[0], bh = this.hh[1], bl = this.hl[1], ch = this.hh[2], cl = this.hl[2], dh = this.hh[3], dl = this.hl[3];
    let eh = this.hh[4], el = this.hl[4], fh = this.hh[5], fl = this.hl[5], gh = this.hh[6], gl = this.hl[6], hh = this.hh[7], hl = this.hl[7];

    for (let i = 0; i < 80; i++) {
      // Σ1(e) = rotr 14 ^ rotr 18 ^ rotr 41
      const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
      const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
      const chh = (eh & fh) ^ (~eh & gh);
      const chl = (el & fl) ^ (~el & gl);
      const t1lo = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (kl[i] >>> 0) + (wl[i] >>> 0);
      const t1l = t1lo | 0;
      const t1h = (hh + S1h + chh + kh[i] + wh[i] + Math.floor(t1lo / 4294967296)) | 0;
      // Σ0(a) = rotr 28 ^ rotr 34 ^ rotr 39
      const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
      const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
      const majh = (ah & bh) ^ (ah & ch) ^ (bh & ch);
      const majl = (al & bl) ^ (al & cl) ^ (bl & cl);
      const t2lo = (S0l >>> 0) + (majl >>> 0);
      const t2l = t2lo | 0;
      const t2h = (S0h + majh + Math.floor(t2lo / 4294967296)) | 0;

      hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
      const elo = (dl >>> 0) + (t1l >>> 0);
      el = elo | 0;
      eh = (dh + t1h + Math.floor(elo / 4294967296)) | 0;
      dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
      const alo = (t1l >>> 0) + (t2l >>> 0);
      al = alo | 0;
      ah = (t1h + t2h + Math.floor(alo / 4294967296)) | 0;
    }

    const add = (i: number, h: number, l: number): void => {
      const lo = (this.hl[i] >>> 0) + (l >>> 0);
      this.hl[i] = lo | 0;
      this.hh[i] = (this.hh[i] + h + Math.floor(lo / 4294967296)) | 0;
    };
    add(0, ah, al); add(1, bh, bl); add(2, ch, cl); add(3, dh, dl); add(4, eh, el); add(5, fh, fl); add(6, gh, gl); add(7, hh, hl);
  }
}

const truncatedIv = new Map<number, bigint[]>();
/** SHA-512/t initial state (FIPS 180-4 §5.3.6): hash "SHA-512/t" from a tweaked SHA-512 state. */
function sha512tIv(bits: number): bigint[] {
  let iv = truncatedIv.get(bits);
  if (!iv) {
    const generator = new Sha512(getTables().iv512.map((w) => w ^ 0xa5a5a5a5a5a5a5a5n), 64);
    generator.update(new TextEncoder().encode(`SHA-512/${bits}`));
    generator.digest();
    iv = generator.state();
    truncatedIv.set(bits, iv);
  }
  return iv;
}

/** A hasher for a SHA-512-family algorithm name (normalised: lower case, no dashes), or undefined. */
export function createSha512Family(algo: string): Sha512 | undefined {
  switch (algo) {
    case 'sha512': return new Sha512(getTables().iv512, 64);
    case 'sha384': return new Sha512(getTables().iv384, 48);
    case 'sha512256': case 'sha512/256': return new Sha512(sha512tIv(256), 32);
    case 'sha512224': case 'sha512/224': return new Sha512(sha512tIv(224), 28);
    default: return undefined;
  }
}

/** Block size in bytes of a hash algorithm's compression function (HMAC needs it). */
export function hashBlockSize(algo: string): number {
  return algo === 'sha512' || algo === 'sha384' || algo.startsWith('sha512') ? 128 : 64;
}
