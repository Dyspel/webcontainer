/**
 * QuickJS guest-runtime smoke tests. Proves the engine loads, runs
 * guest JS with full ES2020+ semantics, isolates guest from host,
 * lets host-imports round-trip values, and supports module-mode
 * evaluation (import/export + TLA in arbitrary positions).
 *
 * Native ESM features that the CJS-transform path struggled with
 * (private class fields, live bindings, nested TLA, import.meta.*)
 * run directly through the engine with zero transform.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GuestRuntime } from '../worker/js-engine/guest-runtime';

describe('GuestRuntime — QuickJS engine', () => {
  let rt: GuestRuntime;

  // Per-test runtime. Sharing via beforeAll triggers a QuickJS
  // gc_obj_list assertion at teardown — host-function handles
  // cross-reference through __host, and the WASM debug build
  // doesn't accept that. Per-test isolation is cheap
  // (~10ms/create) and side-steps it entirely.
  beforeEach(async () => {
    rt = await GuestRuntime.create();
  });

  afterEach(() => {
    rt.dispose();
  });

  // -- Expression-mode eval ---------------------------------------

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
    const out = rt.eval(`
      class C {
        #secret = 42;
        get() { return this.#secret; }
      }
      new C().get();
    `);
    expect(out).toBe(42);
  });

  it('guest cannot see host globals', () => {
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

  // -- Host imports -----------------------------------------------

  it('host-import: guest can call a registered host function', () => {
    rt.setHostImport('add', {
      invoke: ([a, b]) => (a as number) + (b as number),
    });
    expect(rt.eval('__host.add(3, 4)')).toBe(7);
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
    expect(rt.eval('__host.stat()')).toEqual({ size: 1024, isFile: true });
  });

  // -- Module-mode eval (import/export + TLA) ---------------------

  it('evalModule runs top-level await and captures exports', async () => {
    const out = await rt.evalModule(`
      const v = await Promise.resolve(7);
      __host.__wc_capture({ answer: v * 6 });
    `);
    expect(out).toEqual({ answer: 42 });
  });

  it('evalModule runs TLA nested inside if/try', async () => {
    const out = await rt.evalModule(`
      let value = -1;
      if (true) {
        try {
          value = await Promise.resolve(21) * 2;
        } catch {}
      }
      __host.__wc_capture({ value });
    `);
    expect(out).toEqual({ value: 42 });
  });

  it('evalModule rejects when guest throws in async chain', async () => {
    // QuickJS's executePendingJobs surfaces rejected-Promise as a
    // generic "rejected promise" error at the top level — the
    // original thrown value lives inside the Promise and isn't
    // directly exposed via executePendingJobs. Preserving the
    // underlying throw message is a TODO; for now just assert
    // evalModule rejects at all so regressions where async
    // errors are SILENTLY SWALLOWED are caught.
    await expect(
      rt.evalModule(`
        await Promise.resolve();
        throw new Error('async boom');
      `),
    ).rejects.toThrow();
  });

  it('host-import: guest function arg is invokable from host later', () => {
    let hostCallback: ((v: unknown) => void) | null = null;
    rt.setHostImport('store', {
      invoke: ([cb]) => {
        hostCallback = cb as (v: unknown) => void;
        return undefined;
      },
    });
    rt.setHostImport('fire', {
      invoke: () => {
        if (hostCallback) hostCallback('from-host');
        return undefined;
      },
    });
    const out = rt.eval(`
      let received;
      __host.store((v) => { received = v; });
      __host.fire();
      received;
    `);
    expect(out).toBe('from-host');
  });

  it('evalModule parses import syntax without SyntaxError', async () => {
    // Full resolution lands with the VFS loader; here we just
    // prove the parser accepts import expressions in modules.
    const out = await rt.evalModule(`
      try { await import('nonexistent'); } catch {}
      __host.__wc_capture({ ok: true });
    `);
    expect(out).toEqual({ ok: true });
  });

  // -- Module loader: ESM `import` with real dependency graph -----

  it('module loader: static import resolves a virtual module', async () => {
    rt.setModuleLoader({
      resolve: (_base, name) => name,
      load: (name) => {
        if (name === 'greet') {
          return `export const greet = (who) => 'hello ' + who;`;
        }
        return null;
      },
    });
    const out = await rt.evalModule(`
      import { greet } from 'greet';
      __host.__wc_capture({ result: greet('world') });
    `);
    expect(out).toEqual({ result: 'hello world' });
  });

  it('module loader: dynamic import() resolves', async () => {
    rt.setModuleLoader({
      resolve: (_base, name) => name,
      load: (name) => {
        if (name === 'add') {
          return `export default (a, b) => a + b;`;
        }
        return null;
      },
    });
    const out = await rt.evalModule(`
      const m = await import('add');
      __host.__wc_capture({ sum: m.default(3, 4) });
    `);
    expect(out).toEqual({ sum: 7 });
  });
});
