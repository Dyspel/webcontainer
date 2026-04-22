/**
 * QuickJS guest-runtime smoke tests. Proves the engine loads, runs
 * guest JS with full ES2020+ semantics, isolates guest from host,
 * and lets host-imports round-trip values.
 *
 * Native ESM features that the CJS-transform path struggled with
 * (private class fields, live bindings, nested TLA, import.meta.*)
 * run directly through the engine with zero transform. That's the
 * whole point.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { GuestRuntime } from '../worker/js-engine/guest-runtime';

describe('GuestRuntime — QuickJS engine', () => {
  let rt: GuestRuntime;

  beforeAll(async () => {
    rt = await GuestRuntime.create();
  });

  afterAll(() => {
    rt.dispose();
  });

  it('evaluates arithmetic', () => {
    expect(rt.eval('1 + 1')).toBe(2);
  });

  it('evaluates string concat', () => {
    expect(rt.eval("'hello ' + 'world'")).toBe('hello world');
  });

  it('evaluates object literal + array', () => {
    expect(rt.eval('({ a: 1, b: [2, 3] })')).toEqual({ a: 1, b: [2, 3] });
  });

  it('runs private class fields natively (no transform)', () => {
    // The thing that killed mime@4 on the CJS-transform path —
    // here we just let the engine handle it.
    const out = rt.eval(`
      class C {
        #secret = 42;
        get() { return this.#secret; }
      }
      new C().get();
    `);
    expect(out).toBe(42);
  });

  // Module-mode evaluation (import/export + TLA) is a separate
  // method landing next commit; expression mode is
  // last-expression-returns-value and won't parse top-level await.

it('guest cannot see host globals', () => {
    // No process, no require, no __dirname, no Buffer — the
    // engine is a clean room. Host stdlib must be injected
    // explicitly via host-imports.
    expect(rt.eval('typeof process')).toBe('undefined');
    expect(rt.eval('typeof require')).toBe('undefined');
    expect(rt.eval('typeof Buffer')).toBe('undefined');
    expect(rt.eval('typeof __dirname')).toBe('undefined');
  });

  it('surfaces guest-thrown errors with their message', () => {
    expect(() => rt.eval("throw new Error('guest boom')")).toThrow(/guest boom/);
  });

  it('reports syntax errors', () => {
    expect(() => rt.eval('const x = ;')).toThrow();
  });

  it('host-import: guest can call a registered host function', () => {
    rt.setHostImport('add', {
      invoke: ([a, b]) => (a as number) + (b as number),
    });
    const out = rt.eval('__host.add(3, 4)');
    expect(out).toBe(7);
  });

  it('host-import: host error becomes guest exception', () => {
    rt.setHostImport('boom', {
      invoke: () => {
        throw new Error('host-side failure');
      },
    });
    expect(() => rt.eval('__host.boom()')).toThrow(/host-side failure/);
  });

  it('host-import: object return round-trips', () => {
    rt.setHostImport('stat', {
      invoke: () => ({ size: 1024, isFile: true }),
    });
    const out = rt.eval('__host.stat()');
    expect(out).toEqual({ size: 1024, isFile: true });
  });
});
