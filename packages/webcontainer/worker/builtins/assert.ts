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
  doesNotThrow: (fn: Function, msg?: unknown) => void;
  ifError: (value: unknown) => void;
  AssertionError: typeof AssertionError;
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

/** assert.AssertionError — what every failed assertion throws. */
export class AssertionError extends Error {
  code = 'ERR_ASSERTION' as const;
  actual: unknown;
  expected: unknown;
  operator: string | undefined;
  generatedMessage: boolean;
  constructor(options: { message?: string | Error; actual?: unknown; expected?: unknown; operator?: string; stackStartFn?: Function }) {
    if (options === null || typeof options !== 'object') {
      throw Object.assign(new TypeError('The "options" argument must be of type object.'), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    const { message, actual, expected, operator, stackStartFn } = options;
    super(message !== undefined ? String(message instanceof Error ? message.message : message) : `${describe(actual)} ${operator ?? ''} ${describe(expected)}`.trim());
    this.name = 'AssertionError';
    this.generatedMessage = message === undefined;
    this.actual = actual;
    this.expected = expected;
    this.operator = operator;
    const capture = (Error as unknown as { captureStackTrace?: (t: object, f?: Function) => void }).captureStackTrace;
    if (typeof capture === 'function') capture(this, stackStartFn ?? AssertionError);
  }
}

function describe(v: unknown): string {
  if (typeof v === 'string') return `'${v}'`;
  if (typeof v === 'bigint') return `${v}n`;
  if (v === null || typeof v !== 'object') return String(v);
  try { return JSON.stringify(v) ?? Object.prototype.toString.call(v); } catch { return Object.prototype.toString.call(v); }
}

/**
 * Throw for a failed assertion. A caller-supplied Error is thrown as is
 * (Node's rule); anything else becomes the AssertionError's message.
 */
function fail(message: unknown, fallback: string, operator: string, actual?: unknown, expected?: unknown, stackStartFn?: Function): never {
  if (message instanceof Error) throw message;
  const err = new AssertionError({ message: message === undefined ? fallback : String(message), actual, expected, operator, stackStartFn });
  err.generatedMessage = message === undefined;
  throw err;
}

function build(strict: boolean): AssertModule {
  function assert(val: unknown, msg?: string) {
    if (!val) fail(msg, 'The expression evaluated to a falsy value', '==', val, true, assert);
  }
  assert.ok = function ok(val: unknown, msg?: string) {
    if (!val) fail(msg, 'The expression evaluated to a falsy value', '==', val, true, ok);
  };
  assert.strictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (!Object.is(a, b)) fail(msg, `Expected values to be strictly equal:\n\n${describe(a)} !== ${describe(b)}\n`, 'strictEqual', a, b, assert.strictEqual);
  };
  assert.notStrictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (Object.is(a, b)) fail(msg, `Expected "actual" to be strictly unequal to: ${describe(b)}`, 'notStrictEqual', a, b, assert.notStrictEqual);
  };
  // In strict mode (assert.strict, node:assert/strict) the loose comparisons
  // ARE the strict ones.
  assert.equal = strict ? assert.strictEqual : (a: unknown, b: unknown, msg?: string) => {
    // eslint-disable-next-line eqeqeq
    if (a != b && !(a !== a && b !== b)) fail(msg, `${describe(a)} == ${describe(b)}`, '==', a, b, assert.equal);
  };
  assert.notEqual = strict ? assert.notStrictEqual : (a: unknown, b: unknown, msg?: string) => {
    // eslint-disable-next-line eqeqeq
    if (a == b || (a !== a && b !== b)) fail(msg, `${describe(a)} != ${describe(b)}`, '!=', a, b, assert.notEqual);
  };

