import { describe, it, expect } from 'vitest';
import util, {
  promisify,
  callbackify,
  promisifyCustom,
  format,
  inspect,
  isDeepStrictEqual,
  types,
} from '../worker/builtins/util.js';

describe('util.promisify', () => {
  it('wraps a node-style callback function', async () => {
    function asyncAdd(a: number, b: number, cb: (err: Error | null, r: number) => void) {
      setTimeout(() => cb(null, a + b), 0);
    }
    const p = promisify<number>(asyncAdd as Parameters<typeof promisify>[0]);
    expect(await p(2, 3)).toBe(5);
  });

  it('rejects when the callback receives an error', async () => {
    function failing(cb: (err: Error | null) => void) {
      setTimeout(() => cb(new Error('boom')), 0);
    }
    const p = promisify<void>(failing as Parameters<typeof promisify>[0]);
    await expect(p()).rejects.toThrow('boom');
  });

  it('honors the util.promisify.custom symbol', async () => {
    function fn() {}
    (fn as unknown as Record<symbol, unknown>)[promisifyCustom] = () => Promise.resolve('custom');
    const p = promisify(fn as Parameters<typeof promisify>[0]);
    expect(await p()).toBe('custom');
  });

  it('promisify.custom is accessible as a property', () => {
    expect((promisify as unknown as { custom: symbol }).custom).toBe(promisifyCustom);
  });

  it('preserves this-binding when called on an object', async () => {
    const obj = {
      value: 42,
      fn(cb: (err: Error | null, v: number) => void) {
        cb(null, this.value);
      },
    };
    const bound = promisify<number>(obj.fn.bind(obj) as Parameters<typeof promisify>[0]);
    expect(await bound()).toBe(42);
  });

  it('returns a deferred-rejection wrapper when given a non-function', async () => {
    // Lenient by design — see promisify() comment in worker/builtins/util.ts.
    // Real Node throws sync; we defer so module top-level require() chains
    // like `promisify(fs.chown)` against missing host builtins don't gate
    // the entire package (stubborn-fs, @libp2p/crypto, tmp-promise, ...).
    const wrapped = promisify('not-a-function' as unknown as Parameters<typeof promisify>[0]);
    expect(typeof wrapped).toBe('function');
    const err = await wrapped().catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
  });

  it('returns a deferred-rejection wrapper when given undefined', async () => {
    const wrapped = promisify(undefined as unknown as Parameters<typeof promisify>[0]);
    const err = await wrapped().catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
    expect((err as Error).message).toContain('received undefined');
  });
});

describe('util.callbackify', () => {
  it('converts a promise-returning function to callback form', async () => {
    async function doubled(n: number): Promise<number> {
      return n * 2;
    }
    const cb = callbackify(doubled as (...args: unknown[]) => Promise<number>);
    const result = await new Promise<number>((resolve, reject) => {
      cb(7, (err: Error | null, value: number) => (err ? reject(err) : resolve(value)));
    });
    expect(result).toBe(14);
  });

  it('passes rejection as first callback arg', async () => {
    async function failing(): Promise<never> {
      throw new Error('nope');
    }
    const cb = callbackify(failing);
    const err = await new Promise<Error>((resolve) => {
      cb((e: Error) => resolve(e));
    });
    expect(err.message).toBe('nope');
  });

  it('wraps null rejection with ERR_FALSY_VALUE_REJECTION', async () => {
    async function falsyReject(): Promise<never> {
      throw null;
    }
    const cb = callbackify(falsyReject as (...args: unknown[]) => Promise<never>);
    const err = await new Promise<Error & { code: string }>((resolve) => {
      cb((e: Error) => resolve(e as Error & { code: string }));
    });
    expect(err.code).toBe('ERR_FALSY_VALUE_REJECTION');
  });

  it('throws when last arg is not a function', () => {
    const cb = callbackify(async () => 1);
    expect(() => cb()).toThrow('last argument must be a callback');
  });
});

describe('util.format', () => {
  it('replaces %s, %d, %j placeholders', () => {
    expect(format('%s is %d years old', 'Alice', 30)).toBe('Alice is 30 years old');
    expect(format('%j', { a: 1 })).toBe('{"a":1}');
  });

  it('escapes %% — when there are arguments to format', () => {
    expect(format('100%% of %s', 'it')).toBe('100% of it');
    // With a lone string Node returns it untouched, `%%` included (checked
    // against real Node in builtin-behaviour-differential.test.ts). This row
    // used to assert '100% complete' for that case — the old implementation's
    // answer, not Node's.
    expect(format('100%% complete')).toBe('100%% complete');
  });

  it('appends surplus arguments, space-separated', () => {
    expect(format('listening on', 3000)).toBe('listening on 3000');
    expect(format('%s:', 'a', 'b', 'c')).toBe('a: b c');
  });
});

describe('util.inspect', () => {
  it('renders primitives', () => {
    expect(inspect(null)).toBe('null');
    expect(inspect(undefined)).toBe('undefined');
    expect(inspect('hello')).toBe("'hello'");
  });

  it('renders functions', () => {
    function named() {}
    expect(inspect(named)).toContain('[Function: named]');
  });
});

describe('util.isDeepStrictEqual', () => {
  it('compares plain objects structurally', () => {
    expect(isDeepStrictEqual({ a: 1, b: 2 }, { a: 1, b: 2 })).toBe(true);
    expect(isDeepStrictEqual({ a: 1 }, { a: 2 })).toBe(false);
  });
});

describe('util.types', () => {
  it('detects Date, RegExp, Promise, ArrayBuffer', () => {
    expect(types.isDate(new Date())).toBe(true);
    expect(types.isRegExp(/foo/)).toBe(true);
    expect(types.isPromise(Promise.resolve())).toBe(true);
    expect(types.isArrayBuffer(new ArrayBuffer(8))).toBe(true);
    expect(types.isTypedArray(new Uint8Array(1))).toBe(true);
    expect(types.isTypedArray(new DataView(new ArrayBuffer(1)))).toBe(false);
  });
});

describe('util default export', () => {
  it('exposes all functions', () => {
    expect(util.promisify).toBe(promisify);
    expect(util.callbackify).toBe(callbackify);
    expect(util.format).toBe(format);
    expect(util.inspect).toBe(inspect);
  });
});
