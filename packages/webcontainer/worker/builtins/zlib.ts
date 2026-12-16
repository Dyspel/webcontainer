/**
 * Node.js `zlib` built-in polyfill.
 *
 * Wraps the browser's native `CompressionStream` / `DecompressionStream`
 * (available in all modern browsers and Node 18+ globalThis) to provide
 * gzip, deflate, and deflate-raw compression.
 *
 * Streaming API: createGzip / createGunzip / createDeflate / createInflate
 *   Return Transform streams that buffer input until final() then flush
 *   the compressed or decompressed result in one chunk. True chunked
 *   pipelining is possible via DecompressionStream's native streaming
 *   but complicates the Transform wrapper; most packages just want a
 *   one-shot pipe, so buffer-and-flush is sufficient for the common case.
 *
 * Callback API: gzip / gunzip / deflate / inflate / deflateRaw / inflateRaw
 *   Accept a Buffer/Uint8Array + callback. Callback is invoked with
 *   (err, Uint8Array).
 *
 * Sync API (gzipSync / gunzipSync / ...): backed by pako (pure-JS zlib).
 * Blocks the calling task until complete. Fine for small inputs; prefer
 * the async or streaming API for large payloads.
 */

import { Transform } from './stream.js';
import type { HandleTracker } from '../node-runtime.js';
import { wrapAsBuffer } from './buffer.js';
// @ts-ignore — pako ships only CJS with no type declarations
import pako from 'pako';
// @ts-ignore — Google's brotli decoder (Apache-2.0), CJS without type declarations
import brotliDecodeBuffer from 'brotli/decompress.js';

/**
 * Brotli decompression through Google's reference decoder, ported to JS
 * (the `brotli` package's decoder only: ~61 KB gzipped with its dictionary).
 * Errors carry Node's message and errno: a cut-off stream is
 * "unexpected end of file" (Z_BUF_ERROR, -5), anything else
 * "Decompression failed" (-6). Compression is not provided: a real brotli
 * encoder compiled to wasm costs ~440 KB gzipped (measured, see
 * docs/CAPABILITY-MATRIX.md).
 */
function brotliDecode(input: Uint8Array): Uint8Array {
  try {
    return (brotliDecodeBuffer as (b: Uint8Array) => Uint8Array)(input);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    const truncated = input.length === 0 || /end of input|bit_end_pos/i.test(msg);
    const err = new Error(truncated ? 'unexpected end of file' : 'Decompression failed') as Error & { code: string; errno: number };
    err.code = truncated ? 'Z_BUF_ERROR' : 'ERR_BROTLI_DECOMPRESSION_FAILED';
    err.errno = truncated ? -5 : -6;
    throw err;
  }
}

function brotliCompressUnavailable(api: string): Error {
  const err = new Error(
    `zlib.${api}: brotli compression is not available in this runtime (decompression is)`,
  ) as Error & { code: string };
  err.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
  return err;
}

type ZlibFormat = 'gzip' | 'deflate' | 'deflate-raw' | 'br';

/**
 * Check whether CompressionStream is available in the current runtime.
 * Older browsers or Node < 18 may not have it, in which case the module
 * throws with a helpful message instead of silently doing nothing.
 */
function requireCompressionStream(): void {
  if (typeof CompressionStream === 'undefined') {
    throw new Error(
      'zlib: CompressionStream is not available in this runtime. ' +
      'Upgrade to a modern browser or Node.js >= 18.'
    );
  }
}

/**
 * Pipe a Uint8Array through a CompressionStream or DecompressionStream
 * and return the resulting bytes.
 */
