/**
 * Node.js `stream` built-in polyfill — real Readable/Writable/Duplex/
 * Transform/PassThrough with working pipe().
 *
 * This is a simplified flowing-mode implementation. Enough of the real
 * Node.js stream API for common npm packages that do:
 *    readable.pipe(writable)
 *    readable.on('data', chunk => ...)
 *    writable.write(chunk); writable.end()
 *
 * Not implemented: object mode, highWaterMark enforcement beyond a soft
 * buffer, cork/uncork, corked writes.
 */

import { completeStream } from './node-surface.js';
import { EventEmitter } from './events.js';

type Chunk = string | Uint8Array;

// -------------------------------------------------------------------------
//   Readable
// -------------------------------------------------------------------------

export class Readable extends EventEmitter {
  readable = true;
  private _buffer: Chunk[] = [];
  private _flowing: boolean | null = null;
  private _ended = false;
  /** @internal */ _endEmitted = false;
  private _destroyed = false;
  private _readFn: ((size: number) => void) | null = null;

  constructor(options?: { read?: (this: Readable, size: number) => void }) {
    super();
    if (options?.read) {
      this._readFn = options.read.bind(this);
    }
  }

  /**
   * Push a chunk into the buffer. Called by subclasses or by options.read.
   * Passing `null` signals end-of-stream.
   */
  push(chunk: Chunk | null): boolean {
    if (this._destroyed) return false;
    if (chunk === null) {
      this._ended = true;
      this._maybeFlush();
      return false;
    }
    this._buffer.push(chunk);
    this._maybeFlush();
    return true;
  }

  /**
   * In flowing mode: emit buffered chunks via 'data' events and, when
   * done, emit 'end' exactly once.
   */
  private _maybeFlush(): void {
    if (!this._flowing) return;
    if (this._endEmitted) return;
    queueMicrotask(() => {
      // Swallow ProcessExitError so it doesn't leak out of the
      // microtask as an uncaught exception. When a guest 'data'
      // handler calls process.exit, the throw unwinds the handler
      // but the microtask itself has no parent catch. The runtime
      // already records the exit elsewhere (via onExit); we just
      // need to stop propagation here.
      try {
        // The stream may have been destroyed between scheduling this
        // microtask and it running — buffer is set to undefined in that
        // path. Bail cleanly rather than throwing on `.length` of undef.
        if (!this._buffer) return;
        while (this._flowing && this._buffer.length > 0) {
          const chunk = this._buffer.shift()!;
          this.emit('data', chunk);
        }
        if (this._ended && this._buffer && this._buffer.length === 0 && !this._endEmitted) {
          this._endEmitted = true;
          this.readable = false;
          this.emit('end');
        }
      } catch (err) {
        if ((err as Error)?.name !== 'ProcessExitError') throw err;
      }
    });
  }

  override on(event: string, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (event === 'data' && this._flowing !== true) {
      this._flowing = true;
      this._maybeFlush();
      // Pull from the underlying source. Two patterns:
      //   1. `new Readable({ read })` — pulled via _readFn (set in ctor).
      //   2. `class X extends Readable { _read() {…} }` — subclasses
      //      override _read as a method. Real Node.js calls `this._read`
      //      on demand. Our earlier impl only handled (1) and silently
      //      stranded subclass-style streams (readdirp, npm tar, glob's
      //      internal stream wrappers) — they'd attach `.on('data')` and
      //      never receive a single chunk because _read never fired.
      //      That was why chokidar's directory walk produced no entries
      //      and Vite's HMR ended up watching only the config file.
      if (this._readFn) {
        this._readFn(16384);
      } else if (typeof (this as unknown as { _read?: (size: number) => void })._read === 'function') {
        try { (this as unknown as { _read: (size: number) => void })._read(16384); } catch { /* swallow — surfaces via 'error' if needed */ }
      }
    }
    return this;
  }

  pause(): this {
    this._flowing = false;
    return this;
  }

