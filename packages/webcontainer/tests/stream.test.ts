import { describe, it, expect } from 'vitest';
import {
  Readable,
  Writable,
  Transform,
  PassThrough,
  pipeline,
  finished,
  createStreamModule,
} from '../worker/builtins/stream.js';

describe('stream.Readable', () => {
  it('pushes data and emits on subscribe', async () => {
    const r = new Readable();
    const chunks: string[] = [];
    r.on('data', (c: unknown) => chunks.push(String(c)));
    r.push('hello ');
    r.push('world');
    r.push(null);

    await new Promise((res) => setTimeout(res, 10));
    expect(chunks.join('')).toBe('hello world');
  });

  it('emits end after null push', async () => {
    const r = new Readable();
    const ended = new Promise<void>((resolve) => r.on('end', () => resolve()));
    r.on('data', () => {});
    r.push('x');
    r.push(null);
    await ended;
  });

  it('pause/resume controls flow', async () => {
    const r = new Readable();
    const chunks: string[] = [];
    r.on('data', (c: unknown) => chunks.push(String(c)));
    r.pause();
    r.push('a');
    r.push('b');
    // Paused — nothing delivered yet
    await new Promise((res) => setTimeout(res, 10));
    expect(chunks.length).toBe(0);
    r.resume();
    await new Promise((res) => setTimeout(res, 10));
    expect(chunks.join('')).toBe('ab');
  });
});

describe('stream.Writable', () => {
  it('custom write is invoked for each write call', async () => {
    const written: string[] = [];
    const w = new Writable({
      write(chunk, _encoding, cb) {
        written.push(String(chunk));
        cb();
      },
    });
    w.write('one');
    w.write('two');
    w.end('three');
    await new Promise((r) => setTimeout(r, 10));
    expect(written).toEqual(['one', 'two', 'three']);
  });

  it('emits finish after end()', async () => {
    const w = new Writable({
      write(_c, _e, cb) { cb(); },
    });
    const finished = new Promise<void>((resolve) => w.on('finish', () => resolve()));
    w.end();
    await finished;
  });

  it('write after end throws via callback', async () => {
    const w = new Writable({
      write(_c, _e, cb) { cb(); },
    });
    w.end();
    const err = await new Promise<Error | undefined>((resolve) => {
      w.write('nope', undefined, (e) => resolve(e));
    });
    expect(err?.message).toContain('write after end');
  });
});

describe('stream.pipe', () => {
  it('pipes data from Readable to Writable', async () => {
    const r = new Readable();
    const written: string[] = [];
    const w = new Writable({
      write(chunk, _encoding, cb) {
        written.push(String(chunk));
        cb();
      },
    });

    r.pipe(w);
    r.push('alpha');
    r.push('beta');
    r.push(null);

    await new Promise((res) => setTimeout(res, 20));
    expect(written).toEqual(['alpha', 'beta']);
  });

  it('chained pipes via return value', async () => {
    const r = new Readable();
    const through = new PassThrough();
    const written: string[] = [];
    const w = new Writable({
      write(chunk, _encoding, cb) {
        written.push(String(chunk));
        cb();
      },
    });

    r.pipe(through).pipe(w);
    r.push('hello');
    r.push(null);

    await new Promise((res) => setTimeout(res, 30));
    expect(written.join('')).toBe('hello');
  });
});

describe('stream.Transform', () => {
  it('transforms each chunk via the transform function', async () => {
    const upper = new Transform({
      transform(chunk, _encoding, cb) {
        cb(null, String(chunk).toUpperCase());
      },
    });

    const results: string[] = [];
    upper.on('data', (c: unknown) => results.push(String(c)));
    upper.write('hello');
    upper.write('world');
    upper.end();

    await new Promise((r) => setTimeout(r, 20));
    expect(results.join('')).toBe('HELLOWORLD');
  });

  it('PassThrough forwards chunks unchanged', async () => {
    const pt = new PassThrough();
    const results: string[] = [];
    pt.on('data', (c: unknown) => results.push(String(c)));
    pt.write('raw');
    pt.end();
    await new Promise((r) => setTimeout(r, 10));
    expect(results.join('')).toBe('raw');
  });
});

describe('stream.pipeline / finished', () => {
  it('pipeline invokes callback when chain finishes', async () => {
    const r = new Readable();
    const results: string[] = [];
    const w = new Writable({
      write(chunk, _encoding, cb) {
        results.push(String(chunk));
        cb();
      },
    });

    const done = new Promise<void>((resolve, reject) => {
      pipeline(r, w, (err) => (err ? reject(err) : resolve()));
    });

    r.push('ping');
    r.push(null);
    await done;
    expect(results).toEqual(['ping']);
  });

  it('finished invokes callback on end', async () => {
    const r = new Readable();
    const done = new Promise<void>((resolve) => {
      finished(r, () => resolve());
    });
    r.on('data', () => {});
    r.push('x');
    r.push(null);
    await done;
  });
});

describe('stream/promises', () => {
  it('module exports have pipeline and finished', () => {
    const mod = createStreamModule();
    expect(typeof mod.pipeline).toBe('function');
    expect(typeof mod.finished).toBe('function');
    expect(mod.Readable).toBe(Readable);
    expect(mod.Writable).toBe(Writable);
    expect(mod.PassThrough).toBe(PassThrough);
  });
});