async function pipeThrough(
  input: Uint8Array,
  // The DOM type signature for CompressionStream uses a ReadableWritablePair
  // whose type parameters differ slightly from plain Uint8Array; we cast
  // through unknown to keep the helper generic.
  stream: CompressionStream | DecompressionStream
): Promise<Uint8Array> {
  const src = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(input);
      controller.close();
    },
  });
  const piped = src.pipeThrough(stream as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  const chunks: Uint8Array[] = [];
  const reader = piped.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function compress(input: Uint8Array, format: ZlibFormat): Promise<Uint8Array> {
  if (format === 'br') throw brotliCompressUnavailable('brotliCompress');
  requireCompressionStream();
  return pipeThrough(input, new CompressionStream(format));
}

async function decompress(input: Uint8Array, format: ZlibFormat): Promise<Uint8Array> {
  if (format === 'br') return brotliDecode(input);
  requireCompressionStream();
  return pipeThrough(input, new DecompressionStream(format));
}

/**
 * `stream._handle` — in Node, the native zlib binding object behind a stream.
 *
 * Libraries reach it for two things. Some only need it to exist: ssh2 does
 * `const ZlibHandle = createInflate()._handle.constructor` at module scope,
 * so without it ssh2 — and everything that requires ssh2 (node-ssh,
 * ssh2-sftp-client, docker-modem → dockerode) — fails to LOAD, whether or not
 * compression is ever negotiated. Others drive the binding directly
 * (`init` / `write` / `writeSync`), which is a synchronous streaming codec
 * this runtime does not have (it compresses through CompressionStream, async,
 * whole-buffer).
 *
 * So the handle has Node's shape and lifecycle (`close`, `reset`, `params`),
 * and the raw codec entry points throw, saying what is missing, at the point
 * of use — instead of an unrelated TypeError at require time.
 */
class Zlib {
  constructor(_mode?: number) {}
  private unavailable(method: string): never {
    const err = new Error(
      `zlib: the raw binding handle (Zlib#${method}) is not available in this runtime — ` +
      'use the zlib stream, callback or *Sync APIs',
    ) as Error & { code: string };
    err.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
    throw err;
  }
  init(): never { return this.unavailable('init'); }
  write(): never { return this.unavailable('write'); }
  writeSync(): never { return this.unavailable('writeSync'); }
  params(): void {}
  reset(): void {}
  close(): void {}
}

/** Give `stream` its `_handle`; cleared when the stream closes, as Node does. */
function attachHandle<T extends object>(stream: T): T {
  Object.defineProperty(stream, '_handle', { value: new Zlib(), writable: true, configurable: true, enumerable: true });
  (stream as unknown as { once(ev: string, fn: () => void): void }).once('close', () => {
    (stream as unknown as { _handle: Zlib | null })._handle = null;
  });
  return stream;
}

/**
 * Build a Transform stream that buffers all writes, then emits the
 * compressed or decompressed result as a single chunk on final().
 */
function makeTransform(format: ZlibFormat, mode: 'compress' | 'decompress'): Transform {
  const chunks: Uint8Array[] = [];
  return attachHandle(new Transform({
    transform(chunk, _encoding, cb) {
      chunks.push(
        typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : chunk
      );
      cb();
    },
    final(this: Transform, cb) {
      (async () => {
        try {
          const total = chunks.reduce((a, c) => a + c.length, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.length;
          }
          const result = mode === 'compress'
            ? await compress(merged, format)
            : await decompress(merged, format);
          this.push(result);
          cb();
        } catch (err) {
          cb(err as Error);
        }
      })();
    },
  }));
}

/**
 * Build a Transform subclass for one zlib format. Node's zlib exposes
 * named constructors (Deflate, DeflateRaw, Gzip, etc.) that subclasses
 * extend (`class DeflateCRC32Stream extends DeflateRaw`). Without a
 * real class shape, the user's `extends` errors with "Class extends
 * value undefined". This factory mirrors Node's surface: each named
 * constructor instantiates a Transform pre-wired with the right
 * compress/decompress logic.
 */
function buildZlibTransformOpts(format: ZlibFormat, mode: 'compress' | 'decompress') {
  return {
    transform(this: Transform & { __chunks?: Uint8Array[] }, chunk: unknown, _encoding: BufferEncoding, cb: (err?: Error | null) => void) {
      this.__chunks ??= [];
      this.__chunks.push(
        typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : chunk as Uint8Array
      );
      cb();
    },
    final(this: Transform & { __chunks?: Uint8Array[] }, cb: (err?: Error | null) => void) {
      const chunks = this.__chunks ?? [];
      (async () => {
        try {
          const total = chunks.reduce((a, c) => a + c.length, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.length;
          }
          const result = mode === 'compress'
            ? await compress(merged, format)
            : await decompress(merged, format);
          this.push(result);
          cb();
        } catch (err) {
          cb(err as Error);
        }
      })();
    },
  };
}

// Named subclasses so `class X extends DeflateRaw` parses. Node's zlib
// exports each format as a named constructor; downstream libraries
// (crc32-stream, archiver, sharp) subclass them. Without a real class
// shape the user's `extends` errors with "Class extends value undefined".
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class Deflate extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('deflate', 'compress')); attachHandle(this); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class Inflate extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('deflate', 'decompress')); attachHandle(this); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class Gzip extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('gzip', 'compress')); attachHandle(this); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class Gunzip extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('gzip', 'decompress')); attachHandle(this); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class DeflateRaw extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('deflate-raw', 'compress')); attachHandle(this); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class InflateRaw extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('deflate-raw', 'decompress')); attachHandle(this); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class Unzip extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('gzip', 'decompress')); attachHandle(this); }
}
// Brotli: decompression is real (see brotliDecode); compression is not
// available, so BrotliCompress still parses as a base class but throws when
// constructed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class BrotliCompress extends (Transform as any) {
  constructor() {
    super();
    throw brotliCompressUnavailable('BrotliCompress');
  }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class BrotliDecompress extends (Transform as any) {
  constructor(_options?: unknown) { super(buildZlibTransformOpts('br', 'decompress')); attachHandle(this); }
}