  resume(): this {
    this._flowing = true;
    this._maybeFlush();
    this._readFn?.(16384);
    return this;
  }

  /**
   * Pipe all data events to a writable destination. Returns the
   * destination so callers can chain (`a.pipe(b).pipe(c)`).
   */
  pipe<T extends Writable>(dest: T, options?: { end?: boolean }): T {
    const end = options?.end !== false;

    this.on('data', (chunk: unknown) => {
      dest.write(chunk as Chunk);
    });
    this.on('end', () => {
      if (end) dest.end();
    });
    this.on('error', (err: unknown) => {
      dest.emit('error', err);
    });

    // Start flowing
    if (this._flowing !== true) {
      this._flowing = true;
      this._maybeFlush();
      this._readFn?.(16384);
    }

    return dest;
  }

  setEncoding(_encoding: string): this {
    // Simplified: we always emit strings/Uint8Arrays as-is.
    // A full implementation would transcode; callers so far only need the method to exist.
    return this;
  }

  unpipe(_dest?: Writable): this { return this; }

  unshift(chunk: Chunk): void {
    if (chunk !== null && chunk !== undefined) {
      this._buffer.unshift(chunk);
    }
  }

  read(_size?: number): Chunk | null {
    if (this._buffer.length > 0) return this._buffer.shift()!;
    // Fall back to a bridged buffer if the stream subclass exposes
    // one. Not every subclass populates it, so guard with `?.`.
    const bridged = (this as unknown as { _readableBuffer?: Chunk[] })._readableBuffer;
    if (bridged && bridged.length > 0) return bridged.shift() as Chunk;
    if (this._ended) return null;
    return null;
  }

  /** Keep the event loop alive (Node.js stream API). No-op in WebContainer. */
  ref(): this { return this; }
  /** Allow the event loop to exit (Node.js stream API). No-op in WebContainer. */
  unref(): this { return this; }

  /**
   * Async iterator. It listens from the first step to the last: a chunk may
   * arrive while the consumer is busy with the one before. Leaving the loop
   * early destroys the stream, as in Node.
   */
  async *[Symbol.asyncIterator](): AsyncIterableIterator<Chunk> {
    const queue: Chunk[] = [];
    let done = this._endEmitted;
    let failure: { err: unknown } | null = null;
    let wake: (() => void) | null = null;
    const notify = () => { wake?.(); wake = null; };
    const onData = (chunk: unknown) => { queue.push(chunk as Chunk); notify(); };
    const onEnd = () => { done = true; notify(); };
    const onError = (err: unknown) => { failure = { err }; notify(); };
    const onClose = () => {
      if (!done && !failure) failure = { err: Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }) };
      notify();
    };
    if (this._destroyed && !done) onClose();
    this.on('end', onEnd);
    this.on('error', onError);
    this.on('close', onClose);
    this.on('data', onData);
    try {
      for (;;) {
        if (queue.length > 0) yield queue.shift()!;
        else if (failure) throw (failure as { err: unknown }).err;
        else if (done) return;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      this.removeListener('data', onData);
      this.removeListener('end', onEnd);
      this.removeListener('close', onClose);
      this.destroy();
      // An error that destroy() still reports has nobody else to hear it.
      queueMicrotask(() => this.removeListener('error', onError));
    }
  }

  destroy(err?: Error): this {
    if (this._destroyed) return this;
    this._destroyed = true;
    this.readable = false;
    // Subclass _destroy dispatch — see Writable.destroy for the same
    // pattern. tar-stream's parser, isomorphic-git's gzip reader, and
    // npm's `tar` all rely on _destroy to free streaming state.
    type DestroyMethod = (err: Error | null, cb: (e?: Error | null) => void) => void;
    const subclassDestroy = (this as unknown as { _destroy?: DestroyMethod })._destroy;
    const finish = (closeErr?: Error | null) => {
      queueMicrotask(() => {
        const finalErr = closeErr ?? err;
        if (finalErr) this.emit('error', finalErr);
        this.emit('close');
      });
    };
    if (typeof subclassDestroy === 'function') {
      try {
        subclassDestroy.call(this, err ?? null, (e) => finish(e));
      } catch (e) {
        finish(e as Error);
      }
    } else {
      finish();
    }
    return this;
  }

  /**
   * Readable.from(iterable|asyncIterable) — returns a Readable that
   * yields each value from the source. Used by Vite, Next.js, and
   * anything else that needs to hand a sync collection to a stream
   * consumer without a hand-rolled subclass.
   */
  static from(source: Iterable<unknown> | AsyncIterable<unknown>): Readable {
    const stream = new Readable();
    (async () => {
      try {
        // Handles both sync and async iterables; `for-await` is
        // permissive — a sync iterable becomes an async one implicitly.
        for await (const chunk of source as AsyncIterable<unknown>) {
          stream.push(chunk as Chunk);
        }
        stream.push(null);
      } catch (err) {
        stream.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    })();
    return stream;
  }
}

