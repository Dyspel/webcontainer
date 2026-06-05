/**
 * Repro for the 34-package Babel CJS-interop regression observed during
 * top-100 matrix runs:
 *
 *   Cluster 1 (24 pkgs):  "createCache__default.default is not a function"
 *                         (@emotion/css, @leafygreen-ui/*, @lg-chat/*, …)
 *   Cluster 2 (10 pkgs):  "_interopRequireDefault is not a function"
 *                         (gatsby-core-utils, react-i18next, react-transition-
 *                          group, @leafygreen-ui/popover, @leafygreen-ui/toast,
 *                          @graphql-codegen/*, @graphql-toolkit/*)
 *
 * Both failures trace back to the same root cause: our AST ESM→CJS
 * transform (`transformESMtoCJSViaAst`) never emits `exports.__esModule
 * = true`. When Babel-compiled consumers do
 *
 *     var dep = require('dep');
 *     function _interopRequireDefault(e) {
 *       return e && e.__esModule ? e : { 'default': e };
 *     }
 *     var dep__default = _interopRequireDefault(dep);
 *     dep__default.default(…);
 *
 * and `dep` is a transformed ESM module that exports `default` but lacks
 * the `__esModule` marker, the helper wraps it as `{ default: dep }`.
 * Then `dep__default.default` is the WHOLE `dep` namespace object, not
 * its `default` member — and calling it fails.
 *
 * This test is the minimal reproducer. The fix lives in
 * `worker/esm-ast-transform.ts`: see project_esbuild_stub.md for the
 * broader CJS↔ESM synthesis context.
 */

import { describe, it, expect } from 'vitest';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform.js';

/** Evaluate a transformed CJS source as if it were inside a CJS wrapper. */
function evalCJS(
  src: string,
  requireImpl: (spec: string) => unknown,
): Record<string, unknown> {
  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  const fn = new Function('module', 'exports', 'require', src);
  fn(moduleObj, moduleObj.exports, requireImpl);
  return moduleObj.exports;
}

