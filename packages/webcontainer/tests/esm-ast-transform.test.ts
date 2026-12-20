/**
 * Tests for the acorn-based ESM → CJS transform.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { transformESMtoCJSViaAst, containsTopLevelAwait } from '../worker/esm-ast-transform.js';

function parsesAsCJS(source) {
  // eslint-disable-next-line no-new, no-new-func
  new Function(source);
}

// The first import of worker/builtins/index.js is a cold transform of the whole
// builtins graph: 4.5–5.0 s when the full suite starts its workers together,
// under 0.3 s alone. Done inside the test below it used 4.8 s of the 5 s test
// budget on 45175e5 and tipped over once the graph grew. It is paid here, with
// its own budget, so the test times its assertion and not the transformer.
beforeAll(async () => { await import('../worker/builtins/index.js'); }, 60_000);

describe('AST-based ESM → CJS transform', () => {
  it('rewrites named import', () => {
    const out = transformESMtoCJSViaAst("import { a, b } from 'm';\nconsole.log(a, b);");
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,2}m.{0,2}\)/);
  });

  it('rewrites default import with __esModule dance', () => {
    const out = transformESMtoCJSViaAst("import X from 'm';\nX();");
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,2}m.{0,2}\)/);
  });

  it('rewrites mixed default + named', () => {
    const out = transformESMtoCJSViaAst(
      "import fs, { readFileSync, existsSync } from 'node:fs';\nconst x = existsSync('/');\n"
    );
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,2}node:fs/);
  });

  it('rewrites namespace import', () => {
    const out = transformESMtoCJSViaAst("import * as path from 'node:path';\npath.join('a', 'b');");
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,2}node:path/);
  });

  it('rewrites side-effect import', () => {
    const out = transformESMtoCJSViaAst("import './side';");
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,4}side/);
  });

  it('rewrites export const', () => {
    const out = transformESMtoCJSViaAst('export const x = 1;');
    parsesAsCJS(out);
    expect(out).toMatch(/Object\.defineProperty\(exports,\s*"x"/);
  });

  it('rewrites export function', () => {
    const out = transformESMtoCJSViaAst('export function f() { return 1; }');
    parsesAsCJS(out);
    expect(out).toMatch(/Object\.defineProperty\(exports,\s*"f"/);
  });

  it('rewrites export class', () => {
    const out = transformESMtoCJSViaAst('export class C {}');
    parsesAsCJS(out);
    expect(out).toMatch(/Object\.defineProperty\(exports,\s*"C"/);
  });

  it('rewrites export default value', () => {
    const out = transformESMtoCJSViaAst('export default 42;');
    parsesAsCJS(out);
    expect(out).toContain('exports.default = 42');
  });

  it('rewrites export default function', () => {
    const out = transformESMtoCJSViaAst('export default function foo() {}');
    parsesAsCJS(out);
  });

  it('rewrites export { a, b }', () => {
    const out = transformESMtoCJSViaAst('const a = 1; const b = 2; export { a, b };');
    parsesAsCJS(out);
  });

  it('rewrites export { x as y }', () => {
    const out = transformESMtoCJSViaAst('const x = 1; export { x as y };');
    parsesAsCJS(out);
  });

  it('rewrites export * from', () => {
    const out = transformESMtoCJSViaAst("export * from './inner';");
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,4}inner/);
  });

  it('rewrites export { a } from', () => {
    const out = transformESMtoCJSViaAst("export { a, b as c } from './inner';");
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,4}inner/);
  });

  it('rewrites import.meta.url', () => {
    const out = transformESMtoCJSViaAst('const u = import.meta.url;');
    parsesAsCJS(out);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });

  it('rewrites bare import.meta', () => {
    const out = transformESMtoCJSViaAst(
      'const m = import.meta; if (import.meta.hot) {}; const e = import.meta.env;'
    );
    parsesAsCJS(out);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });

  it('rewrites dynamic import', () => {
    const out = transformESMtoCJSViaAst("const m = await import('x');");
    parsesAsCJS('async function f() {' + out + '}');
  });

  it('leaves strings alone (no import rewrite inside strings)', () => {
    const src = 'const msg = "import { x } from \'y\';"; const t = `import.meta.url`;';
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).toContain('"import { x } from');
    expect(out).toContain('`import.meta.url`');
  });

  it('handles regex with / inside [] char class', () => {
    const src = 'const re = /[^/]+/g; const u = import.meta.url;';
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });

  it('handles identifiers with $', () => {
    const src = "import path$1, { basename as basename$1 } from 'node:path';";
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).toMatch(/require\(.{0,2}node:path/);
  });

  it('transforms Vite-style nested template literals without corruption', () => {
    const src = 'const x = `${a}${rows.join(`,${n}${t}`)}${b}`; const u = import.meta.url;';
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });

  it('export decl patches do not swallow nested import.meta (Nuxt regression)', () => {
    // Reproduces the Nuxt bug where `export const X = () => { if (import.meta.dev) … }`
    // had the outer export patch cover the whole statement, making the inner
    // MetaProperty patch a no-op (applyPatches skips patches inside
    // already-applied ranges).
    const src = 'export const f = () => { if (import.meta.dev) return 1; return 2; };';
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });

  it('export decl patches preserve nested dynamic import rewrites', () => {
    const src = "export const loader = async () => import('./lazy');";
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    // The inner `import('./lazy')` should have been rewritten by the
    // ImportExpression handler — if the outer patch swallowed it,
    // we'd still see a literal `import(` here.
    expect(out).toMatch(/__wc_importESM|require\(.{0,2}\.\/lazy/);
  });

  it('renames `export const setInterval` to avoid wrapper-formal collision', () => {
    // Nuxt's nuxt/dist/app/compat/interval.js deliberately shadows the
    // global setInterval. The local name collides with our CJS wrapper
    // formal; the transform must rename the local binding but keep
    // the public export surface intact.
    const src = 'export const setInterval = () => 42;';
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).toContain('__wc_exp_setInterval');
    expect(out).toMatch(/Object\.defineProperty\(exports,\s*"setInterval"/);
  });

  it('renames `export function process` to avoid wrapper-formal collision', () => {
    const src = 'export function process(x) { return x + 1; }';
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).toContain('__wc_exp_process');
    expect(out).toMatch(/Object\.defineProperty\(exports,\s*"process"/);
  });

  it('containsTopLevelAwait detects column-0 await', () => {
    expect(containsTopLevelAwait('const x = await foo();')).toBe(true);
  });

  it('containsTopLevelAwait detects TLA nested in if/try blocks', () => {
    // SvelteKit's src/cli.js pattern — await at module scope but
    // wrapped in top-level if/try, missed by a column-0 regex.
    const src = `
      if (command === 'sync') {
        try {
          const x = await load();
        } catch (e) {}
      }
    `;
    expect(containsTopLevelAwait(src)).toBe(true);
  });

  it('containsTopLevelAwait ignores await inside async functions', () => {
    const src = 'async function f() { await foo(); } export { f };';
    expect(containsTopLevelAwait(src)).toBe(false);
  });

  it('containsTopLevelAwait ignores await inside arrow methods', () => {
    const src = 'const obj = { async m() { await foo(); }, n: async () => { await bar(); } };';
    expect(containsTopLevelAwait(src)).toBe(false);
  });

  it('preserves `import.meta.url` appearing as a string-literal key (Vite define regression)', () => {
    // Vite's loadConfigFromBundledFile does:
    //   define: { 'import.meta.url': JSON.stringify(fileUrl) }
    // A regex replacement of the literal characters would corrupt
    // the string into `''file://' + __filename'`, esbuild's
    // `(define name)` parser would then reject the key with
    // "Expected identifier but found '…'" deep inside config
    // loading. The AST transform must leave strings untouched.
    const src = `
      const fileUrl = pathToFileURL(fileName).href;
      const define = { 'import.meta.url': JSON.stringify(fileUrl) };
      export { define };
    `;
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    // The literal string 'import.meta.url' must survive intact.
    expect(out).toContain("'import.meta.url'");
    // And must NOT have been rewritten to a 'file://' expression.
    expect(out).not.toMatch(/'\s*'file:\/\//);
  });

  it('preserves `import.meta.url` inside a template-literal key', () => {
    // Same bug, template-literal variant — some bundlers emit
    //   { [`import.meta.url`]: val }
    const src = 'const define = { [`import.meta.url`]: 1 };';
    const out = transformESMtoCJSViaAst(src);
    parsesAsCJS(out);
    expect(out).toContain('`import.meta.url`');
  });

  it('createRequire return value exposes `.extensions` as an object (Vite loadConfigFromBundledFile regression)', async () => {
    // Vite 5.4's loadConfigFromBundledFile:
    //   const loaderExt = extension in _require.extensions ? extension : ".js";
    //   const defaultLoader = _require.extensions[loaderExt];
    //   _require.extensions[loaderExt] = (module, filename) => {...};
    // If .extensions is undefined, `"X" in undefined` throws TypeError
    // and Vite silently exits with:
    //   "failed to load config from vite.config.js"
    // Regression test: require returned by module.createRequire must
    // have .extensions, the runtime's one table.
    const { createBuiltins } = await import('../worker/builtins/index.js');
    // Minimal stubs for the RPC + runtime dependencies createBuiltins
    // needs. We don't actually execute a require() — only probe the
    // shape of what createRequire returns.
    const fakeRpc = {
      fsReadFileUtf8: () => '',
      nodeResolve: () => ({ type: 'notFound' }),
    } as unknown as Parameters<typeof createBuiltins>[0];
    const { createExtensionsTable } = await import('../worker/require-extensions.js');
    const fakeRuntime = {
      addHandle: () => {},
      removeHandle: () => {},
      getCwd: () => '/tmp',
      require: () => ({}),
      rpc: fakeRpc,
      extensions: createExtensionsTable({ readUtf8: () => '' }),
    } as unknown as Parameters<typeof createBuiltins>[1];
    const builtins = createBuiltins(fakeRpc, fakeRuntime);
    const modBuiltin = builtins['module'] as { createRequire: (u: string) => Function };
    const req = modBuiltin.createRequire('/tmp/dummy.js') as Function & {
      extensions?: Record<string, unknown>;
    };
    expect(req.extensions).toBeDefined();
    expect(typeof req.extensions).toBe('object');
    // Node's key set: Vite probes `extension in require.extensions` and
    // falls back to '.js' for the rest (.cjs, .ts), whose hook it replaces.
    expect(Object.keys(req.extensions as object)).toEqual(['.js', '.json', '.node']);
    expect(req.extensions).toBe((fakeRuntime as unknown as { extensions: unknown }).extensions);
  });
});


describe('rewriteDynamicImports precision (next-app-loader template contract)', () => {
  it('rewrites real import() call sites but NOT string/template-literal contents', async () => {
    const { preprocessModuleSource } = await import('../worker/module-preprocess.js');
    // Shape of next-app-loader's generated-code template: the import(
    // inside the template literal is TEXT destined for webpack, not a
    // call site of THIS module.
    const src = [
      "const tpl = `page: [() => import(/* webpackMode: \"eager\" */ ${JSON.stringify(p)}), '']`;",
      "const s = \"await import('x')\";",
      "async function go(p) { return import(p); }",
      "module.exports = { tpl, s, go };",
    ].join('\n');
    const out = preprocessModuleSource(src).source;
    // The template/string contents keep their literal `import(` text:
    expect(out).toContain('() => import(/* webpackMode:');
    expect(out).toContain('await import(\'x\')');
    // The REAL call site is rewritten:
    expect(out).toMatch(/return __wc_dynimp\(p\)/);
  });
});