// -------------------------------------------------------------------------
//   Writable
// -------------------------------------------------------------------------

export class Writable extends EventEmitter {
  writable = true;
  private _ended = false;
  private _destroyed = false;
  private _writeFn: ((chunk: Chunk, encoding: string, cb: (err?: Error) => void) => void) | null = null;
  private _defaultEncoding = 'utf8';
  private _finalFn: ((cb: (err?: Error) => void) => void) | null = null;
  private _highWaterMark: number;
  private _bufferedBytes = 0;
  private _needDrain = false;

  constructor(options?: {
    write?: (this: Writable, chunk: Chunk, encoding: string, cb: (err?: Error) => void) => void;
    final?: (this: Writable, cb: (err?: Error) => void) => void;
    highWaterMark?: number;
  }) {
    super();
    this._highWaterMark = options?.highWaterMark ?? 16384;
    if (options?.write) {
      const wfn = options.write.bind(this);
      this._writeFn = wfn;
    }
    if (options?.final) {
      this._finalFn = options.final.bind(this);
    }
  }

  /** The encoding of strings written without one. */
  setDefaultEncoding(encoding: string): this {
    this._defaultEncoding = encoding;
    return this;
  }

  write(
    chunk: Chunk,
    encodingOrCb?: string | ((err?: Error) => void),
    cb?: (err?: Error) => void
  ): boolean {
    if (this._ended || this._destroyed) {
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      callback?.(new Error('write after end'));
      return false;
    }
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : this._defaultEncoding;
    const chunkLen = typeof chunk === 'string' ? chunk.length : chunk.length;
    this._bufferedBytes += chunkLen;

    // Resolve the write hook. Real Node supports BOTH patterns:
    //   1. `new Writable({ write })` — constructor option (this._writeFn).
    //   2. `class X extends Writable { _write(chunk, enc, cb) {…} }`
    //      — class method (canonical pattern, used by node-fetch's body
    //      sink, pino's destination stream, archiver, csv-stringify, etc).
    // The earlier impl only honored (1); subclasses' _write was stranded.
    // Same shape as the Readable._read bug fixed in 04db5da.
    type WriteMethod = (chunk: Chunk, enc: string, cb: (err?: Error) => void) => void;
    const subclassWrite = (this as unknown as { _write?: WriteMethod })._write;
    const writeHook: ((chunk: Chunk, cb: (err?: Error) => void) => void) | null =
      (this._writeFn ? (c, done) => this._writeFn!(c, encoding, done) : null) ??
      (typeof subclassWrite === 'function'
        ? (c, done) => subclassWrite.call(this, c, encoding, done)
        : null);

    if (writeHook) {
      writeHook(chunk, (err) => {
        this._bufferedBytes -= chunkLen;
        if (err) this.emit('error', err);
        callback?.(err);
        if (this._needDrain && this._bufferedBytes < this._highWaterMark) {
          this._needDrain = false;
          this.emit('drain');
        }
      });
    } else {
      queueMicrotask(() => {
        this.emit('data', chunk);
        this._bufferedBytes -= chunkLen;
        if (this._needDrain && this._bufferedBytes < this._highWaterMark) {
          this._needDrain = false;
          this.emit('drain');
        }
      });
      callback?.();
    }

    if (this._bufferedBytes >= this._highWaterMark) {
      this._needDrain = true;
      return false; // signal backpressure
    }
    return true;
  }

