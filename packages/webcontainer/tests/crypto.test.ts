import { describe, it, expect } from 'vitest';
import {
  createHash,
  createHmac,
  randomBytes,
  randomFill,
  randomFillSync,
  randomInt,
  randomUUID,
  timingSafeEqual,
  pbkdf2,
  pbkdf2Sync,
} from '../worker/builtins/crypto.js';

/**
 * Test vectors from FIPS 180-4 (SHA) and RFC 1321 (MD5), RFC 2202 (HMAC).
 */

describe('crypto.createHash', () => {
  describe('SHA-256', () => {
    it('empty string', () => {
      const h = createHash('sha256').update('').digest('hex');
      expect(h).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    });

    it('FIPS 180-4 vector: "abc"', () => {
      const h = createHash('sha256').update('abc').digest('hex');
      expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it('FIPS 180-4 vector: 448-bit message', () => {
      const h = createHash('sha256')
        .update('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')
        .digest('hex');
      expect(h).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    });

    it('produces 32-byte raw output', () => {
      const raw = createHash('sha256').update('abc').digest() as Uint8Array;
      expect(raw).toBeInstanceOf(Uint8Array);
      expect(raw.length).toBe(32);
    });

    it('accepts Uint8Array input', () => {
      const bytes = new TextEncoder().encode('abc');
      const h = createHash('sha256').update(bytes).digest('hex');
      expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it('supports chained updates', () => {
      const h = createHash('sha256').update('a').update('b').update('c').digest('hex');
      expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it('hashes a large input (multi-block)', () => {
      const big = 'a'.repeat(1000);
      const h = createHash('sha256').update(big).digest('hex');
      expect(h).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
    });

    it('base64 output encoding', () => {
      const h = createHash('sha256').update('abc').digest('base64');
      expect(h).toBe('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
    });

    it('rejects update after digest', () => {
      const h = createHash('sha256');
      h.digest();
      expect(() => h.update('x')).toThrow('already finalized');
    });
  });

  describe('SHA-1', () => {
    it('empty string', () => {
      const h = createHash('sha1').update('').digest('hex');
      expect(h).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    });

    it('FIPS 180-4 vector: "abc"', () => {
      const h = createHash('sha1').update('abc').digest('hex');
      expect(h).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    });

    it('FIPS 180-4 vector: 448-bit message', () => {
      const h = createHash('sha1')
        .update('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')
        .digest('hex');
      expect(h).toBe('84983e441c3bd26ebaae4aa1f95129e5e54670f1');
    });

    it('produces 20-byte raw output', () => {
      const raw = createHash('sha1').update('abc').digest() as Uint8Array;
      expect(raw.length).toBe(20);
    });

    it('accepts sha-1 with hyphen', () => {
      const h = createHash('sha-1').update('abc').digest('hex');
      expect(h).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    });
  });

  describe('MD5', () => {
    it('RFC 1321 vector: empty string', () => {
      const h = createHash('md5').update('').digest('hex');
      expect(h).toBe('d41d8cd98f00b204e9800998ecf8427e');
    });

    it('RFC 1321 vector: "a"', () => {
      const h = createHash('md5').update('a').digest('hex');
      expect(h).toBe('0cc175b9c0f1b6a831c399e269772661');
    });

    it('RFC 1321 vector: "abc"', () => {
      const h = createHash('md5').update('abc').digest('hex');
      expect(h).toBe('900150983cd24fb0d6963f7d28e17f72');
    });

    it('RFC 1321 vector: "message digest"', () => {
      const h = createHash('md5').update('message digest').digest('hex');
      expect(h).toBe('f96b697d7cb7938d525a2f31aaf161d0');
    });

    it('RFC 1321 vector: alphabet', () => {
      const h = createHash('md5').update('abcdefghijklmnopqrstuvwxyz').digest('hex');
      expect(h).toBe('c3fcd3d76192e4007dfb496cca67e13b');
    });

    it('RFC 1321 vector: 80-char input', () => {
      const h = createHash('md5')
        .update('12345678901234567890123456789012345678901234567890123456789012345678901234567890')
        .digest('hex');
      expect(h).toBe('57edf4a22be3c955ac49da2e2107b67a');
    });

    it('produces 16-byte raw output', () => {
      const raw = createHash('md5').update('abc').digest() as Uint8Array;
      expect(raw.length).toBe(16);
    });
  });

  it('rejects unsupported algorithms', () => {
    expect(() => createHash('sha3')).toThrow('Unsupported hash algorithm');
  });
});

describe('crypto.createHmac', () => {
  it('RFC 2202 HMAC-SHA1 vector 1', () => {
    const key = new Uint8Array(20).fill(0x0b);
    const h = createHmac('sha1', key).update('Hi There').digest('hex');
    expect(h).toBe('b617318655057264e28bc0b6fb378c8ef146be00');
  });

  it('HMAC-SHA256 "key" + "The quick brown fox..."', () => {
    const h = createHmac('sha256', 'key')
      .update('The quick brown fox jumps over the lazy dog')
      .digest('hex');
    expect(h).toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  });

  it('HMAC-SHA256 with long key (longer than block size)', () => {
    // Key longer than 64 bytes should be hashed first
    const longKey = 'a'.repeat(100);
    const h = createHmac('sha256', longKey).update('data').digest('hex');
    // Known-good value computed with Node.js crypto.createHmac
    expect(h).toBe('e14de9a494162761a795f27ecd019c4ce8fe3ea948c960e0fd251c78af6f1ccc');
  });

  it('HMAC-MD5 RFC 2104 vector', () => {
    const key = new Uint8Array(16).fill(0x0b);
    const h = createHmac('md5', key).update('Hi There').digest('hex');
    expect(h).toBe('9294727a3638bb1c13f48ef8158bfc9d');
  });
});

describe('crypto.randomBytes', () => {
  it('returns a Uint8Array of the requested size', () => {
    const bytes = randomBytes(32);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBe(32);
  });

  it('produces different values on successive calls', () => {
    const a = randomBytes(16);
    const b = randomBytes(16);
    // Extremely unlikely to collide
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });
});

describe('crypto.randomUUID', () => {
  it('returns a valid UUID v4 string', () => {
    const uuid = randomUUID();
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

function toHex(b: Uint8Array): string {
  return Array.from(b).map((v) => v.toString(16).padStart(2, '0')).join('');
}

describe('crypto.pbkdf2Sync', () => {
  // RFC 6070 PBKDF2-HMAC-SHA1 test vectors
  it('RFC 6070 vector: ("password", "salt", 1, 20, sha1)', () => {
    const key = pbkdf2Sync('password', 'salt', 1, 20, 'sha1');
    expect(toHex(key)).toBe('0c60c80f961f0e71f3a9b524af6012062fe037a6');
  });

  it('RFC 6070 vector: ("password", "salt", 2, 20, sha1)', () => {
    const key = pbkdf2Sync('password', 'salt', 2, 20, 'sha1');
    expect(toHex(key)).toBe('ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957');
  });

  it('RFC 6070 vector: ("password", "salt", 4096, 20, sha1)', () => {
    const key = pbkdf2Sync('password', 'salt', 4096, 20, 'sha1');
    expect(toHex(key)).toBe('4b007901b765489abead49d926f721d065a429c1');
  });

  it('PBKDF2-HMAC-SHA256 vector: ("password", "salt", 1, 32)', () => {
    const key = pbkdf2Sync('password', 'salt', 1, 32, 'sha256');
    expect(toHex(key)).toBe('120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b');
  });

  it('PBKDF2-HMAC-SHA256 vector: ("password", "salt", 100, 32)', () => {
    const key = pbkdf2Sync('password', 'salt', 100, 32, 'sha256');
    expect(toHex(key)).toBe('07e6997180cf7f12904f04100d405d34888fdf62af6d506a0ecc23b196fe99d8');
  });

  it('PBKDF2-HMAC-SHA256 vector: long password and salt, keylen > hashlen', () => {
    const key = pbkdf2Sync(
      'passwordPASSWORDpassword',
      'saltSALTsaltSALTsaltSALTsaltSALTsalt',
      100,
      40,
      'sha256'
    );
    expect(toHex(key)).toBe(
      '642ea3cc424c6e709af485b1e51692f0a7557aa922c0dddc7561830ed30fd4e9205c287a1efebd76'
    );
  });

  it('rejects non-positive iterations', () => {
    expect(() => pbkdf2Sync('p', 's', 0, 16, 'sha256')).toThrow();
  });

  it('rejects unsupported digest', () => {
    expect(() => pbkdf2Sync('p', 's', 1, 16, 'sha3-256' as string)).toThrow();
  });
});

describe('crypto.pbkdf2 (async)', () => {
  it('matches the sync result via callback', async () => {
    const result = await new Promise<Uint8Array>((resolve, reject) => {
      pbkdf2('password', 'salt', 1000, 32, 'sha256', (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    const sync = pbkdf2Sync('password', 'salt', 1000, 32, 'sha256');
    expect(toHex(result)).toBe(toHex(sync));
  });
});

describe('crypto.timingSafeEqual', () => {
  it('returns true for identical buffers', () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 4]);
    expect(timingSafeEqual(a, b)).toBe(true);
  });

  it('returns false for different buffers', () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 5]);
    expect(timingSafeEqual(a, b)).toBe(false);
  });

  it('throws on length mismatch', () => {
    const a = new Uint8Array([1, 2]);
    const b = new Uint8Array([1, 2, 3]);
    expect(() => timingSafeEqual(a, b)).toThrow('same byte length');
  });
});

describe('crypto.randomInt', () => {
  it('returns value in [min, max) range', () => {
    for (let i = 0; i < 200; i++) {
      const n = randomInt(10, 20);
      expect(n).toBeGreaterThanOrEqual(10);
      expect(n).toBeLessThan(20);
    }
  });

  it('uses [0, max) when min is omitted', () => {
    for (let i = 0; i < 200; i++) {
      const n = randomInt(5);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(5);
    }
  });

  it('rejects invalid ranges', () => {
    expect(() => randomInt(10, 5)).toThrow();
    expect(() => randomInt(10, 10)).toThrow();
    expect(() => randomInt(1.5 as number)).toThrow();
  });

  it('supports callback form', async () => {
    const n = await new Promise<number>((resolve, reject) => {
      randomInt(100, (err, v) => {
        if (err) reject(err);
        else resolve(v);
      });
    });
    expect(n).toBeGreaterThanOrEqual(0);
    expect(n).toBeLessThan(100);
  });
});

describe('crypto.randomFillSync / randomFill', () => {
  it('fills the whole buffer by default', () => {
    const buf = new Uint8Array(32).fill(0);
    randomFillSync(buf);
    // Extremely unlikely to be all zeros
    expect(buf.some((v) => v !== 0)).toBe(true);
  });

  it('respects offset and size', () => {
    const buf = new Uint8Array(16).fill(0xaa);
    randomFillSync(buf, 4, 8);
    // Before offset: untouched
    for (let i = 0; i < 4; i++) expect(buf[i]).toBe(0xaa);
    // After offset+size: untouched
    for (let i = 12; i < 16; i++) expect(buf[i]).toBe(0xaa);
  });

  it('async randomFill matches sync', async () => {
    const buf = new Uint8Array(8);
    await new Promise<void>((resolve, reject) => {
      randomFill(buf, (err) => (err ? reject(err) : resolve()));
    });
    expect(buf.some((v) => v !== 0)).toBe(true);
  });
});