function cbify(
  fn: (input: Uint8Array, format: ZlibFormat) => Promise<Uint8Array>,
  format: ZlibFormat,
  tracker: HandleTracker
) {
  return (
    input: Uint8Array | string,
    optsOrCb: unknown,
    maybeCb?: (err: Error | null, out: Uint8Array) => void
  ) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (
      err: Error | null,
      out: Uint8Array
    ) => void;
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;

    // Hold the runtime alive until the async work completes.
    const handle = {};
    tracker.addHandle(handle);

    fn(bytes, format)
      .then((out) => {
        try {
          // A Buffer, as from the *Sync variants — callers call .toString() on it.
          cb(null, wrapAsBuffer(out) as unknown as Uint8Array);
        } finally {
          tracker.removeHandle(handle);
        }
      })
      .catch((err) => {
        try {
          cb(err as Error, new Uint8Array(0));
        } finally {
          tracker.removeHandle(handle);
        }
      });
  };
}

function toUint8(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data && typeof data === 'object' && 'buffer' in data) {
    return new Uint8Array((data as ArrayBufferView).buffer, (data as ArrayBufferView).byteOffset, (data as ArrayBufferView).byteLength);
  }
  throw new TypeError('zlib: input must be a Buffer, Uint8Array, or string');
}

const pakoAny = pako as unknown as {
  gzip: (d: Uint8Array) => Uint8Array;
  ungzip: (d: Uint8Array) => Uint8Array;
  deflate: (d: Uint8Array) => Uint8Array;
  inflate: (d: Uint8Array) => Uint8Array;
  deflateRaw: (d: Uint8Array) => Uint8Array;
  inflateRaw: (d: Uint8Array) => Uint8Array;
};

/**
 * A no-op tracker for module-level tests that don't run inside a runtime.
 */
const noopTracker: HandleTracker = {
  addHandle() {},
  removeHandle() {},
  getCwd() { return '/'; },
};

/**
 * Build the zlib module object for the builtins registry.
 *
 * The optional `tracker` keeps the runtime alive while async
 * callback-form compression is in-flight. Omit for standalone tests.
 */