  end(
    chunk?: Chunk | (() => void),
    encodingOrCb?: string | (() => void),
    cb?: () => void
  ): this {
    // Node's end() overloads: end(), end(chunk), end(chunk, enc),
    // end(chunk, cb), end(cb), end(chunk, enc, cb). Collapse into
    // a canonical (chunk?, encoding?, callback?) triple.
    let realChunk: Chunk | undefined;
    let encoding: string | undefined;
    let callback: (() => void) | undefined;
    if (typeof chunk === 'function') {
      callback = chunk as () => void;
    } else {
      realChunk = chunk as Chunk | undefined;
      if (typeof encodingOrCb === 'function') {
        callback = encodingOrCb;
      } else {
        encoding = encodingOrCb;
        callback = cb;
      }
    }

    if (realChunk !== undefined) {
      this.write(realChunk, encoding);
    }
    if (this._ended) return this;
    this._ended = true;
    this.writable = false;

    const finishCallback = (err?: Error) => {
      queueMicrotask(() => {
        if (err) this.emit('error', err);
        else {
          this.emit('finish');
          this.emit('close');
        }
      });
      callback?.();
    };

    // Subclass _final dispatch — same rationale as _write above. Used
    // by Node's zlib gzip/brotli wrappers and any stream that needs to
    // flush an internal terminator after the last write.
    type FinalMethod = (cb: (err?: Error) => void) => void;
    const subclassFinal = (this as unknown as { _final?: FinalMethod })._final;
    const finalHook =
      this._finalFn ?? (typeof subclassFinal === 'function' ? subclassFinal.bind(this) : null);
    if (finalHook) {
      finalHook(finishCallback);
    } else {
      finishCallback();
    }
    return this;
  }

  destroy(err?: Error): this {
    if (this._destroyed) return this;
    this._destroyed = true;
    this.writable = false;
    // Subclass _destroy hook — invoked by real Node before the close
    // event. Cleanup needs (file descriptors, child workers, async
    // resources) hang off this. We pass the cause-error in and emit
    // the synthetic events from the callback so the order matches Node.
    type DestroyMethod = (err: Error | null, cb: (e?: Error | null) => void) => void;
    const subclassDestroy = (this as unknown as { _destroy?: DestroyMethod })._destroy;
    const finish = (closeErr?: Error | null) => {
      queueMicrotask(() => {
        const finalErr = closeErr ?? err;
        if (finalErr) this.emit('error', finalErr);
        this.emit('close');
      });
    };
    if (typeof subclassDestroy === 'function') {
      try {
        subclassDestroy.call(this, err ?? null, (e) => finish(e));
      } catch (e) {
        finish(e as Error);
      }
    } else {
      finish();
    }
    return this;
  }
}

// -------------------------------------------------------------------------
//   Duplex / Transform / PassThrough
// -------------------------------------------------------------------------

/**
 * A Duplex stream is Readable AND Writable. We inherit from Readable and
 * manually wire a Writable-compatible write/end/destroy onto the same
 * instance.
 */
export class Duplex extends Readable {
  writable = true;
  private _duplexEnded = false;