  // Real recursive deep equality — see util.isDeepStrictEqual. The old
  // JSON.stringify shortcut was wrong on key order, NaN, Sets, Maps,
  // typed arrays, and threw on circular refs. (Known gap: the non-strict
  // deepEqual compares strictly too — it does not coerce primitives.)
  assert.deepStrictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (!isDeepStrictEqual(a, b)) fail(msg, 'Expected values to be strictly deep-equal', 'deepStrictEqual', a, b, assert.deepStrictEqual);
  };
  assert.notDeepStrictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (isDeepStrictEqual(a, b)) fail(msg, 'Expected "actual" not to be strictly deep-equal to "expected"', 'notDeepStrictEqual', a, b, assert.notDeepStrictEqual);
  };
  assert.deepEqual = strict ? assert.deepStrictEqual : (a: unknown, b: unknown, msg?: string) => {
    if (!isDeepStrictEqual(a, b)) fail(msg, 'Expected values to be loosely deep-equal', 'deepEqual', a, b, assert.deepEqual);
  };
  assert.notDeepEqual = strict ? assert.notDeepStrictEqual : (a: unknown, b: unknown, msg?: string) => {
    if (isDeepStrictEqual(a, b)) fail(msg, 'Expected "actual" not to be loosely deep-equal to "expected"', 'notDeepEqual', a, b, assert.notDeepEqual);
  };

  // throws(fn, matcher?) — matcher may be a RegExp checked against
  // err.message, a string (treated as the assertion message), or
  // an Error constructor.
  assert.throws = (fn: Function, matcher?: unknown, msg?: string) => {
    let err: unknown = null;
    let threw = false;
    try { fn(); } catch (e) { err = e; threw = true; }
    if (!threw) fail(typeof matcher === 'string' ? matcher : msg, 'Missing expected exception.', 'throws', undefined, matcher, assert.throws);
    if (matcher instanceof RegExp) {
      const message = (err as Error)?.message ?? String(err);
      if (!matcher.test(String(err)) && !matcher.test(message)) {
        fail(msg, `The input did not match the regular expression ${matcher}. Input:\n\n${describe(String(err))}\n`, 'throws', err, matcher, assert.throws);
      }
    } else if (typeof matcher === 'function') {
      const isClass = matcher.prototype !== undefined && err instanceof (matcher as new (...a: unknown[]) => Error);
      if (!isClass) {
        // Not a constructor match: Node then treats it as a validation
        // function — unless it is an Error class, in which case the
        // original error propagates.
        if (Error.isPrototypeOf(matcher) || matcher === Error) throw err;
        if ((matcher as (e: unknown) => unknown)(err) !== true) fail(msg, 'The validation function is expected to return "true".', 'throws', err, matcher, assert.throws);
      }
    } else if (matcher !== null && typeof matcher === 'object') {
      for (const key of Object.keys(matcher)) {
        const want = (matcher as Record<string, unknown>)[key];
        const got = (err as Record<string, unknown> | null)?.[key];
        const same = want instanceof RegExp && typeof got === 'string' ? want.test(got) : isDeepStrictEqual(got, want);
        if (!same) fail(msg, `Expected values to be strictly deep-equal (property "${key}")`, 'throws', err, matcher, assert.throws);
      }
    }
  };
  assert.doesNotThrow = (fn: Function, msg?: unknown) => {
    try { fn(); }
    catch (e) { fail(typeof msg === 'string' ? msg : undefined, `Got unwanted exception.\nActual message: "${(e as Error)?.message}"`, 'doesNotThrow', e, undefined, assert.doesNotThrow); }
  };
  assert.fail = (msg?: string): never => fail(msg, 'Failed', 'fail', undefined, undefined, assert.fail);
  assert.ifError = (value: unknown) => {
    if (value === null || value === undefined) return;
    const text = value instanceof Error ? value.message : describe(value);
    const err = new AssertionError({ message: `ifError got unwanted exception: ${text}`, actual: value, expected: null, operator: 'ifError', stackStartFn: assert.ifError });
    err.generatedMessage = true;
    throw err;
  };

  // Node 13+ — regex match assertions.
  assert.match = (input: string, pattern: RegExp, msg?: string) => {
    if (typeof input !== 'string' || !pattern.test(input)) fail(msg, `The input did not match the regular expression ${pattern}. Input:\n\n${describe(input)}\n`, 'match', input, pattern, assert.match);
  };
  assert.doesNotMatch = (input: string, pattern: RegExp, msg?: string) => {
    if (typeof input === 'string' && pattern.test(input)) fail(msg, `The input was expected to not match the regular expression ${pattern}. Input:\n\n${describe(input)}\n`, 'doesNotMatch', input, pattern, assert.doesNotMatch);
  };

  // Promise-aware variants — vitest, jest's node-side helpers,
  // config-validation libs all consume these.
  assert.rejects = async (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
    matcher?: unknown,
    msg?: string,
  ): Promise<void> => {
    let err: unknown = null;
    let rejected = false;
    try { await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn); } catch (e) { err = e; rejected = true; }
    if (!rejected) fail(typeof matcher === 'string' ? matcher : msg, 'Missing expected rejection.', 'rejects', undefined, matcher, assert.rejects);
    if (matcher !== undefined && typeof matcher !== 'string') assert.throws(() => { throw err; }, matcher, msg);
  };
  assert.doesNotReject = async (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
  ): Promise<void> => {
    try { await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn); }
    catch (e) { fail(undefined, `Got unwanted rejection.\nActual message: "${(e as Error)?.message}"`, 'doesNotReject', e, undefined, assert.doesNotReject); }
  };

  (assert as unknown as { AssertionError: typeof AssertionError }).AssertionError = AssertionError;
  return assert as unknown as AssertModule;
}

export function createAssertModule(): AssertModule {
  const loose = build(false);
  const strict = build(true);
  // `assert.strict` is the strict-mode module; it is also what
  // `node:assert/strict` exports, and it is its own `.strict`.
  (loose as unknown as { strict: AssertModule }).strict = strict;
  (strict as unknown as { strict: AssertModule }).strict = strict;
  return loose;
}
