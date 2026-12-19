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
  it("emits 'newListener' when a data handler is attached (spec)", () => {
    const r = new Readable({ read() {} });
    const observed: string[] = [];
    r.on('newListener', (ev) => observed.push(ev as string));
    const handler = () => {};
    r.on('data', handler);
    // First 'newListener' fires for the 'data' subscription; 'data' is
    // excluded from its own meta-event by definition.
    expect(observed).toContain('data');
  });

  it("emits 'removeListener' when a data handler is removed (spec)", () => {
    const r = new Readable({ read() {} });
    const observed: Array<[string, unknown]> = [];
    const handler = () => {};
    r.on('data', handler);
    r.on('removeListener', (ev, fn) => observed.push([ev as string, fn]));
    r.removeListener('data', handler);
    expect(observed).toEqual([['data', handler]]);
  });

  it('pushes data and emits on subscribe', async () => {
    const r = new Readable({ read() {} });
    const chunks: string[] = [];
    r.on('data', (c: unknown) => chunks.push(String(c)));
    r.push('hello ');
    r.push('world');
    r.push(null);

    await new Promise((res) => setTimeout(res, 10));
    expect(chunks.join('')).toBe('hello world');
  });

  it('emits end after null push', async () => {
    const r = new Readable({ read() {} });
    const ended = new Promise<void>((resolve) => r.on('end', () => resolve()));
    r.on('data', () => {});
    r.push('x');
    r.push(null);
    await ended;
  });

  it('pause/resume controls flow', async () => {
    const r = new Readable({ read() {} });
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
    w.on('error', () => {}); // reported there as well, as in Node
    w.end();
    const err = await new Promise<Error | undefined>((resolve) => {
      w.write('nope', undefined, (e) => resolve(e));
    });
    expect(err?.message).toContain('write after end');
  });
});

describe('stream.pipe', () => {
  it('pipes data from Readable to Writable', async () => {
    const r = new Readable({ read() {} });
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
    const r = new Readable({ read() {} });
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
    const r = new Readable({ read() {} });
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
    const r = new Readable({ read() {} });
    const done = new Promise<void>((resolve) => {
      finished(r, () => resolve());
    });
    r.on('data', () => {});
    r.push('x');
    r.push(null);
    await done;
  });
});

describe('stream.Writable backpressure', () => {
  it('write returns false when buffer exceeds highWaterMark', () => {
    const chunks: string[] = [];
    const w = new Writable({
      highWaterMark: 10,
      write(chunk, _enc, cb) {
        // Simulate slow consumer — defer callback
        setTimeout(() => {
          chunks.push(String(chunk));
          cb();
        }, 5);
      },
    });

    // First write is under the mark
    const ok1 = w.write('12345');
    expect(ok1).toBe(true);

    // Second write pushes over the mark
    const ok2 = w.write('67890X');
    expect(ok2).toBe(false); // signals backpressure
  });

  it('drain event fires when buffer drops below highWaterMark', async () => {
    const w = new Writable({
      highWaterMark: 5,
      write(_chunk, _enc, cb) {
        setTimeout(cb, 5);
      },
    });

    w.write('123456'); // over HWM → returns false

    const drained = new Promise<void>((resolve) => {
      w.on('drain', () => resolve());
    });

    await drained; // should fire once the write callback drains the buffer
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
