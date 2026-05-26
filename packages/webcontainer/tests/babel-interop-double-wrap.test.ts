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

  // Cluster 2 needs the resolver to pick the CJS @babel/runtime/helpers/*.js
  // variant over .../esm/*.js when invoked from a CJS caller. Different root
  // cause from Cluster 1's __esModule marker. Tracked under the Babel-helper
  // resolution fix (separate branch).
  it.skip('Cluster 2: ESM "@babel/runtime/helpers/interopRequireDefault" is callable when transformed', () => {
    // Verbatim shape of @babel/runtime/helpers/esm/interopRequireDefault.js
    // (which our resolver picks because the package's exports map has an
    // `import` condition that points at the ESM file).
    const helperEsmSource =
      'function _interopRequireDefault(e) {\n' +
      '  return e && e.__esModule ? e : { "default": e };\n' +
      '}\n' +
      'export { _interopRequireDefault as default };';
    const helperTransformed = transformESMtoCJSViaAst(helperEsmSource);
    const helperExports = evalCJS(helperTransformed, () => ({}));

    // For the consumer's `var _interopRequireDefault = require(helper);
    // _interopRequireDefault(…)` to work, the require result must be
    // either CALLABLE itself or our resolver must pick the CJS file
    // instead of the ESM one. The babel CJS file is hand-written to be
    // both (module.exports = fn; module.exports.__esModule = true;
    // module.exports.default = module.exports), but the ESM file
    // transformed naively is just { default: fn }.
    //
    // This assertion documents the required behavior: even when the ESM
    // entry is picked, the transformed module must be callable so the
    // consumer's `_interopRequireDefault(arg)` call doesn't throw.
    expect(typeof helperExports).toBe('function');
  });
});
