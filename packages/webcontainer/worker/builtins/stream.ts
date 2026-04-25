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
        while (this._flowing && this._buffer.length > 0) {
          const chunk = this._buffer.shift()!;
          this.emit('data', chunk);
        }
        if (this._ended && this._buffer.length === 0 && !this._endEmitted) {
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
    // A full implementation would transcode, but cc-wasm only needs the method to exist.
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

  /** Async iterator — used by execa and stream.pipeline() to consume data. */
  async *[Symbol.asyncIterator](): AsyncIterableIterator<Chunk> {
    // Yield buffered chunks first
    while (this._buffer.length > 0) {
      yield this._buffer.shift()!;
    }
    if (this._ended) return;
    // Wait for new chunks via 'data' events
    while (true) {
      const chunk: Chunk | null = await new Promise((resolve) => {
        const onData = (data: unknown) => {
          this.removeListener('data', onData);
          this.removeListener('end', onEnd);
          resolve(data as Chunk);
        };
        const onEnd = () => {
          this.removeListener('data', onData);
          this.removeListener('end', onEnd);
          resolve(null);
        };
        this.on('data', onData);
        this.on('end', onEnd);
      });
      if (chunk === null) return;
      yield chunk;
    }
  }

  destroy(err?: Error): this {
    if (this._destroyed) return this;
    this._destroyed = true;
    this.readable = false;
    queueMicrotask(() => {
      if (err) this.emit('error', err);
      this.emit('close');
    });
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
  private _writeFn: ((chunk: Chunk, cb: (err?: Error) => void) => void) | null = null;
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
      this._writeFn = (chunk, cb) => wfn(chunk, 'utf8', cb);
    }
    if (options?.final) {
      this._finalFn = options.final.bind(this);
    }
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
    const chunkLen = typeof chunk === 'string' ? chunk.length : chunk.length;
    this._bufferedBytes += chunkLen;

    if (this._writeFn) {
      this._writeFn(chunk, (err) => {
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

    if (this._finalFn) {
      this._finalFn(finishCallback);
    } else {
      finishCallback();
    }
    return this;
  }

  destroy(err?: Error): this {
    if (this._destroyed) return this;
    this._destroyed = true;
    this.writable = false;
    queueMicrotask(() => {
      if (err) this.emit('error', err);
      this.emit('close');
    });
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

  write(
    chunk: Chunk,
    _encodingOrCb?: string | ((err?: Error) => void),
    cb?: (err?: Error) => void
  ): boolean {
    if (this._duplexEnded) return false;
    this.push(chunk);
    const callback = typeof _encodingOrCb === 'function' ? _encodingOrCb : cb;
    callback?.();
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
export class Transform extends Duplex {
  private _transformFn: (
    this: Transform,
    chunk: Chunk,
    encoding: string,
    cb: (err?: Error | null, data?: Chunk) => void
  ) => void;
  private _finalFn:
    | ((this: Transform, cb: (err?: Error | null) => void) => void)
    | null;

  constructor(options?: {
    transform?: (
      this: Transform,
      chunk: Chunk,
      encoding: string,
      cb: (err?: Error | null, data?: Chunk) => void
    ) => void;
    final?: (this: Transform, cb: (err?: Error | null) => void) => void;
  }) {
    super();
    this._transformFn =
      options?.transform ??
      function (chunk, _encoding, cb) {
        cb(null, chunk);
      };
    this._finalFn = options?.final ?? null;
  }

  override write(
    chunk: Chunk,
    encodingOrCb?: string | ((err?: Error) => void),
    cb?: (err?: Error) => void
  ): boolean {
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8';
    this._transformFn.call(this, chunk, encoding, (err, data) => {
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

    if (this._finalFn) {
      // Run the final hook asynchronously; after it completes, signal
      // end-of-stream to the readable side via push(null).
      this._finalFn.call(this, (err) => {
        if (err) {
          this.emit('error', err);
          return;
        }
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
export function getDefaultHighWaterMark(objectMode: boolean): number {
  return objectMode ? 16 : 16 * 1024;
}

export function createStreamModule() {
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
