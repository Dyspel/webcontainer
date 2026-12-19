import { describe, it, expect } from 'vitest';
import { createZlibModule } from '../worker/builtins/zlib.js';
import { Readable, Writable } from '../worker/builtins/stream.js';

const zlib = createZlibModule();

function toHex(b: Uint8Array): string {
  return Array.from(b).map((v) => v.toString(16).padStart(2, '0')).join('');
}

describe('zlib callback API', () => {
  it('round-trips gzip (compress → decompress)', async () => {
    const original = new TextEncoder().encode('hello zlib world, hello zlib world!');

    const compressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.gzip(original, (err, out) => (err ? reject(err) : resolve(out)));
    });
    expect(compressed.length).toBeGreaterThan(0);
    // gzip magic bytes
    expect(compressed[0]).toBe(0x1f);
    expect(compressed[1]).toBe(0x8b);

    const decompressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.gunzip(compressed, (err, out) => (err ? reject(err) : resolve(out)));
    });
    expect(new TextDecoder().decode(decompressed)).toBe('hello zlib world, hello zlib world!');
  });

  it('round-trips deflate', async () => {
    const original = 'the quick brown fox jumps over the lazy dog'.repeat(5);

    const compressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.deflate(original, (err, out) => (err ? reject(err) : resolve(out)));
    });

    const decompressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.inflate(compressed, (err, out) => (err ? reject(err) : resolve(out)));
    });
    expect(new TextDecoder().decode(decompressed)).toBe(original);
  });

  it('round-trips deflate-raw (no zlib header)', async () => {
    const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const compressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.deflateRaw(original, (err, out) => (err ? reject(err) : resolve(out)));
    });

    const decompressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.inflateRaw(compressed, (err, out) => (err ? reject(err) : resolve(out)));
    });
    expect(Array.from(decompressed)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('gunzip rejects on corrupted input', async () => {
    const garbage = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const err = await new Promise<Error | null>((resolve) => {
      zlib.gunzip(garbage, (e) => resolve(e));
    });
    expect(err).not.toBeNull();
  });
});

describe('zlib promise API', () => {
  it('promises.gzip + promises.gunzip round-trip', async () => {
    const original = 'promise-api payload';
    const compressed = await zlib.promises.gzip(original);
    const back = await zlib.promises.gunzip(compressed);
    expect(new TextDecoder().decode(back)).toBe('promise-api payload');
  });
});

describe('zlib streaming API', () => {
  it('createGunzip pipeline decompresses a gzipped payload', async () => {
    const original = new TextEncoder().encode('stream me through gunzip');

    // Pre-compress the payload using the callback API
    const compressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.gzip(original, (err, out) => (err ? reject(err) : resolve(out)));
    });

    const gunzip = zlib.createGunzip();
    const chunks: Uint8Array[] = [];
    gunzip.on('data', (c: unknown) => chunks.push(c as Uint8Array));

    // Feed compressed data into the stream
    gunzip.write(compressed);
    gunzip.end();

    await new Promise<void>((resolve) => gunzip.on('end', () => resolve()));

    const total = chunks.reduce((a, c) => a + c.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    expect(new TextDecoder().decode(merged)).toBe('stream me through gunzip');
  });

  it('pipe Readable → createGunzip → Writable end-to-end', async () => {
    const original = 'the quick brown fox';

    // Pre-compress
    const compressed = await new Promise<Uint8Array>((resolve, reject) => {
      zlib.gzip(original, (err, out) => (err ? reject(err) : resolve(out)));
    });

    // Build a Readable that emits the compressed bytes
    const source = new Readable({ read() {} });
    source.push(compressed);
    source.push(null);

    const decompressed: Uint8Array[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        decompressed.push(
          typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk
        );
        cb();
      },
    });

    const gunzip = zlib.createGunzip();
    source.pipe(gunzip).pipe(sink);

    await new Promise<void>((resolve) => sink.on('finish', () => resolve()));

    const total = decompressed.reduce((a, c) => a + c.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of decompressed) {
      merged.set(c, off);
      off += c.length;
    }
    expect(new TextDecoder().decode(merged)).toBe('the quick brown fox');
  });

  it('createDeflate + createInflate round-trip via streams', async () => {
    const original = new TextEncoder().encode('deflate streaming test');

    const deflate = zlib.createDeflate();
    const compressedChunks: Uint8Array[] = [];
    deflate.on('data', (c: unknown) => compressedChunks.push(c as Uint8Array));
    deflate.write(original);
    deflate.end();

    await new Promise<void>((resolve) => deflate.on('end', () => resolve()));

    const total = compressedChunks.reduce((a, c) => a + c.length, 0);
    const compressed = new Uint8Array(total);
    let off = 0;
    for (const c of compressedChunks) { compressed.set(c, off); off += c.length; }

    const inflate = zlib.createInflate();
    const inflatedChunks: Uint8Array[] = [];
    inflate.on('data', (c: unknown) => inflatedChunks.push(c as Uint8Array));
    inflate.write(compressed);
    inflate.end();

    await new Promise<void>((resolve) => inflate.on('end', () => resolve()));

    const totalI = inflatedChunks.reduce((a, c) => a + c.length, 0);
    const inflated = new Uint8Array(totalI);
    let offI = 0;
    for (const c of inflatedChunks) { inflated.set(c, offI); offI += c.length; }

    expect(new TextDecoder().decode(inflated)).toBe('deflate streaming test');
  });
});

describe('zlib sync API', () => {
  it('gzipSync round-trips via gunzipSync', () => {
    const input = new TextEncoder().encode('hello sync world');
    const gz = zlib.gzipSync(input);
    expect(gz).toBeInstanceOf(Uint8Array);
    expect(gz.length).toBeGreaterThan(0);
    const round = zlib.gunzipSync(gz);
    expect(new TextDecoder().decode(round)).toBe('hello sync world');
  });

  it('deflateSync round-trips via inflateSync', () => {
    const input = new TextEncoder().encode('deflate me');
    const out = zlib.deflateSync(input);
    const back = zlib.inflateSync(out);
    expect(new TextDecoder().decode(back)).toBe('deflate me');
  });

  it('gunzipSync throws on invalid input', () => {
    expect(() => zlib.gunzipSync(new Uint8Array([1, 2, 3]))).toThrow();
  });
});

describe('zlib.constants', () => {
  it('exposes standard compression constants', () => {
    expect(zlib.constants.Z_BEST_SPEED).toBe(1);
    expect(zlib.constants.Z_BEST_COMPRESSION).toBe(9);
    expect(zlib.constants.Z_DEFAULT_COMPRESSION).toBe(-1);
    expect(zlib.constants.Z_FINISH).toBe(4);
  });
});
