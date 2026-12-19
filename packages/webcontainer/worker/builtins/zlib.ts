/**
 * Node.js `zlib` built-in polyfill.
 *
 * `Zlib` below is Node's binding object, written over pako's port of the
 * zlib library. Streams, the *Sync functions and code that drives
 * `stream._handle` itself (ssh2, pngjs) all go through it, so data comes out
 * as it is produced and `flush()` works.
 *
 * The callback functions use the browser's CompressionStream when it can do
 * the job (it is much faster on large inputs) and `Zlib` otherwise.
 */

import { Transform } from './stream.js';
import type { HandleTracker } from '../node-runtime.js';
import { wrapAsBuffer } from './buffer.js';
// @ts-ignore — pako ships only CJS with no type declarations
import pakoDeflate from 'pako/lib/zlib/deflate.js';
// @ts-ignore
import pakoInflate from 'pako/lib/zlib/inflate.js';
// @ts-ignore
import PakoStream from 'pako/lib/zlib/zstream.js';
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

/** Node exports these; most are unused here. */
const CONSTANTS = {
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
};

// ───────────────────────────── the binding ─────────────────────────────

const { Z_NO_FLUSH, Z_FULL_FLUSH, Z_FINISH, Z_BLOCK, Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_DATA_ERROR, Z_BUF_ERROR,
  DEFLATE, INFLATE, GZIP, GUNZIP, DEFLATERAW, INFLATERAW, UNZIP } = CONSTANTS;
/** Not a zlib mode: brotli is decoded whole, by brotliDecode. */
const BROTLI_DECODE = CONSTANTS.BROTLI_DECODE;

const ERROR_NAMES: Record<number, string> = {
  2: 'Z_NEED_DICT', [-1]: 'Z_ERRNO', [-2]: 'Z_STREAM_ERROR', [-3]: 'Z_DATA_ERROR', [-4]: 'Z_MEM_ERROR', [-5]: 'Z_BUF_ERROR', [-6]: 'Z_VERSION_ERROR',
};

interface PakoState {
  input: Uint8Array | null; next_in: number; avail_in: number;
  output: Uint8Array | null; next_out: number; avail_out: number;
  msg: string; state: unknown;
}

const EMPTY = new Uint8Array(0);

/** A Buffer, typed as the bytes it is. */
const asBuffer = (bytes: Uint8Array): Uint8Array => wrapAsBuffer(bytes) as unknown as Uint8Array;

/**
 * The object behind `stream._handle`. `init` and `write` have the binding's
 * own signatures; after a write, `state[0]` is the room left in the output
 * and `state[1]` the input not yet read.
 */
class Zlib {
  onerror: ((message: string, errno: number, code: string) => void) | null = null;
  private strm = new PakoStream() as PakoState;
  private mode: number;
  private windowBits = 15;
  private level = -1;
  private memLevel = 8;
  private strategy = 0;
  private state: { [index: number]: number } = [0, 0];
  private dictionary: Uint8Array | undefined;
  private processCallback: (() => void) | undefined;
  private started = false;
  private closed = false;

  constructor(mode: number) { this.mode = mode; }

  init(windowBits: number, level: number, memLevel: number, strategy: number, state: { [index: number]: number }, processCallback?: () => void, dictionary?: Uint8Array): void {
    this.windowBits = windowBits; this.level = level; this.memLevel = memLevel; this.strategy = strategy;
    this.state = state; this.processCallback = processCallback;
    this.dictionary = dictionary && dictionary.length ? dictionary : undefined;
    this.started = false;
  }

  private get deflates(): boolean { return this.mode === DEFLATE || this.mode === GZIP || this.mode === DEFLATERAW; }

  /** Set up zlib's own state; also what reset() comes back to. */
  private start(): number {
    this.strm = new PakoStream() as PakoState;
    this.started = true;
    const bits = this.windowBits;
    let status: number;
    if (this.deflates) {
      const window = this.mode === GZIP ? bits + 16 : this.mode === DEFLATERAW ? -Math.max(9, bits) : bits;
      status = pakoDeflate.deflateInit2(this.strm, this.level, 8, window, this.memLevel, this.strategy);
      if (status === Z_OK && this.dictionary) status = pakoDeflate.deflateSetDictionary(this.strm, this.dictionary);
    } else {
      const window = this.mode === GUNZIP ? (bits || 15) + 16 : this.mode === INFLATERAW ? -(bits || 15) : bits;
      status = pakoInflate.inflateInit2(this.strm, window);
      if (status === Z_OK && this.dictionary && this.mode === INFLATERAW) status = pakoInflate.inflateSetDictionary(this.strm, this.dictionary);
    }
    return status;
  }

