/**
 * Polyfill for Node's `node:assert` module.
 *
 * Extracted from builtins/index.ts so the assertion surface is its own
 * cohesive file. Real Node's assert is a callable object — `assert(x)`
 * works as a shortcut for `assert.ok(x)` — so we attach methods to a
 * function value, not an object. The pattern matches Node's
 * "module.exports = function assert() { … }; module.exports.ok = …".
 *
 * Promise-aware variants (rejects / doesNotReject) and the
 * `assert.strict` alias are included for parity with Node 16+.
 */

import { isDeepStrictEqual } from './util.js';

export type AssertModule = ((val: unknown, msg?: string) => void) & {
  ok: (val: unknown, msg?: string) => void;
  equal: (a: unknown, b: unknown, msg?: string) => void;
  strictEqual: (a: unknown, b: unknown, msg?: string) => void;
  notEqual: (a: unknown, b: unknown, msg?: string) => void;
  notStrictEqual: (a: unknown, b: unknown, msg?: string) => void;
  deepEqual: (a: unknown, b: unknown, msg?: string) => void;
  deepStrictEqual: (a: unknown, b: unknown, msg?: string) => void;
  notDeepEqual: (a: unknown, b: unknown, msg?: string) => void;
  notDeepStrictEqual: (a: unknown, b: unknown, msg?: string) => void;
  throws: (fn: Function, matcher?: unknown, msg?: string) => void;
  doesNotThrow: (fn: Function) => void;
  fail: (msg?: string) => never;
  match: (input: string, pattern: RegExp, msg?: string) => void;
  doesNotMatch: (input: string, pattern: RegExp, msg?: string) => void;
  rejects: (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
    matcher?: unknown,
    msg?: string,
  ) => Promise<void>;
  doesNotReject: (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
  ) => Promise<void>;
  strict: AssertModule;
};

export function createAssertModule(): AssertModule {
  function assert(val: unknown, msg?: string) {
    if (!val) throw new Error(msg || 'Assertion failed');
  }
  assert.ok = assert;
  assert.equal = (a: unknown, b: unknown, msg?: string) => {
    // eslint-disable-next-line eqeqeq
    if (a != b) throw new Error(msg || `${a} != ${b}`);
  };
  assert.strictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (a !== b) throw new Error(msg || `${a} !== ${b}`);
  };
  assert.notEqual = (a: unknown, b: unknown, msg?: string) => {
    // eslint-disable-next-line eqeqeq
    if (a == b) throw new Error(msg || `${a} == ${b}`);
  };
  assert.notStrictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (a === b) throw new Error(msg || `${a} === ${b}`);
  };

  // Real recursive deep equality — see util.isDeepStrictEqual. The old
  // JSON.stringify shortcut was wrong on key order, NaN, Sets, Maps,
  // typed arrays, and threw on circular refs.
  assert.deepEqual = (a: unknown, b: unknown, msg?: string) => {
    if (!isDeepStrictEqual(a, b)) throw new Error(msg || 'deepEqual failed');
  };
  assert.deepStrictEqual = assert.deepEqual;
  assert.notDeepEqual = (a: unknown, b: unknown, msg?: string) => {
    if (isDeepStrictEqual(a, b)) throw new Error(msg || 'notDeepEqual failed');
  };
  assert.notDeepStrictEqual = assert.notDeepEqual;

  // throws(fn, matcher?) — matcher may be a RegExp checked against
  // err.message, a string (treated as the assertion message), or
  // an Error constructor.
  assert.throws = (fn: Function, matcher?: unknown, msg?: string) => {
    let err: unknown = null;
    try { fn(); } catch (e) { err = e; }
    if (err === null) throw new Error(typeof matcher === 'string' ? matcher : 'Expected function to throw');
    if (matcher instanceof RegExp) {
      const message = (err as Error)?.message ?? String(err);
      if (!matcher.test(message)) {
        throw new Error(msg || `Thrown error '${message}' does not match ${matcher}`);
      }
    } else if (typeof matcher === 'function') {
      if (!(err instanceof (matcher as new (...a: unknown[]) => Error))) {
        throw new Error(msg || `Thrown error is not an instance of ${(matcher as Function).name}`);
      }
    }
  };
  assert.doesNotThrow = (fn: Function) => { fn(); };
  assert.fail = (msg?: string) => { throw new Error(msg || 'Assert.fail'); };

  // Node 13+ — regex match assertions.
  assert.match = (input: string, pattern: RegExp, msg?: string) => {
    if (!pattern.test(input)) throw new Error(msg || `'${input}' does not match ${pattern}`);
  };
  assert.doesNotMatch = (input: string, pattern: RegExp, msg?: string) => {
    if (pattern.test(input)) throw new Error(msg || `'${input}' matches ${pattern}`);
  };

  // Promise-aware variants — vitest, jest's node-side helpers,
  // config-validation libs all consume these.
  assert.rejects = async (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
    matcher?: unknown,
    msg?: string,
  ): Promise<void> => {
    const p = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
    let err: unknown = null;
    try { await p; } catch (e) { err = e; }
    if (err === null) throw new Error(typeof matcher === 'string' ? matcher : msg || 'Expected promise to reject');
    if (matcher instanceof RegExp) {
      const message = (err as Error)?.message ?? String(err);
      if (!matcher.test(message)) {
        throw new Error(msg || `Rejection '${message}' does not match ${matcher}`);
      }
    }
  };
  assert.doesNotReject = async (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
  ): Promise<void> => {
    const p = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
    await p; // any rejection will bubble naturally
  };

  // Surface the namespace under both `assert.strict` and as the
  // module's default export so `import assert from 'node:assert/strict'`
  // works (Node 16+).
  (assert as unknown as { strict: typeof assert }).strict = assert;
  return assert as unknown as AssertModule;
}