export function createZlibModule(tracker: HandleTracker = noopTracker) {
  return {
    // Streaming API
    createGzip: () => makeTransform('gzip', 'compress'),
    createGunzip: () => makeTransform('gzip', 'decompress'),
    createDeflate: () => makeTransform('deflate', 'compress'),
    createInflate: () => makeTransform('deflate', 'decompress'),
    createDeflateRaw: () => makeTransform('deflate-raw', 'compress'),
    createInflateRaw: () => makeTransform('deflate-raw', 'decompress'),
    createUnzip: () => makeTransform('gzip', 'decompress'),

    // Constructor classes — Node's zlib exports these and downstream
    // libraries (crc32-stream, archiver, sharp) subclass them. Without
    // a real class shape `class X extends DeflateRaw` errors with
    // "Class extends value undefined is not a constructor or null".
    Deflate,
    Inflate,
    Gzip,
    Gunzip,
    DeflateRaw,
    InflateRaw,
    Unzip,
    BrotliCompress,
    BrotliDecompress,

    // Callback async API
    gzip: cbify(compress, 'gzip', tracker),
    gunzip: cbify(decompress, 'gzip', tracker),
    deflate: cbify(compress, 'deflate', tracker),
    inflate: cbify(decompress, 'deflate', tracker),
    deflateRaw: cbify(compress, 'deflate-raw', tracker),
    inflateRaw: cbify(decompress, 'deflate-raw', tracker),

    // Brotli: decompression is real (Google's decoder); compression is not
    // available. The compress functions keep Node's shape so
    // `promisify(zlib.brotliCompress)` at module top level still works
    // (rollup-plugin-visualizer does that); calling them reports the error.
    brotliCompress: (
      _input: Uint8Array | string,
      optsOrCb: unknown,
      maybeCb?: (err: Error | null, out: Uint8Array) => void,
    ): void => {
      const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as
        (err: Error | null, out: Uint8Array) => void;
      const err = brotliCompressUnavailable('brotliCompress');
      queueMicrotask(() => { try { cb?.(err, new Uint8Array(0)); } catch { /* ignore */ } });
    },
    brotliDecompress: cbify(decompress, 'br', tracker),
    createBrotliCompress: () => {
      throw brotliCompressUnavailable('createBrotliCompress');
    },
    createBrotliDecompress: () => makeTransform('br', 'decompress'),
    brotliCompressSync: () => {
      throw brotliCompressUnavailable('brotliCompressSync');
    },
    brotliDecompressSync: (data: unknown) => wrapAsBuffer(brotliDecode(toUint8(data))),

    // Sync API — backed by pako (pure-JS implementation). Blocking on
    // the main thread is tolerable for typical small inputs (config
    // blobs, asset manifests). Callers with large payloads should prefer
    // the async callback or streaming API.
    // Wrap results as Node-style Buffers (Uint8Array + Buffer.prototype
    // methods) so callers doing `data.readUInt32BE(...)` after a
    // sync decompress (saslprep in mongoose's auth path, every
    // pre-bundled CDN polyfill that gunzips embedded data) find the
    // method. pako returns a bare Uint8Array; without the wrap, those
    // callers throw "readUInt32BE is not a function".
    gzipSync: (data: unknown) => wrapAsBuffer(pakoAny.gzip(toUint8(data))),
    gunzipSync: (data: unknown) => wrapAsBuffer(pakoAny.ungzip(toUint8(data))),
    deflateSync: (data: unknown) => wrapAsBuffer(pakoAny.deflate(toUint8(data))),
    inflateSync: (data: unknown) => wrapAsBuffer(pakoAny.inflate(toUint8(data))),
    deflateRawSync: (data: unknown) => wrapAsBuffer(pakoAny.deflateRaw(toUint8(data))),
    inflateRawSync: (data: unknown) => wrapAsBuffer(pakoAny.inflateRaw(toUint8(data))),
    unzipSync: (data: unknown) => wrapAsBuffer(pakoAny.ungzip(toUint8(data))),

    // Promise API (Node 15+)
    promises: {
      gzip: (data: Uint8Array | string) =>
        compress(typeof data === 'string' ? new TextEncoder().encode(data) : data, 'gzip'),
      gunzip: (data: Uint8Array) => decompress(data, 'gzip'),
      deflate: (data: Uint8Array | string) =>
        compress(typeof data === 'string' ? new TextEncoder().encode(data) : data, 'deflate'),
      inflate: (data: Uint8Array) => decompress(data, 'deflate'),
      deflateRaw: (data: Uint8Array | string) =>
        compress(typeof data === 'string' ? new TextEncoder().encode(data) : data, 'deflate-raw'),
      inflateRaw: (data: Uint8Array) => decompress(data, 'deflate-raw'),
    },

    // Constants subset (Node exports these but most are unused)
    constants: {
      Z_NO_FLUSH: 0,
      Z_PARTIAL_FLUSH: 1,
      Z_SYNC_FLUSH: 2,
      Z_FULL_FLUSH: 3,
      Z_FINISH: 4,
      Z_BLOCK: 5,
      Z_OK: 0,
      Z_STREAM_END: 1,
      Z_NEED_DICT: 2,
      Z_ERRNO: -1,
      Z_STREAM_ERROR: -2,
      Z_DATA_ERROR: -3,
      Z_MEM_ERROR: -4,
      Z_BUF_ERROR: -5,
      Z_VERSION_ERROR: -6,
      Z_NO_COMPRESSION: 0,
      Z_BEST_SPEED: 1,
      Z_BEST_COMPRESSION: 9,
      Z_DEFAULT_COMPRESSION: -1,
      Z_FILTERED: 1,
      Z_HUFFMAN_ONLY: 2,
      Z_RLE: 3,
      Z_FIXED: 4,
      Z_DEFAULT_STRATEGY: 0,
      ZLIB_VERNUM: 4784,
      DEFLATE: 1,
      INFLATE: 2,
      GZIP: 3,
      GUNZIP: 4,
      DEFLATERAW: 5,
      INFLATERAW: 6,
      UNZIP: 7,
      BROTLI_DECODE: 8,
      BROTLI_ENCODE: 9,
      // Brotli parameter / mode constants — accessed by
      // rollup-plugin-visualizer's brotliOptions() and other size-meters.
      // Values match Node's source (deps/brotli/c/include/brotli/encode.h).
      BROTLI_OPERATION_PROCESS: 0,
      BROTLI_OPERATION_FLUSH: 1,
      BROTLI_OPERATION_FINISH: 2,
      BROTLI_OPERATION_EMIT_METADATA: 3,
      BROTLI_PARAM_MODE: 0,
      BROTLI_MODE_GENERIC: 0,
      BROTLI_MODE_TEXT: 1,
      BROTLI_MODE_FONT: 2,
      BROTLI_DEFAULT_MODE: 0,
      BROTLI_PARAM_QUALITY: 1,
      BROTLI_MIN_QUALITY: 0,
      BROTLI_MAX_QUALITY: 11,
      BROTLI_DEFAULT_QUALITY: 11,
      BROTLI_PARAM_LGWIN: 2,
      BROTLI_MIN_WINDOW_BITS: 10,
      BROTLI_MAX_WINDOW_BITS: 24,
      BROTLI_LARGE_MAX_WINDOW_BITS: 30,
      BROTLI_DEFAULT_WINDOW: 22,
      BROTLI_PARAM_LGBLOCK: 3,
      BROTLI_MIN_INPUT_BLOCK_BITS: 16,
      BROTLI_MAX_INPUT_BLOCK_BITS: 24,
      BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4,
      BROTLI_PARAM_SIZE_HINT: 5,
      BROTLI_PARAM_LARGE_WINDOW: 6,
      BROTLI_PARAM_NPOSTFIX: 7,
      BROTLI_PARAM_NDIRECT: 8,
      BROTLI_DECODER_RESULT_ERROR: 0,
      BROTLI_DECODER_RESULT_SUCCESS: 1,
      BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT: 2,
      BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT: 3,
      BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0,
      BROTLI_DECODER_PARAM_LARGE_WINDOW: 1,
    },
  };
}
