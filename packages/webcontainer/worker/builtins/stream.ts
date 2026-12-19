/**
 * Node.js `stream`: Node's own implementation (node-stream.generated.ts),
 * plus what that package leaves out: the conversions from and to web streams.
 */
import NodeStream from './node-stream.generated.js';
import { wrapAsBuffer } from './buffer.js';
import { EventEmitter } from './events.js';
import { nextTick } from './node-stream-deps.js';
import { completeStream } from './node-surface.js';

type Callback = (err?: Error | null) => void;

export interface ReadableOptions {
  highWaterMark?: number;
  encoding?: string;
  objectMode?: boolean;
  emitClose?: boolean;
  autoDestroy?: boolean;
  signal?: AbortSignal;
  construct?(this: Readable, cb: Callback): void;
  read?(this: Readable, size: number): void;
  destroy?(this: Readable, err: Error | null, cb: Callback): void;
}
export interface WritableOptions {
  highWaterMark?: number;
  decodeStrings?: boolean;
  defaultEncoding?: string;
  objectMode?: boolean;
  emitClose?: boolean;
  autoDestroy?: boolean;
  signal?: AbortSignal;
  construct?(this: Writable, cb: Callback): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  write?(this: Writable, chunk: any, encoding: string, cb: Callback): void;
  final?(this: Writable, cb: Callback): void;
  destroy?(this: Writable, err: Error | null, cb: Callback): void;
}
export interface TransformOptions extends Omit<DuplexOptions, 'final'> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transform?(this: Transform, chunk: any, encoding: string, cb: (err?: Error | null, data?: any) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  flush?(this: Transform, cb: (err?: Error | null, data?: any) => void): void;
  final?(this: Transform, cb: Callback): void;
}
export interface DuplexOptions extends Omit<ReadableOptions, 'construct' | 'read' | 'destroy'>, Omit<WritableOptions, 'construct' | 'write' | 'final' | 'destroy' | 'signal'> {
  allowHalfOpen?: boolean;
  read?(this: Duplex, size: number): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  write?(this: Duplex, chunk: any, encoding: string, cb: Callback): void;
  final?(this: Duplex, cb: Callback): void;
  destroy?(this: Duplex, err: Error | null, cb: Callback): void;
}

/** The legacy base class; `require('stream')` itself. */
export interface Stream extends EventEmitter {}
export interface Readable extends Stream {
  readable: boolean;
  destroyed: boolean;
  readonly readableEnded: boolean;
  readonly readableFlowing: boolean | null;
  push(chunk: unknown, encoding?: string): boolean;
  unshift(chunk: unknown, encoding?: string): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  read(size?: number): any;
  pause(): this;
  resume(): this;
  isPaused(): boolean;
  pipe<T>(dest: T, options?: { end?: boolean }): T;
  unpipe(dest?: unknown): this;
  setEncoding(encoding: string): this;
  destroy(err?: Error | null): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [Symbol.asyncIterator](): AsyncIterableIterator<any>;
}
interface WritableSide {
  writable: boolean;
  destroyed: boolean;
  readonly writableEnded: boolean;
  readonly writableFinished: boolean;
  readonly writableNeedDrain: boolean;
  write(chunk: unknown, encodingOrCb?: string | Callback | null, cb?: Callback): boolean;
  end(chunk?: unknown, encodingOrCb?: string | Callback | null, cb?: Callback): this;
  cork(): void;
  uncork(): void;
  setDefaultEncoding(encoding: string): this;
  destroy(err?: Error | null): this;
}
export interface Writable extends Stream, WritableSide {}
export interface Duplex extends Readable, WritableSide { destroyed: boolean; destroy(err?: Error | null): this }
export interface Transform extends Duplex {}
export interface PassThrough extends Transform {}

interface Constructor<T, O> {
  new (options?: O): T;
  (this: unknown, options?: O): void;
  prototype: T;
}

export const Stream = NodeStream as unknown as Constructor<Stream, unknown>;
export const Readable = NodeStream.Readable as unknown as Constructor<Readable, ReadableOptions> & {
  from(source: Iterable<unknown> | AsyncIterable<unknown>, options?: ReadableOptions): Readable;
  fromWeb(stream: ReadableStream, options?: ReadableOptions): Readable;
  toWeb(stream: Readable): ReadableStream;
};
export const Writable = NodeStream.Writable as unknown as Constructor<Writable, WritableOptions> & {
  fromWeb(stream: WritableStream, options?: WritableOptions): Writable;
  toWeb(stream: Writable): WritableStream;
};
export const Duplex = NodeStream.Duplex as unknown as Constructor<Duplex, DuplexOptions> & {
  from(source: unknown): Duplex;
  fromWeb(pair: { readable: ReadableStream; writable: WritableStream }, options?: DuplexOptions): Duplex;
  toWeb(stream: Duplex): { readable: ReadableStream; writable: WritableStream };
};
export const Transform = NodeStream.Transform as unknown as Constructor<Transform, TransformOptions>;
export const PassThrough = NodeStream.PassThrough as unknown as Constructor<PassThrough, TransformOptions>;
export const pipeline = NodeStream.pipeline as (...args: unknown[]) => Writable;
export const finished = NodeStream.finished as (stream: unknown, optionsOrCb: unknown, cb?: Callback) => () => void;
export const getDefaultHighWaterMark = NodeStream.getDefaultHighWaterMark as (objectMode: boolean) => number;
export const setDefaultHighWaterMark = NodeStream.setDefaultHighWaterMark as (objectMode: boolean, value: number) => void;

