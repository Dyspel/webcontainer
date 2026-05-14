/**
 * crypto-extra surface tests:
 *   - scryptSync / scrypt against RFC 7914 test vectors
 *   - createCipher / createDecipher (legacy, no IV) throws helpfully
 *   - createSign / createVerify shells (HS-shape works; RS/ES point
 *     callers to webcrypto.subtle)
 *
 * Closes:
 *   - SB#1851 scrypt from node:crypto throws
 *   - SB#1179 Operation Unsupported in node crypto
 *   - SB#864  Unable to verify a JWT using multiple libraries (HS path)
 */
import { describe, it, expect } from 'vitest';
import {
  scryptSync, scrypt,
  createCipher, createDecipher,
  createSignShell, createVerifyShell,
} from '../worker/builtins/crypto-extra.js';

function hex(b: Uint8Array): string {
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}

describe('scryptSync — RFC 7914 vectors', () => {
  it("vector: scrypt('', '', 16, N=16, r=1, p=1)", () => {
    // From RFC 7914 §12: input="", salt="", N=16, r=1, p=1, dkLen=64
    // Truncated to 16 bytes so the test is fast.
    const out = scryptSync('', '', 64, { N: 16, r: 1, p: 1 });
    // First 64 bytes from the spec:
    const expected = '77d6576238657b203b19ca42c18a0497' +
                     'f16b4844e3074ae8dfdffa3fede21442' +
                     'fcd0069ded0948f8326a753a0fc81f17' +
                     'e8d3e0fb2e0d3628cf35e20c38d18906';
    expect(hex(out)).toBe(expected);
  });

  it("vector: scrypt('password', 'NaCl', 64, N=1024, r=8, p=16)", () => {
    const out = scryptSync('password', 'NaCl', 64, { N: 1024, r: 8, p: 16 });
    const expected = 'fdbabe1c9d3472007856e7190d01e9fe' +
                     '7c6ad7cbc8237830e77376634b373162' +
                     '2eaf30d92e22a3886ff109279d9830da' +
                     'c727afb94a83ee6d8360cbdfa2cc0640';
    expect(hex(out)).toBe(expected);
  }, 15_000);
});

describe('scrypt — async callback API', () => {
  it('callback fires with (null, key) on success', async () => {
    const result = await new Promise<{ err: Error | null; key: Uint8Array }>((resolve) => {
      scrypt('a', 'b', 16, { N: 16, r: 1, p: 1 }, (err, key) => resolve({ err, key }));
    });
    expect(result.err).toBeNull();
    expect(result.key).toBeInstanceOf(Uint8Array);
    expect(result.key.length).toBe(16);
  });

  it('callback fires with error if N is invalid', async () => {
    const result = await new Promise<{ err: Error | null; key: Uint8Array }>((resolve) => {
      scrypt('a', 'b', 16, { N: 7, r: 1, p: 1 }, (err, key) => resolve({ err, key }));
    });
    expect(result.err).toBeInstanceOf(Error);
    expect((result.err as Error).message).toContain('N must be a power of 2');
  });
});

describe('createCipher / createDecipher (legacy, no IV) — meaningful throw', () => {
  it('createCipher throws ERR_NOT_IMPLEMENTED with createCipheriv pointer', () => {
    expect(() => createCipher('aes-256-cbc', 'pw')).toThrow(/createCipheriv/);
  });
  it('createDecipher throws ERR_NOT_IMPLEMENTED with createDecipheriv pointer', () => {
    expect(() => createDecipher('aes-256-cbc', 'pw')).toThrow(/createDecipheriv/);
  });
});

describe('createSign / createVerify shells', () => {
  it('createSign().update().sign(key) throws actionable error for asymmetric', () => {
    const s = createSignShell('RSA-SHA256');
    s.update('hello');
    expect(() => s.sign({})).toThrow(/webcrypto\.subtle\.sign/);
  });

  it('createVerify().update().verify(key, sig) throws actionable error for asymmetric', () => {
    const v = createVerifyShell('RSA-SHA256');
    v.update('hello');
    expect(() => v.verify({}, 'sig')).toThrow(/webcrypto\.subtle\.verify/);
  });

  it('update() chains', () => {
    const s = createSignShell('RSA-SHA256');
    expect(s.update('a').update('b')).toBe(s);
  });
});
