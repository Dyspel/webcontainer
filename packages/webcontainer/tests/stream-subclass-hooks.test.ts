/**
 * Regression battery for subclass-hook dispatch in our stream polyfill.
 *
 * The same hidden assumption that stranded `Readable._read` (fixed in
 * 04db5da) lives in every other Node stream class too. Real Node
 * dispatches subclass class-methods (`_write`, `_final`, `_transform`,
 * `_flush`, `_destroy`) automatically; our polyfill only honored the
 * constructor-option form. Anything written in the canonical
 *     class X extends Writable { _write() {…} }
 * shape was silently broken — `.write(chunk)` would either no-op or
 * emit a generic 'data' event instead of routing through `_write`.
 *
 * These tests pin the contract. If any of them break the polyfill is
 * back to the pre-fix behaviour.
 */
import { describe, it, expect } from 'vitest';
import { Readable, Writable, Transform } from '../worker/builtins/stream.js';

describe('Writable subclass _write', () => {
  it('calls the subclass _write method when chunks arrive', async () => {
    const received: string[] = [];
    class Sink extends Writable {
      _write(chunk: unknown, _enc: string, cb: (err?: Error) => void): void {
        received.push(String(chunk));
        cb();
      }
    }
    const sink = new Sink();
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('finish never fired')), 2000);
      sink.on('finish', () => { clearTimeout(t); resolve(); });
      sink.on('error', (e: unknown) => { clearTimeout(t); reject(e as Error); });
      sink.write('a');
      sink.write('b');
      sink.end('c');
    });
    expect(received).toEqual(['a', 'b', 'c']);
  });
});

describe('Writable subclass _final', () => {
  it('calls the subclass _final method before finish', async () => {
    const log: string[] = [];
    class Sink extends Writable {
      _write(chunk: unknown, _enc: string, cb: (err?: Error) => void): void {
        log.push(`w:${String(chunk)}`);
        cb();
      }
      _final(cb: (err?: Error) => void): void {
        log.push('final');
        cb();
      }
    }
    const sink = new Sink();
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('finish never fired')), 2000);
      sink.on('finish', () => { clearTimeout(t); resolve(); });
      sink.on('error', (e: unknown) => { clearTimeout(t); reject(e as Error); });
      sink.end('x');
    });
    expect(log).toEqual(['w:x', 'final']);
  });
});

describe('Transform subclass _transform', () => {
  it('calls the subclass _transform method (not the no-op passthrough fallback)', async () => {
    class Upper extends Transform {
      _transform(chunk: unknown, _enc: string, cb: (err: null, data: string) => void): void {
        cb(null, String(chunk).toUpperCase());
      }
    }
    const t = new Upper();
    const got: string[] = [];
    t.on('data', (c: unknown) => got.push(String(c)));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('end never fired')), 2000);
      t.on('end', () => { clearTimeout(timer); resolve(); });
      t.on('error', (e: unknown) => { clearTimeout(timer); reject(e as Error); });
      t.write('hi');
      t.write('there');
      t.end();
    });
    expect(got).toEqual(['HI', 'THERE']);
  });
});

describe('Transform _flush', () => {
  it('emits a trailing chunk via _flush before end', async () => {
    class WithTrailer extends Transform {
      _transform(chunk: unknown, _enc: string, cb: (err: null, data: string) => void): void {
        cb(null, String(chunk));
      }
      _flush(cb: (err: null, data: string) => void): void {
        cb(null, '<END>');
      }
    }
    const t = new WithTrailer();
    const got: string[] = [];
    t.on('data', (c: unknown) => got.push(String(c)));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('end never fired')), 2000);
      t.on('end', () => { clearTimeout(timer); resolve(); });
      t.on('error', (e: unknown) => { clearTimeout(timer); reject(e as Error); });
      t.write('a');
      t.end();
    });
    expect(got).toEqual(['a', '<END>']);
  });
});

describe('Readable subclass _destroy', () => {
  it('calls _destroy with the error before close', async () => {
    let destroyArgs: { err: Error | null } | null = null;
    class R extends Readable {
      _read(): void { /* idle */ }
      _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
        destroyArgs = { err };
        cb();
      }
    }
    const r = new R();
    // Attach an 'error' listener so the post-_destroy emit('error')
    // doesn't fall through to the unhandled-error throw.
    r.on('error', () => {});
    const closed = new Promise<void>((resolve) => r.on('close', resolve));
    const boom = new Error('boom');
    r.destroy(boom);
    await closed;
    expect(destroyArgs).not.toBeNull();
    expect(destroyArgs!.err).toBe(boom);
  });
});

describe('Writable subclass _destroy', () => {
  it('calls _destroy with the error before close', async () => {
    let destroyArgs: { err: Error | null } | null = null;
    class W extends Writable {
      _write(_c: unknown, _e: string, cb: (err?: Error) => void): void { cb(); }
      _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
        destroyArgs = { err };
        cb();
      }
    }
    const w = new W();
    w.on('error', () => {});
    const closed = new Promise<void>((resolve) => w.on('close', resolve));
    const boom = new Error('boom');
    w.destroy(boom);
    await closed;
    expect(destroyArgs).not.toBeNull();
    expect(destroyArgs!.err).toBe(boom);
  });
});
