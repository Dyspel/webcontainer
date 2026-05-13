/**
 * util.inspect and util.isDeepStrictEqual were both JSON-stringify based.
 * That's broken in ways that bite real code:
 *
 *   - inspect(new Error('boom'))           → '{}'      (Error props are
 *                                                       non-enumerable)
 *   - isDeepStrictEqual({a:1,b:2}, {b:2,a:1})  → false (key order)
 *   - isDeepStrictEqual(new Set([1]), new Set([1]))   → false (sets
 *                                                              JSON to {})
 *   - isDeepStrictEqual(NaN, NaN)          → false    (JSON → null but
 *                                                       Object.is === true)
 *
 * Both end up gaslighting libraries that depend on them: error logs
 * print as `{}`, vitest assertions report mismatches that pass under
 * real Node, framework HMR diffs decide everything always changed.
 */
import { describe, it, expect } from 'vitest';
import { inspect, isDeepStrictEqual } from '../worker/builtins/util.js';

describe('util.inspect', () => {
  it('includes the message when inspecting an Error', () => {
    const out = inspect(new Error('boom'));
    expect(out).toMatch(/Error/);
    expect(out).toContain('boom');
  });

  it('handles circular references without throwing', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o: any = { a: 1 };
    o.self = o;
    expect(() => inspect(o)).not.toThrow();
    const out = inspect(o);
    expect(out).toMatch(/Circular/);
  });
});

describe('util.isDeepStrictEqual', () => {
  it('treats two objects with same content but different key order as equal', () => {
    expect(isDeepStrictEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
  });

  it('treats two Sets with the same elements as equal', () => {
    expect(isDeepStrictEqual(new Set([1, 2, 3]), new Set([3, 2, 1]))).toBe(true);
  });

  it('treats two Maps with the same entries as equal', () => {
    expect(isDeepStrictEqual(new Map([['a', 1]]), new Map([['a', 1]]))).toBe(true);
  });

  it('treats NaN as equal to NaN', () => {
    expect(isDeepStrictEqual(NaN, NaN)).toBe(true);
  });

  it('treats two Dates with the same epoch as equal', () => {
    expect(isDeepStrictEqual(new Date(123), new Date(123))).toBe(true);
    expect(isDeepStrictEqual(new Date(123), new Date(124))).toBe(false);
  });

  it('rejects type mismatches', () => {
    expect(isDeepStrictEqual({ a: 1 }, [1])).toBe(false);
    expect(isDeepStrictEqual('1', 1)).toBe(false);
    expect(isDeepStrictEqual(null, undefined)).toBe(false);
  });

  it('walks nested structures', () => {
    expect(isDeepStrictEqual({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 2 }] } })).toBe(true);
    expect(isDeepStrictEqual({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 3 }] } })).toBe(false);
  });
});