  private run(flush: number): number {
    const { strm } = this;
    if (this.deflates) return pakoDeflate.deflate(strm, flush);
    let status = pakoInflate.inflate(strm, flush) as number;
    if (status === Z_NEED_DICT && this.dictionary && this.mode !== INFLATERAW) {
      status = pakoInflate.inflateSetDictionary(strm, this.dictionary);
      if (status === Z_OK) status = pakoInflate.inflate(strm, flush);
      else if (status === Z_DATA_ERROR) status = Z_NEED_DICT;
    }
    // A gzip file may be several members one after another.
    while (strm.avail_in > 0 && this.mode === GUNZIP && status === Z_STREAM_END && strm.input![strm.next_in] !== 0) {
      pakoInflate.inflateReset(strm);
      status = pakoInflate.inflate(strm, flush);
    }
    return status;
  }

  writeSync(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
    if (this.closed) throw new Error('zlib binding closed');
    const bytes = input ?? EMPTY;
    if (this.mode === UNZIP) {
      // Decided by the first byte; until there is one, there is nothing to do.
      if (inLen === 0 && flush !== Z_FINISH) { this.state[0] = outLen; this.state[1] = 0; return; }
      this.mode = bytes[inOff] === 0x1f ? GUNZIP : INFLATE;
    }
    let status = this.started ? Z_OK : this.start();
    const { strm } = this;
    if (status === Z_OK) {
      strm.input = bytes; strm.next_in = inOff; strm.avail_in = inLen;
      strm.output = out; strm.next_out = outOff; strm.avail_out = outLen;
      status = this.run(flush);
    }
    this.state[0] = strm.avail_out;
    this.state[1] = strm.avail_in;
    if (status === Z_OK || status === Z_STREAM_END) {
      if (status === Z_OK && strm.avail_out !== 0 && flush === Z_FINISH) this.fail('unexpected end of file', Z_BUF_ERROR);
    } else if (status === Z_BUF_ERROR) {
      if (flush === Z_FINISH && strm.avail_out !== 0) this.fail('unexpected end of file', Z_BUF_ERROR);
    } else if (status === Z_NEED_DICT) this.fail(this.dictionary ? 'Bad dictionary' : 'Missing dictionary', status);
    else this.fail(strm.msg || 'Zlib error', status);
  }

  write(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
    queueMicrotask(() => {
      if (this.closed) return;
      let failed = false;
      const { onerror } = this;
      this.onerror = (...args) => { failed = true; onerror?.(...args); };
      try { this.writeSync(flush, input, inOff, inLen, out, outOff, outLen); } finally { this.onerror = onerror; }
      if (!failed) this.processCallback?.call(this);
    });
  }

  private fail(message: string, errno: number): void { this.onerror?.(message, errno, ERROR_NAMES[errno] ?? String(errno)); }

  /** pako cannot change level mid-stream: the new one counts after a reset(). */
  params(level: number, strategy: number): void { this.level = level; this.strategy = strategy; }
  reset(): void { this.started = false; }
  close(): void { this.closed = true; this.onerror = null; }
}

// ───────────────────────────── options ─────────────────────────────

interface ZlibOptions {
  flush?: number; finishFlush?: number; chunkSize?: number; windowBits?: number; level?: number; memLevel?: number; strategy?: number;
  dictionary?: Uint8Array | ArrayBuffer; info?: boolean; maxOutputLength?: number;
}

function nodeError<E extends Error>(Type: new (message: string) => E, code: string, message: string): E {
  return Object.assign(new Type(message), { code });
}

