/**
 * P28a — async-module propagation.
 *
 * A module that STATICALLY imports a TLA-wrapped (`__asyncResult`) module must
 * await it before running its own body, and must itself expose `__asyncResult`
 * so its own importers can do the same. Real ESM propagates async-ness up the
 * graph; we did not, so the importer read the dependency's exports as
 * `undefined` (P27d — SvelteKit's adapter-node handed polka an undefined
 * handler; docs/repros/P27d-tla-static-import.md).
 *
 * These drive the transform directly with a require() stub shaped exactly like
 * a TLA-wrapped module: exports appear only after `__asyncResult` settles.
 */
import { describe, it, expect } from 'vitest';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform.js';

interface FakeModule { __asyncResult: Promise<void>; [k: string]: unknown }

/** A dependency whose exports land only after its __asyncResult settles. */
function asyncDep(fill: (m: FakeModule) => void): FakeModule {
  const m = {} as FakeModule;
  m.__asyncResult = Promise.resolve().then(() => { fill(m); });
  return m;
}

/** Evaluate transformed CJS with a require() stub; hand back module.exports. */
function evalCJS(src: string, deps: Record<string, unknown>): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', src)(
    module, module.exports, (id: string) => {
      if (!(id in deps)) throw new Error(`unexpected require(${id})`);
      return deps[id];
    },
  );
  return module.exports;
}

describe('P28a — a static import awaits an async dependency', () => {
  it('exposes __asyncResult when a dependency is async', () => {
    const out = transformESMtoCJSViaAst(
      "import { handler } from './h.js';\nexport const wired = handler;\n",
    );
    const ns = evalCJS(out, { './h.js': asyncDep((m) => { m.handler = () => 'REAL'; }) });
    expect(
      typeof ns.__asyncResult,
      'importer of an async module must itself be async, so ITS importers can await it',
    ).toBe('object');
  });

  it('reads the dependency binding AFTER awaiting, not undefined', async () => {
    const out = transformESMtoCJSViaAst(
      "import { handler } from './h.js';\nexport const wired = handler;\n",
    );
    const ns = evalCJS(out, { './h.js': asyncDep((m) => { m.handler = () => 'REAL'; }) });
    await (ns.__asyncResult as Promise<void> | undefined);
    expect(typeof ns.wired, `wired was ${typeof ns.wired}`).toBe('function');
    expect((ns.wired as () => string)()).toBe('REAL');
  });

  it('runs the body at call time against the settled dependency', async () => {
    // The P27d shape exactly: the imported value is CALLED during the body,
    // the way `polka().use(handler)` consumes it.
    const out = transformESMtoCJSViaAst(
      "import { handler } from './h.js';\nexport const seen = typeof handler;\n",
    );
    const ns = evalCJS(out, { './h.js': asyncDep((m) => { m.handler = () => 'REAL'; }) });
    await (ns.__asyncResult as Promise<void> | undefined);
    expect(ns.seen, 'the body must not run before the dependency settled').toBe('function');
  });

  it('stays SYNCHRONOUS when no dependency is async', () => {
    // Non-regression: the overwhelmingly common case must not become async,
    // or every sync require() consumer in the suite changes behaviour.
    const out = transformESMtoCJSViaAst(
      "import { handler } from './h.js';\nexport const wired = handler;\n",
    );
    const ns = evalCJS(out, { './h.js': { handler: () => 'SYNC' } });
    expect(typeof ns.wired, 'sync dependency must resolve without awaiting').toBe('function');
    expect(ns.__asyncResult, 'a module with no async dep must NOT advertise __asyncResult').toBeUndefined();
  });
});

describe('P28a — cycles must not deadlock', () => {
  it('does not wait on a dependency that is still mid-load (circular)', async () => {
    // A imports B; B imports A back while A is still loading. If A defers its
    // body on B, and B's own settle depends on A's exports, both stall — the
    // shape that hung an in-container vite build even though every unit row
    // and the full suite passed.
    const out = transformESMtoCJSViaAst(
      "import { fromB } from './b.js';\nexport const wired = fromB;\n",
    );
    // B re-enters A mid-load and only settles afterwards.
    const b = {} as FakeModule;
    let settled = false;
    b.__asyncResult = new Promise<void>((resolve) => {
      // Resolves only once A's body has run — the cyclic dependency.
      const tick = () => { if (settled) resolve(); else setTimeout(tick, 5); };
      tick();
    }).then(() => { b.fromB = () => 'CYCLE'; });

    const module = { exports: {} as Record<string, unknown> };
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', out)(
      module, module.exports, () => b,
    );
    settled = true;
    await Promise.race([
      module.exports.__asyncResult as Promise<void> | undefined,
      new Promise((r) => setTimeout(r, 2000)),
    ]);
    expect(typeof module.exports.wired, 'body never ran — cyclic deadlock').toBe('function');
  }, 10_000);
});
