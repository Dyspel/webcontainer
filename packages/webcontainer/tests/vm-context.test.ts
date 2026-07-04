/**
 * `node:vm` context tests — proves
 * stackblitz/webcontainer-core#1484 (`vm.runInNewContext doesn't
 * return new context`) does NOT apply to us. Mutations to the
 * sandbox via the executed code must be observable on the original
 * sandbox object after the call returns, matching real Node.
 */
import { describe, it, expect } from 'vitest';
import { createVmModule } from '../worker/builtins/vm.js';

const vm = createVmModule();

describe('vm.runInNewContext mutation reflection', () => {
  it('mutations to existing keys propagate back to the sandbox', () => {
    const ctx: Record<string, unknown> = { x: 1 };
    vm.runInNewContext('x = 2', ctx);
    expect(ctx.x).toBe(2);
  });

  it('new assignments create properties on the sandbox', () => {
    const ctx: Record<string, unknown> = {};
    vm.runInNewContext('answer = 42', ctx);
    expect(ctx.answer).toBe(42);
  });

  it('reads existing keys from the sandbox', () => {
    const ctx: Record<string, unknown> = { greeting: 'hi' };
    const result = vm.runInNewContext('greeting + ", world"', ctx);
    expect(result).toBe('hi, world');
  });

  it('returns the value of the last expression', () => {
    const result = vm.runInNewContext('1 + 2 + 3', {});
    expect(result).toBe(6);
  });

  it('multiple statements: side effects accumulate', () => {
    const ctx: Record<string, unknown> = { sum: 0 };
    vm.runInNewContext('sum += 1; sum += 2; sum += 3', ctx);
    expect(ctx.sum).toBe(6);
  });
});

describe('vm.runInContext (explicit createContext)', () => {
  it('createContext + runInContext propagates mutations', () => {
    const ctx = vm.createContext({ counter: 10 });
    vm.runInContext('counter++', ctx);
    expect(ctx.counter).toBe(11);
  });

  it('isContext is true for createContext-wrapped objects', () => {
    const ctx = vm.createContext({});
    expect(vm.isContext(ctx)).toBe(true);
  });

  it('isContext is false for plain objects', () => {
    expect(vm.isContext({})).toBe(false);
    expect(vm.isContext(null)).toBe(false);
    expect(vm.isContext(undefined)).toBe(false);
  });
});

describe('vm.Script', () => {
  it('compiles once, runs many times in the same context', () => {
    const script = new (vm.Script as new (s: string) => { runInContext(c: Record<string, unknown>): unknown })('count++');
    const ctx = vm.createContext({ count: 0 });
    script.runInContext(ctx);
    script.runInContext(ctx);
    script.runInContext(ctx);
    expect(ctx.count).toBe(3);
  });
});


describe('vm globalThis binding (Next client-reference-manifest contract)', () => {
  it('globalThis inside runInNewContext refers to the context object', async () => {
    const { createVmModule } = await import('../worker/builtins/vm.js');
    const vm = createVmModule() as {
      runInNewContext: (code: string, ctx: Record<string, unknown>) => unknown;
    };
    const ctx: Record<string, unknown> = {};
    // Verbatim shape of .next/server/app/*_client-reference-manifest.js
    vm.runInNewContext(
      'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});'
      + 'globalThis.__RSC_MANIFEST["/about/page"]={clientModules:{"m":1}}',
      ctx,
    );
    const manifest = ctx.__RSC_MANIFEST as Record<string, { clientModules: Record<string, number> }>;
    expect(manifest).toBeDefined();
    expect(manifest['/about/page'].clientModules.m).toBe(1);
    // And reads still reach host intrinsics through the fallback:
    const out: Record<string, unknown> = {};
    vm.runInNewContext('globalThis.j = JSON.stringify({ a: 1 })', out);
    expect(out.j).toBe('{"a":1}');
  });
});