function numberIn(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  if (typeof value !== 'number') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" property must be of type number. Received ${value === null ? 'null' : `type ${typeof value}`}`);
  if (value < min || value > max) {
    throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "${name}" is out of range. It must be >= ${min}${max === Infinity ? '' : ` and <= ${max}`}. Received ${value}`);
  }
  return value;
}

interface Settings {
  flush: number; finishFlush: number; chunkSize: number; windowBits: number; level: number; memLevel: number; strategy: number;
  dictionary?: Uint8Array; info: boolean; maxOutputLength: number;
}

function settings(mode: number, options: ZlibOptions | null | undefined): Settings {
  const o = options ?? {};
  // 0 means "the size in the header", which only a reader of headers can use.
  const reads = mode === INFLATE || mode === GUNZIP || mode === UNZIP;
  const { dictionary } = o;
  if (dictionary !== undefined && !ArrayBuffer.isView(dictionary) && !(dictionary instanceof ArrayBuffer)) {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "options.dictionary" property must be an instance of Buffer, TypedArray, DataView, or ArrayBuffer. Received type ${typeof dictionary}`);
  }
  return {
    chunkSize: numberIn(o.chunkSize, 'options.chunkSize', 64, Infinity, 16 * 1024),
    flush: numberIn(o.flush, 'options.flush', Z_NO_FLUSH, Z_BLOCK, Z_NO_FLUSH),
    finishFlush: numberIn(o.finishFlush, 'options.finishFlush', Z_NO_FLUSH, Z_BLOCK, Z_FINISH),
    windowBits: reads && (o.windowBits === undefined || o.windowBits === null || o.windowBits === 0) ? 0
      : numberIn(o.windowBits, 'options.windowBits', mode === GZIP ? 9 : 8, 15, 15),
    level: numberIn(o.level, 'options.level', -1, 9, -1),
    memLevel: numberIn(o.memLevel, 'options.memLevel', 1, 9, 8),
    strategy: numberIn(o.strategy, 'options.strategy', 0, 4, 0),
    dictionary: dictionary === undefined ? undefined : toUint8(dictionary),
    info: !!o.info,
    maxOutputLength: numberIn(o.maxOutputLength, 'options.maxOutputLength', 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  };
}