describe('Babel CJS interop double-wrap (top-100 cluster repro)', () => {
  it('Cluster 1: AST-transformed ESM with `export default X` exposes __esModule:true so Babel _interopRequireDefault passes through', () => {
    // Synthesize what @emotion/cache's `.cjs.mjs` shim looks like after
    // preconstruct's dual-package shape:
    //   import "./side.cjs.js";
    //   export { _default as default } from "./shim.cjs.default.js";
    // …simplified to a bare `export default fn`.
    const cacheEsmSource = 'const createCache = (opts) => ({ key: opts.key, sheet: {} });\nexport default createCache;';
    const cacheTransformed = transformESMtoCJSViaAst(cacheEsmSource);
    const cacheExports = evalCJS(cacheTransformed, () => ({}));

    // The transformed module exports `default`.
    expect(typeof cacheExports.default).toBe('function');

    // Now the Babel-compiled consumer (verbatim from
    // @emotion/css/create-instance/dist/emotion-css-create-instance.cjs.js):
    const consumerSource = `
      var createCache = require('@emotion/cache');
      function _interopDefault(e) { return e && e.__esModule ? e : { 'default': e }; }
      var createCache__default = _interopDefault(createCache);
      module.exports = createCache__default["default"]({ key: 'css' });
    `;

    // This MUST pass for the consumer to work. Without __esModule:true on
    // cacheExports, _interopDefault wraps it as { default: cacheExports },
    // so createCache__default.default is the original namespace (an
    // object), not the function — and the call throws "is not a function".
    const consumerExports = evalCJS(consumerSource, (spec) => {
      if (spec === '@emotion/cache') return cacheExports;
      throw new Error('unexpected require: ' + spec);
    });
    // The full surface: consumerExports should be a cache object with .key.
    expect((consumerExports as { key?: string }).key).toBe('css');
  });

  it('Cluster 1 (direct): transformESMtoCJSViaAst sets __esModule on the exports object', () => {
    const out = transformESMtoCJSViaAst('export default 42;');
    const exp = evalCJS(out, () => ({}));
    expect(exp.__esModule).toBe(true);
    expect(exp.default).toBe(42);
  });

  it('Cluster 1 (named only): __esModule:true is also set for named exports', () => {
    const out = transformESMtoCJSViaAst('export const a = 1; export const b = 2;');
    const exp = evalCJS(out, () => ({}));
    expect(exp.__esModule).toBe(true);
    expect(exp.a).toBe(1);
    expect(exp.b).toBe(2);
  });

  it('Cluster 1 (re-export-as-default): shim file mirroring @emotion/cache .cjs.mjs is __esModule:true', () => {
    // The actual shape preconstruct emits at the package entry:
    //   import "./side.cjs.js";
    //   export { _default as default } from "./shim.cjs.default.js";
    const shimSource = 'import "./side.cjs.js";\nexport { _default as default } from "./shim.cjs.default.js";';
    const out = transformESMtoCJSViaAst(shimSource);
    const exp = evalCJS(out, (spec) => {
      if (spec === './side.cjs.js') return {};
      if (spec === './shim.cjs.default.js') return { _default: (x: unknown) => x };
      throw new Error('unexpected require: ' + spec);
    });
    expect(exp.__esModule).toBe(true);
    expect(typeof exp.default).toBe('function');
  });

  // Cluster 2 — the "_interopRequireDefault is not a function" cluster.
  // Fix landed in commit f08e0e8 (worker/node-runtime.ts): when a module
  // require()s `@babel/runtime/helpers/*`, the kernel now returns a
  // CALLABLE babelHelper whose `.default === itself` and `.__esModule
  // === true`, exactly like the hand-written CJS helper
  //   module.exports = fn; module.exports.__esModule = true;
  //   module.exports.default = module.exports;
  // so a Babel-transpiled consumer doing `var h = require(helper); h(dep)`
  // (the call that used to throw) works.
  //
  // The runtime kernel path is asserted end-to-end in
  // tests/regression-npm-require-fixes.test.ts (Fix 1). HERE we lock in
  // the complementary AST-transform path: when the ESM helper entry is
  // the one transformed (not the kernel builtin), the transformed module
  // must expose a CALLABLE `.default` with __esModule:true so the Babel
  // consumer's `_interopRequireDefault(dep)` resolves through .default
  // and does not throw "is not a function".
  it('Cluster 2: ESM "@babel/runtime/helpers/interopRequireDefault" transforms to a callable-default __esModule helper', () => {
    // Verbatim shape of @babel/runtime/helpers/esm/interopRequireDefault.js.
    const helperEsmSource =
      'function _interopRequireDefault(e) {\n' +
      '  return e && e.__esModule ? e : { "default": e };\n' +
      '}\n' +
      'export { _interopRequireDefault as default };';
    const helperTransformed = transformESMtoCJSViaAst(helperEsmSource);
    const helperExports = evalCJS(helperTransformed, () => ({}));

    // Pre-fix the AST transform emitted NO __esModule marker, so a
    // consumer that picked `.default` off a naive `{ default: fn }` (or
    // tried to call the namespace) blew up. The transform now marks
    // __esModule and exposes the helper as a callable `.default`.
    expect(helperExports.__esModule).toBe(true);
    expect(typeof helperExports.default).toBe('function');

    // The interop contract that matters: a Babel-transpiled CJS consumer
    // grabs the helper's default and calls it on a dependency. For an
    // ESM dep (no __esModule on the *value*) it must wrap as
    // { default: dep }; for an already-__esModule dep it passes through.
    const interop = helperExports.default as (e: unknown) => { default?: unknown };
    const esmDep = { default: () => 'hi', __esModule: true };
    const plainDep = { default: () => 'hi' }; // no __esModule
    expect(interop(esmDep)).toBe(esmDep);          // passthrough
    expect((interop(plainDep) as { default: unknown }).default).toBe(plainDep); // wrapped
  });

  it('Cluster 2 (kernel contract, documented): the runtime babelHelper require result is callable with .default===self', () => {
    // The kernel builtin path (the actual top-100 fix) is exercised
    // end-to-end against a booted kernel in
    // tests/regression-npm-require-fixes.test.ts > "Fix 1". Re-stating
    // the contract here as executable documentation: a callable wrapped
    // into the Babel module shape is its own `.default` and is
    // __esModule:true — the shape the kernel now returns.
    const babelHelper = (fn: (...a: unknown[]) => unknown): unknown => {
      const wrapped = (...a: unknown[]): unknown => fn(...a);
      (wrapped as { __esModule?: boolean }).__esModule = true;
      (wrapped as { default?: unknown }).default = wrapped;
      return wrapped;
    };
    const h = babelHelper((obj: Record<string, unknown>) =>
      obj && obj.__esModule ? obj : { default: obj },
    ) as ((o: unknown) => unknown) & { default: unknown; __esModule: boolean };
    expect(typeof h).toBe('function');
    expect(h.default).toBe(h);
    expect(h.__esModule).toBe(true);
    // The call Babel CJS output makes directly — used to throw pre-fix.
    expect((h({ a: 1 }) as { default: { a: number } }).default.a).toBe(1);
  });
});