  /**
   * Duplex.write delivers a chunk to the WRITABLE side — i.e., calls
   * the subclass's `_write` (or constructor `write` option). It must
   * NOT push the chunk to the READABLE buffer; the writable and
   * readable sides of a Duplex are independent. The earlier
   * implementation conflated them, so e.g. `tls.connect`'s socket
   * loopback'd every write back into its own 'data' event — which
   * meant a Postgres SSLRequest sent via socket.write() was echoed
   * to the same socket's 'data' listener, and the real reply from
   * upstream was hidden behind 8 bytes of self-echo.
   */
  write(
    chunk: Chunk,
    _encodingOrCb?: string | ((err?: Error) => void),
    cb?: (err?: Error) => void
  ): boolean {
    if (this._duplexEnded) return false;
    const callback = typeof _encodingOrCb === 'function' ? _encodingOrCb : cb;
    type WriteHook = (chunk: Chunk, encoding: string, cb: (err?: Error) => void) => void;
    const subclassWrite = (this as unknown as { _write?: WriteHook })._write;
    if (typeof subclassWrite === 'function') {
      try {
        subclassWrite.call(this, chunk, 'utf8', (err?: Error) => {
          if (err) this.emit('error', err);
          callback?.(err);
        });
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        this.emit('error', e);
        callback?.(e);
      }
    } else {
      // No subclass hook: silently drop. Real Node would buffer
      // forever in this state; dropping matches what null-_write
      // streams do in our other surfaces. NEVER push to the
      // readable side — see class comment above.
      callback?.();
    }
    return true;
  }

  end(chunk?: Chunk): this {
    if (chunk !== undefined) this.write(chunk);
    if (this._duplexEnded) return this;
    this._duplexEnded = true;
    this.writable = false;
    this.push(null);
    queueMicrotask(() => this.emit('finish'));
    return this;
  }
}

/**
 * Transform: Duplex where each write is transformed and pushed as read.
 * Supports an optional `final` hook that runs when the writable side
 * ends — useful for libraries that need to emit a terminal chunk after
 * all input has been consumed (e.g., zlib compression).
 */
type TransformFn = (
  this: Transform,
  chunk: Chunk,
  encoding: string,
  cb: (err?: Error | null, data?: Chunk) => void
) => void;
type FlushFn = (this: Transform, cb: (err?: Error | null, data?: Chunk) => void) => void;

export class Transform extends Duplex {
  /** Constructor-option transform — null if a subclass provides `_transform` instead. */
  private _ctorTransform: TransformFn | null;
  /** Constructor-option flush hook (different from Writable._final — emits a trailing chunk). */
  private _ctorFlush: FlushFn | null;

  constructor(options?: {
    transform?: TransformFn;
    flush?: FlushFn;
    final?: (this: Transform, cb: (err?: Error | null) => void) => void;
  }) {
    super();
    this._ctorTransform = options?.transform ?? null;
    // Accept either `flush` (the canonical Transform option) or `final`
    // (which historically people pass to Transform too).
    this._ctorFlush = options?.flush ?? (options?.final as unknown as FlushFn | undefined) ?? null;
  }

  override write(
    chunk: Chunk,
    encodingOrCb?: string | ((err?: Error) => void),
    cb?: (err?: Error) => void
  ): boolean {
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8';

    // Resolve _transform hook: prefer constructor option, then a
    // subclass class method (`class X extends Transform { _transform(){…} }`),
    // then the no-op passthrough. The old impl froze the choice to
    // "passthrough" in the constructor — subclass `_transform` methods
    // were silently ignored. zlib, csv-parse, csv-stringify, multer's
    // body parsers, archiver's entry encoders all use the subclass form.
    const subclassTransform = (this as unknown as { _transform?: TransformFn })._transform;
    const transformFn: TransformFn =
      this._ctorTransform ??
      (typeof subclassTransform === 'function' ? subclassTransform : (c, _e, done) => done(null, c));

    transformFn.call(this, chunk, encoding, (err, data) => {
      if (err) {
        this.emit('error', err);
        callback?.(err);
        return;
      }
      if (data !== undefined) this.push(data);
      callback?.();
    });
    return true;
  }