function toUint8(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new Uint8Array(data as ArrayBuffer);
  const got = data === null || data === undefined ? String(data) : typeof data === 'object' ? 'an instance of Object' : `type ${typeof data} (${String(data)})`;
  throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "buffer" argument must be of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer. Received ${got}`);
}

function join(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

const tooLarge = (max: number): Error => nodeError(RangeError, 'ERR_BUFFER_TOO_LARGE', `Cannot create a Buffer larger than ${max} bytes`);

/** Run `input` through the handle, giving `emit` each piece of output. Throws what the handle reports. */
function pump(handle: Zlib, state: Uint32Array, input: Uint8Array, flush: number, chunkSize: number, emit: (chunk: Uint8Array) => void): void {
  let failure: Error | null = null;
  handle.onerror = (message, errno, code) => { failure = Object.assign(new Error(message), { errno, code }); };
  let offset = 0;
  for (;;) {
    const out = new Uint8Array(chunkSize);
    const available = input.length - offset;
    handle.writeSync(flush, input, offset, available, out, 0, chunkSize);
    if (failure) throw failure;
    const written = chunkSize - state[0];
    offset += available - state[1];
    if (written > 0) emit(out.subarray(0, written));
    // A full output buffer means there is more to come.
    if (state[0] !== 0) return;
  }
}

function open(mode: number, set: Settings): { handle: Zlib; state: Uint32Array } {
  const handle = new Zlib(mode);
  const state = new Uint32Array(2);
  handle.init(set.windowBits, set.level, set.memLevel, set.strategy, state, undefined, set.dictionary);
  return { handle, state };
}

function runSync(mode: number, data: unknown, options?: ZlibOptions): Uint8Array {
  const input = toUint8(data);
  const set = settings(mode, options);
  let out: Uint8Array;
  if (mode === BROTLI_DECODE) {
    out = brotliDecode(input);
    if (out.length > set.maxOutputLength) throw tooLarge(set.maxOutputLength);
  } else {
    const { handle, state } = open(mode, set);
    const chunks: Uint8Array[] = [];
    let total = 0;
    pump(handle, state, input, set.finishFlush, set.chunkSize, (chunk) => {
      total += chunk.length;
      if (total > set.maxOutputLength) throw tooLarge(set.maxOutputLength);
      chunks.push(chunk);
    });
    handle.close();
    out = join(chunks);
  }
  return asBuffer(out);
}

// ───────────────────────────── streams ─────────────────────────────

type Done = (err?: Error | null) => void;

interface ZlibStream extends Transform {
  _handle: Zlib | null;
  _set: Settings;
  _mode: number;
  _state: Uint32Array;
  /** Compressed input, for brotli only. */
  _held: Uint8Array[];
  _produced: number;
  bytesWritten: number;
  flush(kind?: number | Done, callback?: Done): void;
  params(level: number, strategy: number, callback?: Done): void;
  reset(): void;
  close(callback?: () => void): void;
  _processChunk(chunk: Uint8Array, flush: number, callback?: Done): Uint8Array | void;
}

/**
 * An empty chunk written in place of data, saying "flush here". Keyed by its
 * ArrayBuffer: the stream may hand _transform another view of it.
 */
const flushMarks = new WeakMap<object, number>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TransformBase = Transform as any;

/** Node's shared base: a function, since `zlib.Inflate.call(this, options)` is how pngjs extends it. */
function ZlibBase(this: ZlibStream, options: ZlibOptions | undefined, mode: number): void {
  const set = settings(mode, options);
  TransformBase.call(this, { autoDestroy: true, ...options, objectMode: false, writableObjectMode: false, readableObjectMode: false, flush: undefined });
  this._set = set;
  this._mode = mode;
  this._held = [];
  this._produced = 0;
  this.bytesWritten = 0;
  const { handle, state } = open(mode, set);
  this._handle = handle;
  this._state = state;
}
ZlibBase.prototype = Object.create(TransformBase.prototype, { constructor: { value: ZlibBase, writable: true, configurable: true } });

/** What Transform's code calls on a stream, and what it keeps on one. */
interface Internals {
  _transform(chunk: unknown, encoding: unknown, done: Done): void;
  _flush(done: Done): void;
  _destroy(err: Error | null, done: Done): void;
  closed: boolean;
  writableFinished: boolean;
  writableEnded: boolean;
}

const base = ZlibBase.prototype as ZlibStream & Internals;

/** Push what `chunk` yields. */
function through(stream: ZlibStream, chunk: Uint8Array, flush: number): void {
  if (!stream._handle) return;
  stream.bytesWritten += chunk.length;
  pump(stream._handle, stream._state, chunk, flush, stream._set.chunkSize, (out) => {
    stream._produced += out.length;
    if (stream._produced > stream._set.maxOutputLength) throw tooLarge(stream._set.maxOutputLength);
    stream.push(asBuffer(out));
  });
}

base._transform = function (this: ZlibStream & Internals, chunk: unknown, _encoding: unknown, done: Done): void {
  const bytes = chunk as Uint8Array;
  if (this._mode === BROTLI_DECODE) {
    if (bytes.length) { this._held.push(bytes); this.bytesWritten += bytes.length; }
    done();
    return;
  }
  try { through(this, bytes, flushMarks.get(bytes.buffer) ?? this._set.flush); } catch (err) { done(err as Error); return; }
  done();
};

base._flush = function (this: ZlibStream & Internals, done: Done): void {
  try {
    if (this._mode === BROTLI_DECODE) this.push(asBuffer(brotliDecode(join(this._held))));
    else through(this, EMPTY, this._set.finishFlush);
  } catch (err) { done(err as Error); return; }
  done();
};

base._destroy = function (this: ZlibStream & Internals, err: Error | null, done: Done): void {
  this._handle?.close();
  this._handle = null;
  done(err);
};

base.flush = function (this: ZlibStream & Internals, kind?: number | Done, callback?: Done): void {
  const done = typeof kind === 'function' ? kind : callback;
  if (this.writableFinished) { if (done) queueMicrotask(() => done()); return; }
  if (this.writableEnded) { if (done) this.once('end', done as () => void); return; }
  const mark = asBuffer(new Uint8Array(0));
  flushMarks.set(mark.buffer, typeof kind === 'number' ? kind : Z_FULL_FLUSH);
  this.write(mark, done as Done);
};

base.params = function (this: ZlibStream & Internals, level: number, strategy: number, callback?: Done): void {
  numberIn(level, 'level', -1, 9, -1);
  numberIn(strategy, 'strategy', 0, 4, 0);
  this.flush(CONSTANTS.Z_SYNC_FLUSH, (err) => {
    if (!err) this._handle?.params(level, strategy);
    callback?.(err);
  });
};

base.reset = function (this: ZlibStream): void { this._handle?.reset(); };

base.close = function (this: ZlibStream & Internals, callback?: () => void): void {
  if (callback) { if (this.closed) queueMicrotask(callback); else this.once('close', callback); }
  this.destroy();
};

base._processChunk = function (this: ZlibStream & Internals, chunk: Uint8Array, flush: number, callback?: Done): Uint8Array | void {
  if (typeof callback === 'function') {
    try { through(this, chunk, flush); } catch (err) { callback(err as Error); return; }
    callback();
    return;
  }
  const out: Uint8Array[] = [];
  pump(this._handle as Zlib, this._state, chunk, flush, this._set.chunkSize, (piece) => out.push(piece));
  return asBuffer(join(out));
};

interface ZlibClass { new (options?: ZlibOptions): ZlibStream; (options?: ZlibOptions): ZlibStream; prototype: ZlibStream }

/** One of the constructors: usable with or without `new`, and as a base class either way. */
function zlibClass(name: string, mode: number): ZlibClass {
  const Class = function (this: ZlibStream | undefined, options?: ZlibOptions): ZlibStream | void {
    if (!(this instanceof (Class as unknown as Function))) return new Class(options);
    ZlibBase.call(this as ZlibStream, options, mode);
  } as unknown as ZlibClass;
  Object.defineProperty(Class, 'name', { value: name });
  Class.prototype = Object.create(base, { constructor: { value: Class, writable: true, configurable: true } });
  Object.setPrototypeOf(Class, ZlibBase);
  return Class;
}

const Deflate = zlibClass('Deflate', DEFLATE);
const Inflate = zlibClass('Inflate', INFLATE);
const Gzip = zlibClass('Gzip', GZIP);
const Gunzip = zlibClass('Gunzip', GUNZIP);
const DeflateRaw = zlibClass('DeflateRaw', DEFLATERAW);
const InflateRaw = zlibClass('InflateRaw', INFLATERAW);
const Unzip = zlibClass('Unzip', UNZIP);
const BrotliDecompress = zlibClass('BrotliDecompress', BROTLI_DECODE);
// Brotli compression is not available, so BrotliCompress still parses as a
// base class but throws when constructed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class BrotliCompress extends (Transform as any) {
  constructor() {
    super();
    throw brotliCompressUnavailable('BrotliCompress');
  }
}

// ───────────────────────────── callbacks ─────────────────────────────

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

/** What CompressionStream calls each mode. It has no UNZIP. */
const NATIVE: Record<number, [format: CompressionFormat, compresses: boolean]> = {
  [DEFLATE]: ['deflate', true], [INFLATE]: ['deflate', false], [GZIP]: ['gzip', true], [GUNZIP]: ['gzip', false],
  [DEFLATERAW]: ['deflate-raw', true], [INFLATERAW]: ['deflate-raw', false],
};

async function runAsync(mode: number, input: Uint8Array, options?: ZlibOptions): Promise<Uint8Array> {
  settings(mode, options);
  const native = NATIVE[mode];
  // `info` and unset options change nothing about the bytes.
  const plain = !options || Object.entries(options).every(([key, value]) => value === undefined || key === 'info');
  if (native && plain && typeof CompressionStream === 'function') {
    const [format, compresses] = native;
    try {
      return asBuffer(await pipeThrough(input, compresses ? new CompressionStream(format) : new DecompressionStream(format)));
    } catch {
      // It refuses gzip files of several members, and its errors are not
      // Node's. Run it again below for the right answer.
    }
  }
  return runSync(mode, input, options);
}

type Callback = (err: Error | null, out?: unknown) => void;

function checkCallback(callback: unknown): asserts callback is Callback {
  if (typeof callback !== 'function') {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "callback" argument must be of type function. Received ${callback === undefined || callback === null ? String(callback) : `type ${typeof callback}`}`);
  }
}