// The package still has the 16 KiB of older Node versions; Node 22 raised it.
setDefaultHighWaterMark(false, 64 * 1024);

/**
 * Push from outside the guest: stdin, a child's output, a socket. Node's
 * stream calls 'data' listeners from inside push(), so a listener that calls
 * process.exit() or throws would unwind into our caller; here it runs on its
 * own. Pushes keep their order.
 */
export function feed(stream: Readable, chunk: unknown): void {
  nextTick(() => { stream.push(chunk); });
}

// ───────────────────────── web streams ─────────────────────────

/** The destroy error for a web stream that was cancelled or aborted with `reason`. */
const asError = (reason: unknown): Error =>
  reason instanceof Error ? reason : Object.assign(new Error('The operation was aborted', { cause: reason }), { name: 'AbortError', code: 'ABORT_ERR' });

const forNode = (value: unknown) => (value instanceof Uint8Array ? wrapAsBuffer(value.slice()) : value);

/** The read half of a Node stream over a web reader. */
function readSide(stream: ReadableStream) {
  const reader = stream.getReader();
  return {
    read(this: Readable): void {
      reader.read().then(
        ({ done, value }) => { this.push(done ? null : forNode(value)); },
        (err) => { this.destroy(asError(err)); },
      );
    },
    cancel: (err: Error | null) => reader.cancel(err ?? undefined),
  };
}

/** The write half of a Node stream over a web writer. */
function writeSide(stream: WritableStream) {
  const writer = stream.getWriter();
  writer.closed.catch(() => { /* reported by the write or close that failed */ });
  return {
    write(chunk: unknown, _encoding: string, cb: Callback): void { writer.ready.then(() => writer.write(chunk)).then(() => cb(), (e) => cb(asError(e))); },
    final(cb: Callback): void { writer.close().then(() => cb(), (e) => cb(asError(e))); },
    abort: (err: Error | null) => writer.abort(err ?? undefined),
  };
}

const settle = (work: Promise<unknown>[], err: Error | null, cb: Callback) => { void Promise.allSettled(work).then(() => cb(err)); };

Readable.fromWeb = (stream, options) => {
  const side = readSide(stream);
  return new Readable({ ...options, read: side.read, destroy(err, cb) { settle([side.cancel(err)], err, cb); } });
};

Writable.fromWeb = (stream, options) => {
  const side = writeSide(stream);
  return new Writable({
    decodeStrings: false, ...options, write: side.write, final: side.final,
    destroy(err, cb) { settle(this.writableFinished ? [] : [side.abort(err)], err, cb); },
  });
};

Duplex.fromWeb = ({ readable, writable }, options) => {
  const input = readSide(readable);
  const output = writeSide(writable);
  return new Duplex({
    decodeStrings: false, ...options, read: input.read, write: output.write, final: output.final,
    destroy(err, cb) { settle([input.cancel(err), ...(this.writableFinished ? [] : [output.abort(err)])], err, cb); },
  });
};

Readable.toWeb = (stream) => {
  let ended = false;
  return new ReadableStream({
    start(controller) {
      stream.pause();
      stream.on('data', (chunk) => {
        // A plain Uint8Array: web consumers do not expect a Buffer.
        controller.enqueue(chunk instanceof Uint8Array ? new Uint8Array(chunk) : chunk);
        if ((controller.desiredSize ?? 1) <= 0) stream.pause();
      });
      stream.pause();
      finished(stream, { writable: false }, (err?: Error | null) => {
        if (ended) return;
        ended = true;
        if (err) controller.error(err);
        else controller.close();
      });
    },
    pull() { stream.resume(); },
    cancel(reason) { ended = true; stream.destroy(asError(reason)); },
  });
};

Writable.toWeb = (stream) => {
  let done = false;
  return new WritableStream({
    start(controller) {
      finished(stream, { readable: false }, (err?: Error | null) => {
        if (!done && err) controller.error(err);
        done = true;
      });
    },
    write: (chunk) => new Promise<void>((resolve, reject) => { stream.write(chunk, (err) => (err ? reject(err) : resolve())); }),
    close: () => new Promise<void>((resolve) => { done = true; stream.end(() => resolve()); }),
    abort(reason) { done = true; stream.destroy(asError(reason)); },
  });
};

Duplex.toWeb = (stream) => ({ readable: Readable.toWeb(stream), writable: Writable.toWeb(stream as unknown as Writable) });

/** The module object: the Stream constructor with everything attached, as in Node. */
export function createStreamModule() {
  const mod = NodeStream as Record<string, unknown>;
  completeStream(mod);
  // Re-exported by Node; @redis/client extends it.
  mod.EventEmitter = EventEmitter;
  mod.default = mod;
  return mod as unknown as typeof Stream & {
    Stream: typeof Stream;
    Readable: typeof Readable;
    Writable: typeof Writable;
    Duplex: typeof Duplex;
    Transform: typeof Transform;
    PassThrough: typeof PassThrough;
    pipeline: typeof pipeline;
    finished: typeof finished;
    getDefaultHighWaterMark: typeof getDefaultHighWaterMark;
    promises: { pipeline: (...args: unknown[]) => Promise<void>; finished: (...args: unknown[]) => Promise<void> };
    default: unknown;
  };
}