  override end(chunk?: Chunk): this {
    if (chunk !== undefined) this.write(chunk);

    // Resolve _flush hook: constructor option, then subclass class
    // method. Real Node calls `_flush` (with a (err, data) callback)
    // before the readable side ends — used by zlib/brotli to emit
    // their terminator, by CSV libs to emit a header/footer, by
    // archiver to write a central directory record.
    const subclassFlush = (this as unknown as { _flush?: FlushFn })._flush;
    const flushFn = this._ctorFlush ?? (typeof subclassFlush === 'function' ? subclassFlush : null);
    if (flushFn) {
      flushFn.call(this, (err, data) => {
        if (err) {
          this.emit('error', err);
          return;
        }
        if (data !== undefined) this.push(data);
        super.end();
      });
      return this;
    }

    return super.end();
  }
}

/**
 * PassThrough: Transform that forwards chunks unchanged. Useful as an
 * adapter for piping.
 */
export class PassThrough extends Transform {
  constructor() {
    super();
  }
}

// -------------------------------------------------------------------------
//   Module helpers
// -------------------------------------------------------------------------

/**
 * Node's stream.pipeline: pipe a chain of streams together and invoke
 * a callback when the chain finishes or errors.
 */
export function pipeline(
  ...args: unknown[]
): void {
  const cb = args[args.length - 1] as (err?: Error) => void;
  const streams = args.slice(0, -1) as Array<Readable | Writable>;

  if (streams.length < 2) {
    cb(new Error('pipeline requires at least 2 streams'));
    return;
  }

  let current = streams[0] as Readable;
  for (let i = 1; i < streams.length; i++) {
    const next = streams[i] as Writable;
    current.pipe(next as unknown as Writable);
    current = next as unknown as Readable;
  }

  const last = streams[streams.length - 1];
  last.on('finish', () => cb());
  last.on('close', () => cb());
  last.on('error', (err: unknown) => cb(err as Error));
  streams[0].on('error', (err: unknown) => cb(err as Error));
}

/**
 * Node's stream.finished: invoke callback when a stream finishes.
 */
export function finished(
  stream: Readable | Writable,
  cb: (err?: Error) => void
): () => void {
  let done = false;
  const onFinish = () => {
    if (done) return;
    done = true;
    cb();
  };
  const onError = (err: unknown) => {
    if (done) return;
    done = true;
    cb(err as Error);
  };

  // Check if the stream has already ended/closed (late listener support).
  // Node.js checks _readableState.endEmitted — we check our flags.
  const r = stream as Readable;
  if (r._endEmitted || r.readable === false || (stream as Writable).writable === false) {
    queueMicrotask(onFinish);
    return () => { done = true; };
  }

  stream.on('end', onFinish);
  stream.on('finish', onFinish);
  stream.on('close', onFinish);
  stream.on('error', onError);
  return () => {
    done = true;
  };
}

/**
 * Build the stream module object for the builtins registry.
 */
/**
 * Returns the default highWaterMark. Node uses 16KB for non-object
 * mode and 16 for object mode.
 */
let defaultHighWaterMark = 16 * 1024;
let defaultObjectHighWaterMark = 16;
export function getDefaultHighWaterMark(objectMode: boolean): number {
  return objectMode ? defaultObjectHighWaterMark : defaultHighWaterMark;
}
/** stream.setDefaultHighWaterMark(objectMode, value). */
export function setDefaultHighWaterMark(objectMode: boolean, value: number): void {
  if (objectMode) defaultObjectHighWaterMark = value;
  else defaultHighWaterMark = value;
}