function callbackForm(mode: number, Engine: ZlibClass, tracker: HandleTracker) {
  return (data: Uint8Array | string, optionsOrCallback: unknown, maybeCallback?: Callback): void => {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback as ZlibOptions | undefined;
    checkCallback(callback);
    const input = toUint8(data);
    settings(mode, options);
    // Hold the runtime alive until the async work completes.
    const handle = {};
    tracker.addHandle(handle);
    const finish = (err: Error | null, out?: unknown): void => {
      try { if (err) callback(err); else callback(null, out); } finally { tracker.removeHandle(handle); }
    };
    runAsync(mode, input, options).then(
      (buffer) => finish(null, options?.info ? { buffer, engine: new Engine(options) } : buffer),
      (err: Error) => finish(err),
    );
  };
}

function syncForm(mode: number, Engine: ZlibClass) {
  return (data: unknown, options?: ZlibOptions): Uint8Array => {
    const buffer = runSync(mode, data, options);
    return options?.info ? { buffer, engine: new Engine(options) } as unknown as Uint8Array : buffer;
  };
}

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
  const promise = (mode: number) => async (data: Uint8Array | string, options?: ZlibOptions) => runAsync(mode, toUint8(data), options);
  return {
    createGzip: (options?: ZlibOptions) => new Gzip(options),
    createGunzip: (options?: ZlibOptions) => new Gunzip(options),
    createDeflate: (options?: ZlibOptions) => new Deflate(options),
    createInflate: (options?: ZlibOptions) => new Inflate(options),
    createDeflateRaw: (options?: ZlibOptions) => new DeflateRaw(options),
    createInflateRaw: (options?: ZlibOptions) => new InflateRaw(options),
    createUnzip: (options?: ZlibOptions) => new Unzip(options),

    Deflate,
    Inflate,
    Gzip,
    Gunzip,
    DeflateRaw,
    InflateRaw,
    Unzip,
    BrotliCompress,
    BrotliDecompress,

    gzip: callbackForm(GZIP, Gzip, tracker),
    gunzip: callbackForm(GUNZIP, Gunzip, tracker),
    deflate: callbackForm(DEFLATE, Deflate, tracker),
    inflate: callbackForm(INFLATE, Inflate, tracker),
    deflateRaw: callbackForm(DEFLATERAW, DeflateRaw, tracker),
    inflateRaw: callbackForm(INFLATERAW, InflateRaw, tracker),
    unzip: callbackForm(UNZIP, Unzip, tracker),

    // The compress functions keep Node's shape so
    // `promisify(zlib.brotliCompress)` at module top level still works
    // (rollup-plugin-visualizer does that); calling them reports the error.
    brotliCompress: (_input: Uint8Array | string, optionsOrCallback: unknown, maybeCallback?: Callback): void => {
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
      checkCallback(callback);
      queueMicrotask(() => callback(brotliCompressUnavailable('brotliCompress')));
    },
    brotliDecompress: callbackForm(BROTLI_DECODE, BrotliDecompress, tracker),
    createBrotliCompress: () => {
      throw brotliCompressUnavailable('createBrotliCompress');
    },
    createBrotliDecompress: () => new BrotliDecompress(),
    brotliCompressSync: () => {
      throw brotliCompressUnavailable('brotliCompressSync');
    },
    brotliDecompressSync: (data: unknown, options?: { maxOutputLength?: number }) => runSync(BROTLI_DECODE, data, { maxOutputLength: options?.maxOutputLength }),

    gzipSync: syncForm(GZIP, Gzip),
    gunzipSync: syncForm(GUNZIP, Gunzip),
    deflateSync: syncForm(DEFLATE, Deflate),
    inflateSync: syncForm(INFLATE, Inflate),
    deflateRawSync: syncForm(DEFLATERAW, DeflateRaw),
    inflateRawSync: syncForm(INFLATERAW, InflateRaw),
    unzipSync: syncForm(UNZIP, Unzip),

    promises: {
      gzip: promise(GZIP),
      gunzip: promise(GUNZIP),
      deflate: promise(DEFLATE),
      inflate: promise(INFLATE),
      deflateRaw: promise(DEFLATERAW),
      inflateRaw: promise(INFLATERAW),
    },

    constants: CONSTANTS,
  };
}
