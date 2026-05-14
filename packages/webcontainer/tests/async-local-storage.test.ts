/**
 * AsyncLocalStorage tests — proves stackblitz/webcontainer-core#196
 * (`cls-hooked and AsyncLocalStorage not working`) is fixed for the
 * documented contract. The patched Promise.then captures the active
 * store stack at registration time so async chains see the right
 * value across awaits.
 *
 * Limits we DON'T claim parity for (and the test docs that):
 *   - setTimeout / setInterval continuations are NOT tracked
 *     (Node tracks them via async_hooks; we'd have to patch all
 *     timer APIs which is too invasive).
 */
import { describe, it, expect } from 'vitest';
import { createAsyncHooksModule } from '../worker/builtins/async_hooks.js';

const { AsyncLocalStorage } = createAsyncHooksModule() as {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  AsyncLocalStorage: any;
};

describe('AsyncLocalStorage: synchronous run', () => {
  it('getStore returns the run() value during the synchronous call', () => {
    const als = new AsyncLocalStorage();
    let inner: unknown;
    als.run('hello', () => { inner = als.getStore(); });
    expect(inner).toBe('hello');
  });

  it('getStore returns undefined outside any run()', () => {
    const als = new AsyncLocalStorage();
    expect(als.getStore()).toBeUndefined();
  });

  it('nested runs use a stack — outer restored after inner', () => {
    const als = new AsyncLocalStorage();
    const seen: unknown[] = [];
    als.run('outer', () => {
      seen.push(als.getStore());
      als.run('inner', () => {
        seen.push(als.getStore());
      });
      seen.push(als.getStore());
    });
    expect(seen).toEqual(['outer', 'inner', 'outer']);
  });

  it('run propagates the return value of fn', () => {
    const als = new AsyncLocalStorage();
    expect(als.run('x', () => 42)).toBe(42);
  });
});

describe('AsyncLocalStorage: async (Promise.then patched)', () => {
  it('store survives a single .then chain', async () => {
    const als = new AsyncLocalStorage();
    let observed: unknown;
    await als.run('one', () =>
      Promise.resolve()
        .then(() => { observed = als.getStore(); })
    );
    expect(observed).toBe('one');
  });

  it('store survives multiple chained .thens', async () => {
    const als = new AsyncLocalStorage();
    const seen: unknown[] = [];
    await als.run('A', () =>
      Promise.resolve()
        .then(() => { seen.push(als.getStore()); return 1; })
        .then(() => { seen.push(als.getStore()); return 2; })
        .then(() => { seen.push(als.getStore()); })
    );
    expect(seen).toEqual(['A', 'A', 'A']);
  });

  it('parallel runs do NOT cross-contaminate', async () => {
    const als = new AsyncLocalStorage();
    const a = als.run('A', () => Promise.resolve().then(() => als.getStore()));
    const b = als.run('B', () => Promise.resolve().then(() => als.getStore()));
    const [resA, resB] = await Promise.all([a, b]);
    expect(resA).toBe('A');
    expect(resB).toBe('B');
  });

  it('store survives across an awaited rejection caught by .catch', async () => {
    const als = new AsyncLocalStorage();
    let observed: unknown;
    await als.run('R', () =>
      Promise.reject(new Error('x'))
        .catch(() => { observed = als.getStore(); })
    );
    expect(observed).toBe('R');
  });
});

describe('AsyncResource.bind', () => {
  it('captures the store at bind time, restores it at call time', () => {
    const als = new AsyncLocalStorage();
    let bound: (() => unknown) | undefined;
    als.run('captured', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { AsyncResource } = createAsyncHooksModule() as any;
      bound = AsyncResource.bind(() => als.getStore());
    });
    // Call OUTSIDE the run() — bound() should still see 'captured'.
    expect(bound!()).toBe('captured');
  });
});
