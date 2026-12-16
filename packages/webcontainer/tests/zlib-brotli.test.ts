/**
 * Brotli decompression in a guest: the bytes Node's own brotli encoder
 * produces come back identical through brotliDecompressSync, the callback
 * API, createBrotliDecompress / new BrotliDecompress streams; a cut-off
 * stream fails with Node's message and errno. Compression is not available
 * and says so with a code. Before, every brotli call threw "not supported".
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { brotliCompressSync } from 'node:zlib';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
}, 30_000);

const TEXT = 'hello brotli — ünïcode ✓ '.repeat(40) + 'END';
const BIG = Buffer.alloc(300_000);
for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31 + (i >> 7)) & 255;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const MAIN = `
const zlib = require('zlib');
const fs = require('fs');
const { pipeline, Writable } = require('stream');
const crypto = require('crypto');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const errOf = (fn) => { try { fn(); return null; } catch (e) { return { message: e.message, code: e.code, errno: e.errno }; } };
const collect = (stream, file) => new Promise((resolve, reject) => {
  const parts = [];
  pipeline(fs.createReadStream(file), stream, new Writable({ write(c, _e, cb) { parts.push(c); cb(); } }), (e) => e ? reject(e) : resolve(Buffer.concat(parts)));
});
(async () => {
  const out = {};
  const text = fs.readFileSync('text.br');
  const big = fs.readFileSync('big.br');
  out.syncText = zlib.brotliDecompressSync(text).toString('utf8');
  out.syncIsBuffer = Buffer.isBuffer(zlib.brotliDecompressSync(text));
  out.syncBig = sha(zlib.brotliDecompressSync(big));
  out.callback = await new Promise((r) => zlib.brotliDecompress(text, (e, b) => r(e ? 'ERR ' + e.message : b.toString('utf8'))));
  out.stream = sha(await collect(zlib.createBrotliDecompress(), 'big.br'));
  out.klass = (await collect(new zlib.BrotliDecompress(), 'text.br')).toString('utf8');
  out.truncated = errOf(() => zlib.brotliDecompressSync(big.subarray(0, big.length - 3)));
  out.compressSync = errOf(() => zlib.brotliCompressSync(Buffer.from('x'))).code;
  out.compressCb = await new Promise((r) => zlib.brotliCompress(Buffer.from('x'), (e) => r(e && e.code)));
  console.log('RESULT ' + JSON.stringify(out));
})();
`;

describe('zlib brotli decompression in a guest', () => {
  it('decodes what Node encodes, through every API shape', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.mount({
        'text.br': { file: { contents: brotliCompressSync(Buffer.from(TEXT)) } },
        'big.br': { file: { contents: brotliCompressSync(BIG) } },
        'main.js': { file: { contents: MAIN } },
      });
      const p = await c.spawn('node', ['main.js']);
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      expect(await p.exit, out).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      expect(line, out).toBeTruthy();
      const r = JSON.parse(line!.slice(7));
      expect(r.syncText).toBe(TEXT);
      expect(r.syncIsBuffer).toBe(true);
      expect(r.syncBig).toBe(sha(BIG));
      expect(r.callback).toBe(TEXT);
      expect(r.stream).toBe(sha(BIG));
      expect(r.klass).toBe(TEXT);
      expect(r.truncated).toEqual({ message: 'unexpected end of file', code: 'Z_BUF_ERROR', errno: -5 });
      expect(r.compressSync).toBe('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
      expect(r.compressCb).toBe('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    } finally {
      c.teardown();
    }
  });
});
