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
 *
 * STATUS: the four propagation rows are `it.fails` — an executable spec of a
 * defect TWO attempts have failed to close. P28a decided inside the transform
 * and deadlocked. P29d moved the decision to the LOADER, which does own a
 * wait-graph — and still deadlocked, because that graph can only record the
 * edges `awaitDeps` creates. A module's own top-level `await` is opaque to it,
 * so a cycle running through one is invisible: measured at WAIT=53 with
 * SKIP-CYCLE=0 and a frozen build log.
 * See docs/repros/P29d-loader-graph-blind-spot.md.
 *
 * These rows drive the transform against a stand-in for the loader, so they
 * pin the CONTRACT a working implementation must satisfy.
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

/**
 * A stand-in for the LOADER's `awaitDeps`. P29d moved the decision there: the
 * transform only collects the required objects, because no per-module marker
 * can separate a merely-deferred dependency from a cycle among deferred ones.
 * This mirrors the real contract — wait on anything advertising
 * `__asyncResult`, unless `skip` marks it as a cycle the loader would break.
 */
function loaderAwaitDeps(skip: (dep: object) => boolean = () => false) {
  return (_selfId: string, deps: unknown[]): Promise<unknown[]> | null => {
    const pending = deps
      .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
      .filter((d) => !skip(d))
      .map((d) => d.__asyncResult)
      .filter((a): a is Promise<unknown> => !!a && typeof (a as Promise<unknown>).then === 'function');
    return pending.length ? Promise.all(pending) : null;
  };
}

/** Evaluate transformed CJS with require() and __wcAwaitDeps stubs. */
function evalCJS(
  src: string,
  deps: Record<string, unknown>,
  awaitDeps = loaderAwaitDeps(),
): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__wcAwaitDeps', src)(
    module, module.exports, (id: string) => {
      if (!(id in deps)) throw new Error(`unexpected require(${id})`);
      return deps[id];
    }, awaitDeps,
  );
  return module.exports;
}

describe('P28a — a static import awaits an async dependency', () => {
  it.fails('exposes __asyncResult when a dependency is async', () => {
    const out = transformESMtoCJSViaAst(
      "import { handler } from './h.js';\nexport const wired = handler;\n",
    );
    const ns = evalCJS(out, { './h.js': asyncDep((m) => { m.handler = () => 'REAL'; }) });
    expect(
      typeof ns.__asyncResult,
      'importer of an async module must itself be async, so ITS importers can await it',
    ).toBe('object');
  });

  it.fails('reads the dependency binding AFTER awaiting, not undefined', async () => {
    const out = transformESMtoCJSViaAst(
      "import { handler } from './h.js';\nexport const wired = handler;\n",
    );
    const ns = evalCJS(out, { './h.js': asyncDep((m) => { m.handler = () => 'REAL'; }) });
    await (ns.__asyncResult as Promise<void> | undefined);
    expect(typeof ns.wired, `wired was ${typeof ns.wired}`).toBe('function');
    expect((ns.wired as () => string)()).toBe('REAL');
  });

  it.fails('runs the body at call time against the settled dependency', async () => {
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

describe('P28a — a deferred module must always run', () => {
  it('runs the body even when a dependency REJECTS', async () => {
    // `.then(__wcbody)` alone never calls the body if the dependency's
    // __asyncResult rejects, so the module never initialises and whatever
    // awaited it hangs forever. Before propagation a failed dependency did not
    // stop the importer; it must not start doing so now.
    const out = transformESMtoCJSViaAst(
      "import { handler } from './h.js';\nexport const seen = typeof handler;\n",
    );
    const dep = { handler: () => 'X', __asyncResult: Promise.reject(new Error('dep blew up')) };
    dep.__asyncResult.catch(() => { /* keep the runner quiet */ });
    const ns = evalCJS(out, { './h.js': dep });
    await new Promise((r) => setTimeout(r, 50));
    expect(ns.seen, 'body never ran after a rejected dependency').toBe('function');
  });

  it('does not wait on a dependency that is still mid-load (true cycle)', async () => {
    // A real cycle: B settles ONLY once A's body has run. If A defers on B,
    // nothing ever runs. The earlier version of this row set the flag from the
    // test body instead of from A, so it proved nothing — the instrument did
    // not model the hypothesis.
    const out = transformESMtoCJSViaAst(
      "import { fromB } from './b.js';\nexport const wired = fromB;\n",
    );
    const module = { exports: {} as Record<string, unknown> };
    const b = {} as FakeModule;
    b.fromB = () => 'CYCLE';
    // Mid-load marker: B is still initialising when A requires it.
    Object.defineProperty(b, '__wcLoading', { value: true, configurable: true });
    b.__asyncResult = new Promise<void>((resolve) => {
      const tick = () => (module.exports.wired ? resolve() : setTimeout(tick, 5));
      tick();
    });
    // The loader breaks the cycle: it would see that b can already reach us.
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__wcAwaitDeps', out)(
      module, module.exports, () => b,
      loaderAwaitDeps((dep) => (dep as Record<string, unknown>).__wcLoading === true),
    );
    await Promise.race([
      b.__asyncResult,
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    expect(typeof module.exports.wired, 'body never ran — cyclic deadlock').toBe('function');
  }, 10_000);
});

describe('P28a — a DEFERRED dependency must still be awaited', () => {
  it.fails('awaits a dep that has finished its prologue but is waiting on its own deps', async () => {
    // The distinction the __wcLoading marker exists to make. A circular peer
    // re-entered mid-prologue must be SKIPPED; a dependency that merely
    // deferred on its own async deps must be AWAITED. Conflating them let
    // vite's config body run before @sveltejs/kit/vite had exports and threw
    // "__wcimp_N.sveltekit is not a function".
    const out = transformESMtoCJSViaAst(
      "import { sveltekit } from './kit.js';\nexport const plugins = typeof sveltekit;\n",
    );
    const dep = {} as FakeModule;
    // Prologue finished (no marker), body deferred (async result pending).
    dep.__asyncResult = Promise.resolve().then(() => { dep.sveltekit = () => 'PLUGIN'; });
    const ns = evalCJS(out, { './kit.js': dep });
    await (ns.__asyncResult as Promise<void> | undefined);
    expect(ns.plugins, 'body ran before a merely-deferred dep settled').toBe('function');
  });
});