// ── Standard state properties ──────────────────────────────────────────
//
// Node streams expose their state as properties: `destroyed`, `errored`,
// `closed`, `readableEnded`, `writableEnded`, `writableFinished`, … None of
// them existed here, so `if (stream.destroyed) return` — the guard nearly
// every stream consumer writes — read `undefined` and carried on.
//
// They are views over the fields the classes above already keep, plus four
// facts recorded as the corresponding event goes out. Each is an accessor on
// the prototype with a setter that converts it to an own data property, so a
// subclass that assigns `this.destroyed = …` (net.Socket, user streams) keeps
// working.
type StreamState = {
  _destroyed?: boolean; _ended?: boolean; _endEmitted?: boolean; _flowing?: boolean | null; _buffer?: Chunk[];
  _bufferedBytes?: number; _needDrain?: boolean; _highWaterMark?: number; _duplexEnded?: boolean;
  _errored?: unknown; _closed?: boolean; _finished?: boolean; _didRead?: boolean;
};
function defineState(proto: object, defs: Record<string, (s: StreamState) => unknown>): void {
  for (const [key, read] of Object.entries(defs)) {
    Object.defineProperty(proto, key, {
      configurable: true,
      enumerable: false,
      get(this: StreamState) { return read(this); },
      set(this: object, value: unknown) { Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true }); },
    });
  }
}
function recordOnEmit(proto: { emit: (event: string, ...args: unknown[]) => boolean }): void {
  const emit = proto.emit;
  proto.emit = function (this: StreamState, event: string, ...args: unknown[]): boolean {
    if (event === 'data') this._didRead = true;
    else if (event === 'error') { if (this._errored == null) this._errored = args[0] ?? new Error('Unknown stream error'); }
    else if (event === 'finish') this._finished = true;
    else if (event === 'close') this._closed = true;
    return emit.call(this, event, ...args);
  };
}
recordOnEmit(Readable.prototype as unknown as { emit: (event: string, ...args: unknown[]) => boolean });
recordOnEmit(Writable.prototype as unknown as { emit: (event: string, ...args: unknown[]) => boolean });
const chunkLength = (c: Chunk): number => (typeof c === 'string' ? c.length : (c as { length?: number })?.length ?? 1);
const common = {
  destroyed: (s: StreamState) => s._destroyed === true,
  errored: (s: StreamState) => s._errored ?? null,
  closed: (s: StreamState) => s._closed === true,
};
defineState(Readable.prototype, {
  ...common,
  readableEnded: (s) => s._endEmitted === true,
  readableFlowing: (s) => s._flowing ?? null,
  readableLength: (s) => (s._buffer ?? []).reduce((n, c) => n + chunkLength(c), 0),
  readableDidRead: (s) => s._didRead === true,
  readableAborted: (s) => s._destroyed === true && s._endEmitted !== true,
  readableHighWaterMark: () => getDefaultHighWaterMark(false),
  readableObjectMode: () => false,
  readableEncoding: () => null,
});
defineState(Writable.prototype, {
  ...common,
  writableEnded: (s) => s._ended === true,
  writableFinished: (s) => s._finished === true,
  writableLength: (s) => s._bufferedBytes ?? 0,
  writableNeedDrain: (s) => s._needDrain === true,
  writableHighWaterMark: (s) => s._highWaterMark ?? getDefaultHighWaterMark(false),
  writableObjectMode: () => false,
  writableCorked: () => 0,
});
// A Duplex is a Readable here, with its own writable half.
defineState(Duplex.prototype, {
  writableEnded: (s) => s._duplexEnded === true,
  writableFinished: (s) => s._finished === true,
  writableLength: () => 0,
  writableNeedDrain: () => false,
  writableHighWaterMark: () => getDefaultHighWaterMark(false),
  writableObjectMode: () => false,
  writableCorked: () => 0,
});

/**
 * Function-style constructor exposed as `require('stream').Stream`.
 *
 * Older streams ecosystems — `readable-stream` (which winston, pino,
 * mongoose, browserify, and a long tail of npm depend on) — do:
 *   var Stream = require('stream');
 *   function Readable(options) { …; Stream.call(this); }
 * That `Stream.call(this)` works only when Stream is a function
 * constructor. Our `Readable` is a real ES6 `class`, which throws
 * "Class constructor Readable cannot be invoked without 'new'".
 *
 * The shim mimics the original ES5-era `Stream` (essentially
 * EventEmitter + a `.pipe` method): calling it as a function is a
 * no-op on an already-initialized EventEmitter, calling it with
 * `new` produces a fresh Readable. Its prototype chain points at
 * Readable.prototype so `class X extends Stream {}` keeps working
 * for the modern callers we already supported.
 */
