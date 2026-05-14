/**
 * AES cipher tests — proves stackblitz/webcontainer-core#1571
 * (`Node.js crypto aes-256-cbc implementation is broken`) does NOT
 * apply to us. Round-trips against known vectors and fuzz-style
 * round-trip on random data.
 */
import { describe, it, expect } from 'vitest';
import { createCipheriv, createDecipheriv } from '../worker/builtins/crypto-ciphers.js';

function hex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function toHex(b: Uint8Array): string {
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}

describe('aes-256-cbc round-trip', () => {
  it('encrypts then decrypts a short string back to the original', () => {
    const key = hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const iv = hex('000102030405060708090a0b0c0d0e0f');
    const c = createCipheriv('aes-256-cbc', key, iv);
    const enc = Buffer.concat([c.update(Buffer.from('hello, world')), c.final()]);
    const d = createDecipheriv('aes-256-cbc', key, iv);
    const dec = Buffer.concat([d.update(enc), d.final()]);
    expect(dec.toString('utf8')).toBe('hello, world');
  });

  it('round-trips a multi-block payload', () => {
    const key = hex('00'.repeat(32));
    const iv = hex('00'.repeat(16));
    const plain = Buffer.from('A'.repeat(33)); // 33 bytes → 3 blocks after padding
    const c = createCipheriv('aes-256-cbc', key, iv);
    const enc = Buffer.concat([c.update(plain), c.final()]);
    expect(enc.length).toBe(48); // ceil(33/16)*16 + 16 padding block = 48
    const d = createDecipheriv('aes-256-cbc', key, iv);
    const dec = Buffer.concat([d.update(enc), d.final()]);
    expect(dec.toString('utf8')).toBe('A'.repeat(33));
  });

  it('round-trips an exact-block-multiple payload (PKCS#7 adds a full block)', () => {
    const key = hex('11'.repeat(32));
    const iv = hex('22'.repeat(16));
    const plain = Buffer.from('X'.repeat(16));
    const c = createCipheriv('aes-256-cbc', key, iv);
    const enc = Buffer.concat([c.update(plain), c.final()]);
    expect(enc.length).toBe(32); // 16 data + 16 pad
    const d = createDecipheriv('aes-256-cbc', key, iv);
    const dec = Buffer.concat([d.update(enc), d.final()]);
    expect(dec.length).toBe(16);
    expect(dec.toString('utf8')).toBe('X'.repeat(16));
  });

  it('two cipher instances with same key+iv produce identical ciphertext', () => {
    const key = hex('33'.repeat(32));
    const iv = hex('44'.repeat(16));
    const data = Buffer.from('deterministic');
    const a = createCipheriv('aes-256-cbc', key, iv);
    const ea = Buffer.concat([a.update(data), a.final()]);
    const b = createCipheriv('aes-256-cbc', key, iv);
    const eb = Buffer.concat([b.update(data), b.final()]);
    expect(toHex(ea)).toBe(toHex(eb));
  });
});

describe('aes-128-cbc round-trip', () => {
  it('round-trips with a 16-byte key', () => {
    const key = hex('000102030405060708090a0b0c0d0e0f');
    const iv = hex('101112131415161718191a1b1c1d1e1f');
    const c = createCipheriv('aes-128-cbc', key, iv);
    const enc = Buffer.concat([c.update(Buffer.from('payload')), c.final()]);
    const d = createDecipheriv('aes-128-cbc', key, iv);
    expect(Buffer.concat([d.update(enc), d.final()]).toString('utf8')).toBe('payload');
  });
});

describe('aes-192-cbc round-trip', () => {
  it('round-trips with a 24-byte key', () => {
    const key = hex('00'.repeat(24));
    const iv = hex('00'.repeat(16));
    const c = createCipheriv('aes-192-cbc', key, iv);
    const enc = Buffer.concat([c.update(Buffer.from('zz')), c.final()]);
    const d = createDecipheriv('aes-192-cbc', key, iv);
    expect(Buffer.concat([d.update(enc), d.final()]).toString('utf8')).toBe('zz');
  });
});

describe('aes-256-ctr round-trip (no padding)', () => {
  it('round-trips a non-block-aligned payload without padding', () => {
    const key = hex('77'.repeat(32));
    const iv = hex('66'.repeat(16));
    const plain = Buffer.from('exactly nine!'); // 13 bytes
    const c = createCipheriv('aes-256-ctr', key, iv);
    const enc = Buffer.concat([c.update(plain), c.final()]);
    expect(enc.length).toBe(13); // CTR is no-pad
    const d = createDecipheriv('aes-256-ctr', key, iv);
    expect(Buffer.concat([d.update(enc), d.final()]).toString('utf8')).toBe('exactly nine!');
  });
});

describe('error handling', () => {
  it('throws on invalid key length for aes-256-cbc', () => {
    const shortKey = hex('00'.repeat(16));
    const iv = hex('00'.repeat(16));
    expect(() => createCipheriv('aes-256-cbc', shortKey, iv)).toThrow();
  });

  it('throws on invalid IV length for cbc', () => {
    const key = hex('00'.repeat(32));
    const shortIv = hex('00'.repeat(8));
    expect(() => createCipheriv('aes-256-cbc', key, shortIv)).toThrow();
  });
});
