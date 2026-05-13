/**
 * Node's `assert` module polyfill leaned on JSON.stringify for
 * deepEqual/deepStrictEqual — same broken shortcut we just fixed in
 * util.isDeepStrictEqual (commit 99a4204). That means:
 *
 *   assert.deepEqual({a:1,b:2}, {b:2,a:1})  → throws (key order)
 *   assert.deepEqual(new Set([1]), new Set([2]))  → passes (both '{}')
 *
 * Also missing entirely:
 *   - assert.match / assert.doesNotMatch (Node 13+)
 *   - assert.rejects / assert.doesNotReject
 *   - assert.throws(fn, /pattern/) — pattern matching against the error
 *
 * Every test runner / config-validation lib that imports `node:assert`
 * silently produces wrong results.
 */
import { describe, it, expect } from 'vitest';
import { createBuiltins } from '../worker/builtins/index.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dummyRpc = {} as any;
const map = createBuiltins(dummyRpc, { addHandle() {}, removeHandle() {} } as unknown as Parameters<typeof createBuiltins>[1]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const assert = (map as any).assert;

describe('assert.deepEqual key-order independence', () => {
  it("treats {a,b} as equal to {b,a}", () => {
    expect(() => assert.deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).not.toThrow();
  });
});

describe('assert.deepStrictEqual correctness', () => {
  it('catches Set differences (JSON shortcut was blind)', () => {
    expect(() => assert.deepStrictEqual(new Set([1, 2]), new Set([3, 4]))).toThrow();
  });
  it('passes when Sets match', () => {
    expect(() => assert.deepStrictEqual(new Set([1, 2]), new Set([1, 2]))).not.toThrow();
  });
});

describe('assert.match / doesNotMatch', () => {
  it('match throws on mismatch, passes on match', () => {
    expect(typeof assert.match).toBe('function');
    expect(() => assert.match('hello', /world/)).toThrow();
    expect(() => assert.match('hello world', /world/)).not.toThrow();
  });
  it('doesNotMatch throws on match, passes on mismatch', () => {
    expect(typeof assert.doesNotMatch).toBe('function');
    expect(() => assert.doesNotMatch('hello world', /world/)).toThrow();
    expect(() => assert.doesNotMatch('hello', /world/)).not.toThrow();
  });
});

describe('assert.throws with regex matcher', () => {
  it('asserts the thrown error matches a regex', () => {
    expect(() => assert.throws(() => { throw new Error('connection refused'); }, /refused/))
      .not.toThrow();
    expect(() => assert.throws(() => { throw new Error('no match here'); }, /refused/))
      .toThrow();
  });
});

describe('assert.rejects / doesNotReject', () => {
  it('rejects asserts the promise rejects', async () => {
    expect(typeof assert.rejects).toBe('function');
    await expect(assert.rejects(Promise.reject(new Error('boom')))).resolves.toBeUndefined();
    await expect(assert.rejects(Promise.resolve(1))).rejects.toThrow();
  });
});