function StreamCompat(this: object): unknown {
  if (!(this instanceof StreamCompat)) {
    // Called as `Stream.call(thatInstance)` — `thatInstance` is
    // already an EventEmitter (or descendant), so there's nothing
    // to initialize. Match real Node, which uses Stream purely as
    // a "marker" base class in this idiom.
    return undefined;
  }
  return new Readable();
}
(StreamCompat as unknown as { prototype: object }).prototype = Readable.prototype;

/**
 * Every Node stream is `instanceof Stream`, writable ones and HTTP messages
 * included; here only Readable shares StreamCompat's prototype. Classes that
 * are streams without extending Readable or Writable set IS_STREAM.
 */
export const IS_STREAM = Symbol.for('webcontainer.isStream');
Object.defineProperty(StreamCompat, Symbol.hasInstance, {
  value(this: unknown, value: unknown): boolean {
    const ordinary = Function.prototype[Symbol.hasInstance].call(this as never, value);
    // Subclasses inherit this method and keep the ordinary meaning.
    if (ordinary || this !== StreamCompat) return ordinary;
    return value instanceof Writable || (typeof value === 'object' && value !== null && IS_STREAM in value);
  },
});

export function createStreamModule() {
  // Real Node's `require('stream')` returns the Stream class itself,
  // with Readable/Writable/etc. attached as static properties. Both
  // idioms must work:
  //   1. `class X extends require('stream') {}`            (modern)
  //   2. `const Stream = require('stream'); Stream.call(this)` (legacy
  //      readable-stream → used transitively by winston, pino, …)
  // Idiom 1 needs Stream to be a constructor; idiom 2 needs it to be
  // callable WITHOUT `new`. ES6 `class` satisfies (1) but not (2);
  // ES5 function constructor satisfies both. We export StreamCompat
  // as the module's default and attach Readable/Writable/etc. as
  // static properties — mirroring real Node's internal layout.
  const mod = StreamCompat as unknown as Record<string, unknown> & {
    prototype: object;
  };
  mod.Readable = Readable;
  mod.Writable = Writable;
  mod.Duplex = Duplex;
  mod.Transform = Transform;
  mod.PassThrough = PassThrough;
  mod.pipeline = pipeline;
  mod.finished = finished;
  mod.getDefaultHighWaterMark = getDefaultHighWaterMark;
  completeStream(mod);
  mod.Stream = StreamCompat;
  // Real Node's `require('stream').EventEmitter` returns the EE class
  // (it's re-exported from the events module). Several real packages
  // do `class X extends require('stream').EventEmitter` instead of
  // importing 'events' directly — @redis/client does this in
  // dist/lib/client/cache.js. Without this, redis fails at module-init
  // with "Class extends value undefined". Mirror Node's exposure.
  mod.EventEmitter = EventEmitter;
  mod.default = mod; // for ESM `import Stream from 'stream'`
  return mod as unknown as typeof Readable & {
    Readable: typeof Readable;
    Writable: typeof Writable;
    Duplex: typeof Duplex;
    Transform: typeof Transform;
    PassThrough: typeof PassThrough;
    pipeline: typeof pipeline;
    finished: typeof finished;
    getDefaultHighWaterMark: typeof getDefaultHighWaterMark;
    Stream: typeof Readable;
    default: unknown;
  };
}

// Legacy plain-object shape kept for compatibility with any imports
// that expected a non-callable object. createStreamModule is the
// real factory used by the builtins registry.
function _legacyShape() {
  return {
    Readable,
    Writable,
    Duplex,
    Transform,
    PassThrough,
    pipeline,
    finished,
    getDefaultHighWaterMark,
    // Aliases some packages check for
    Stream: Readable,
  };
}
