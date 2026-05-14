/**
 * Regression test: SvelteKit's @sveltejs/kit/src/core/env.js contains
 * tagged-template literals like
 *   dedent`
 *     export { public_env as env } from '${runtime_base}/...';
 *   `
 * Our transform pipeline should NOT rewrite the `export { X } from 'Y'`
 * INSIDE the template string. A prior regression had the legacy
 * regex-based export handler in node-runtime.evalModule corrupt
 * the template into `Object.assign(module.exports,{${...});` which
 * the parser rejected with "Missing } in template expression".
 *
 * This test reproduces the failure offline via vitest — no browser,
 * no container boot, sub-second iteration cycle.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform';
import * as acorn from 'acorn';

const SVELTEKIT_ENV_JS = '/tmp/framework-fixtures/sveltekit/node_modules/@sveltejs/kit/src/core/env.js';

// Pre-flight: if the SvelteKit fixture isn't on disk, skip the suite
// rather than crash with ENOENT. /tmp/framework-fixtures/ is set up
// out-of-band (npm install in the unzipped template) and gets blown
// away by /tmp-cleanup hooks on long-running sessions; the regression
// only matters when the env.js file is actually present to re-parse.
const fixtureAvailable = existsSync(SVELTEKIT_ENV_JS);

/** Minimal reproduction of node-runtime.evalModule's wrap+transform
 * pipeline, pared down to the transforms that can corrupt source. */
function applyRuntimeTransforms(source: string): string {
  let clean = source;
  // Strip shebang
  if (clean.startsWith('#!')) {
    const nl = clean.indexOf('\n');
    clean = nl === -1 ? '' : clean.slice(nl);
  }
  // 1. Dynamic import rewrite (literal form)
  clean = clean.replace(
    /\bimport\s*\(\s*(['"`])(.*?)\1\s*\)/g,
    `(globalThis.__wc_importESM ? globalThis.__wc_importESM($1$2$1, __dirname) : Promise.resolve().then(() => require($1$2$1)))`
  );
  // 2. __wc_dynimp injection for remaining import(expr) calls
  if (/\bimport\s*\(/.test(clean)) {
    clean =
      'const __wc_dynimp = (s) => globalThis.__wc_importESM ? globalThis.__wc_importESM(s, __dirname) : import(s);\n' +
      clean.replace(/\bimport\s*\(/g, '__wc_dynimp(');
  }
  // 3. import.meta.url
  clean = clean.replace(/\bimport\.meta\.url\b/g, `'file://' + __filename`);
  // 4. Full AST transform (for files < 100KB in the real runtime)
  if (clean.length < 100_000) {
    clean = transformESMtoCJSViaAst(clean);
  }
  // 5. CJS wrapper-param redecl rename — column-0 only (mirrors
  //    node-runtime.ts:1093; the indented variant clobbered Vite).
  clean = clean.replace(
    /(^|[\n;])(const|let|var)(\s+)(module|require|exports|__filename|__dirname)(\s*=)/g,
    (_m, boundary, kw, sp, name, eq) =>
      `${boundary}${kw}${sp}__wc_redecl_${name}${eq}`
  );
  // The legacy regex export handler in evalModule is now guarded by
  // the `Object.defineProperty(exports, ...)` marker check. After
  // transformESMtoCJSViaAst, hoisted bindings appear at the top, so
  // the legacy regex is skipped entirely for AST-transformed input.
  return clean;
}

function wrapAsCjs(src: string): string {
  return `(function(exports, require, module, __filename, __dirname, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate) {\n${src}\n})`;
}

describe.skipIf(!fixtureAvailable)('SvelteKit env.js transform', () => {
  it('produces parseable JS through the full transform pipeline', () => {
    const raw = readFileSync(SVELTEKIT_ENV_JS, 'utf8');
    const transformed = applyRuntimeTransforms(raw);
    const wrapped = wrapAsCjs(transformed);
    expect(() => {
      acorn.parse(wrapped, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        allowReturnOutsideFunction: true,
      });
    }).not.toThrow();
  });

  it('does not corrupt tagged-template literals containing `export { X } from Y`', () => {
    const raw = readFileSync(SVELTEKIT_ENV_JS, 'utf8');
    const transformed = applyRuntimeTransforms(raw);
    // The original contains `export { ... } from '${...}'` INSIDE a
    // dedent`...` template. After transform, those literal text
    // fragments must be preserved verbatim — the regex export
    // handler that would have mangled them must not have run.
    expect(transformed).not.toContain('Object.assign(module.exports,{${');
    // The template body should still have its literal `export` token.
    expect(transformed).toMatch(/`[\s\S]*export\s*\{[\s\S]*`/);
  });
});
