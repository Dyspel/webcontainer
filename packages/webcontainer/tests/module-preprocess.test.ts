import { describe, it, expect } from 'vitest';
import { preprocessModuleSource } from '../worker/module-preprocess.js';

describe('preprocessModuleSource: shebang', () => {
  it('strips a #! shebang line', () => {
    const out = preprocessModuleSource('#!/usr/bin/env node\nconst x = 1;\n');
    expect(out.source).not.toContain('#!');
    expect(out.source).toContain('const x = 1;');
  });

  it('handles a shebang with no trailing source', () => {
    const out = preprocessModuleSource('#!/usr/bin/env node');
    expect(out.source).toBe('');
  });
});

describe('preprocessModuleSource: dynamic import rewrites', () => {
  it('rewrites import("literal") to __wc_importESM', () => {
    const out = preprocessModuleSource('const x = import("./foo.js");');
    expect(out.source).toContain('globalThis.__wc_importESM');
    expect(out.source).toContain('"./foo.js"');
    // The original `import(` should be gone (the rewrite expands it
    // to a ternary). The ternary's reject-fallback uses require(),
    // which is OK — we just want the bare `import(` form gone.
    expect(out.source).not.toContain('import("./foo.js")');
    // Sanity: no double-rewrite that would inject __wc_dynimp
    expect(out.source).not.toContain('__wc_dynimp');
  });

  it('injects __wc_dynimp helper for non-literal import()', () => {
    // pathToFileURL(...).href is the canonical Vite case
    const out = preprocessModuleSource('await import(pathToFileURL(name).href);');
    expect(out.source).toContain('__wc_dynimp');
    expect(out.source).not.toContain('await import(');
  });
});

describe('preprocessModuleSource: small-ESM export rewrites (AST since B14 fix)', () => {
  // These sources used to hit the legacy regex (textual
  // `Object.assign(module.exports,{...})` output). Since the B14 fix,
  // small parseable ESM goes through the AST pass — assert the SEMANTICS
  // (export lands on module.exports / exports, no `export` survives),
  // not the legacy textual form. The legacy regex remains reachable only
  // for parse-failure sources (covered below).
  it('rewrites named export {a, b}', () => {
    const out = preprocessModuleSource('const a=1; const b=2; export {a, b};');
    expect(out.astRan).toBe(true);
    expect(out.source).not.toMatch(/^\s*export\s/m);
    expect(out.source).toMatch(/exports/);
  });

  it('rewrites export {a as renamed}', () => {
    const out = preprocessModuleSource('const a=1; export {a as renamed};');
    expect(out.astRan).toBe(true);
    expect(out.source).not.toMatch(/^\s*export\s/m);
    expect(out.source).toContain('renamed');
  });

  it('rewrites export default <ident>', () => {
    const out = preprocessModuleSource('const x={}; export default x;');
    expect(out.astRan).toBe(true);
    expect(out.source).not.toMatch(/^\s*export\s/m);
    // AST default-export lands on exports.default / module.exports
    expect(out.source).toMatch(/exports\.default|module\.exports/);
  });

  it('does NOT touch sources already AST-marked', () => {
    // The presence of the AST marker means an upstream pass already
    // rewrote — we must NOT run the regex again, since it would corrupt
    // template literals containing `export {…}` strings.
    const tmpl = '/* __wc_ast_marker__ */ const s = `export { x }`;';
    const out = preprocessModuleSource(tmpl);
    expect(out.astRan).toBe(true);
    // Template literal preserved verbatim
    expect(out.source).toContain('`export { x }`');
  });
});

describe('preprocessModuleSource: wrapper-param shadow renames', () => {
  it('renames top-level `var module = require(\'module\')`', () => {
    const out = preprocessModuleSource("var module = require('module');\n");
    expect(out.source).toMatch(/var\s+__wc_redecl_module\s*=/);
  });

  it('renames top-level const exports = …', () => {
    const out = preprocessModuleSource('const exports = {};\n');
    expect(out.source).toMatch(/const\s+__wc_redecl_exports\s*=/);
  });

  it('does NOT rename indented (function-body) declarations', () => {
    const src = 'function f() {\n  const module = 1;\n  return module;\n}\n';
    const out = preprocessModuleSource(src);
    expect(out.source).toContain('  const module = 1;');
    expect(out.source).not.toContain('__wc_redecl_module');
  });
});

describe('preprocessModuleSource: node:timers destructure strip', () => {
  it('strips top-level wrapper-param destructure', () => {
    const src = "const { setTimeout, clearTimeout } = require('node:timers');\n";
    const out = preprocessModuleSource(src);
    expect(out.source).not.toContain('require(\'node:timers\')');
    expect(out.source).toContain('redecl-destructure stripped');
  });

  it('does NOT strip a destructure with non-wrapper names', () => {
    // `setHooks` isn't a wrapper param → must NOT be stripped
    const src = "const { setHooks } = require('node:timers');\n";
    const out = preprocessModuleSource(src);
    expect(out.source).toContain('setHooks');
    expect(out.source).toContain('node:timers');
  });
});

describe('preprocessModuleSource: AST gating', () => {
  it('runs AST when source is large + looks ESM', () => {
    // Force the AST path with a 60KB ESM-shaped source
    const padding = '// comment\n'.repeat(6000);
    const src = `import { x } from './a.js';\n${padding}export const y = x;\n`;
    const out = preprocessModuleSource(src);
    expect(out.astRan).toBe(true);
    // AST output uses module.exports / Object.defineProperty patterns
    expect(out.source).toMatch(/module\.exports|exports\.|Object\.defineProperty/);
  });

  it('runs AST on small ESM source too (B14: regex path cannot rewrite import declarations)', () => {
    // Previously small ESM skipped the AST pass and `export const` /
    // top-level `import` reached eval untransformed. The size gate was a
    // perf guard only — small ESM now goes through the AST pass with a
    // legacy-pipeline fallback on parse failure.
    const out = preprocessModuleSource('export const x = 1;');
    expect(out.astRan).toBe(true);
    expect(out.source).not.toMatch(/^\s*export\s/m);
  });

  it('B14 shape: small ESM file with static imports has NO import statements left', () => {
    // Mirrors @sveltejs/kit src/core/postbuild/analyse.js (8 KB, static
    // node: imports + dynamic import) — the file that killed the whole
    // SvelteKit production build with "Cannot use import statement
    // outside a module".
    const src = [
      "/** @import { RemoteChunk } from 'types' */",
      "import { join } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "import { validate_server_exports } from '../../utils/exports.js';",
      'const entry = await import(pathToFileURL(join("a", "b")).href);',
      'export function analyse({ manifest_path }) { return validate_server_exports(entry, manifest_path); }',
      'export default analyse;',
    ].join('\n');
    const out = preprocessModuleSource(src);
    expect(out.astRan).toBe(true);
    // No top-level import DECLARATION may survive (V8 would throw
    // "Cannot use import statement outside a module" in the CJS wrapper).
    expect(out.source).not.toMatch(/^\s*import\s+[{\w*]/m);
    // The dynamic import is routed through the ESM bridge.
    expect(out.source).toMatch(/__wc_importESM|__wcimp_/);
  });

  it('small non-ESM source with a parse error still falls back to the legacy pipeline', () => {
    // Unparseable + ESM-looking: the AST attempt must not turn a
    // previously-tolerated source into a hard preprocess failure.
    const src = 'import { x } from "./a.js";\nthis is not valid javascript %%%';
    const out = preprocessModuleSource(src);
    expect(out.astRan).toBe(false); // fell back
    expect(out.source).toContain('%%%'); // untouched tail survives
  });
});

/*
 * P13c — the redecl rename must respect scope.
 *
 * `esm-ast-transform.ts` renames top-level redeclarations of the CJS wrapper
 * parameters (`module`, `exports`, `require`, …) to `__wc_redecl_<name>` so a
 * `const` redeclaration is not a SyntaxError, then rewrites downstream
 * references to the new name. That rewrite is a whole-AST walk with no scope
 * tracking: it skips declarator ids, member `.property` names, object keys and
 * function NAMES — but not function PARAMETERS, and not nested re-declarations.
 *
 * MEASURED 2026-07-31: Remix's production build fails with
 *   TypeError: [commonjs--resolver] __wc_redecl_exports.push is not a function
 * which is what an inner `exports` array being redirected to an outer renamed
 * object looks like. Rollup's own output is full of
 * `__commonJS({ "path": (exports, module) => … })` wrappers, so the parameter
 * case is not hypothetical.
 *
 * CRITICAL: each case must contain ESM syntax (`export {}`). `preprocessModuleSource`
 * only runs the ESM AST transform for modules that look like ESM; without it the
 * whole redecl pass is skipped and these assertions pass VACUOUSLY. The first
 * version of these tests omitted it and went green while the bug was live —
 * a passing test that exercised nothing.
 *
 * These lock the scoping rule. They FAIL until the walk stops descending where
 * the name is re-bound.
 */
describe('preprocessModuleSource: redecl rename respects scope', () => {
  it('does NOT rename a function PARAMETER that shadows a renamed top-level name', () => {
    const out = preprocessModuleSource(
      'const exports = {};\n'
      + 'function wrap(exports) { exports.push(1); return exports; }\n'
      + 'export {};\n',
    );
    // The top-level declaration is renamed — that part is correct.
    expect(out.source).toMatch(/const\s+__wc_redecl_exports\s*=/);
    // The parameter and its uses are a DIFFERENT binding and must be untouched.
    expect(out.source).toContain('function wrap(exports)');
    expect(out.source).toContain('exports.push(1)');
    expect(out.source).not.toContain('__wc_redecl_exports.push');
  });

  it('does NOT rename an arrow PARAMETER that shadows a renamed top-level name', () => {
    const out = preprocessModuleSource(
      'const exports = {};\n'
      + 'const w = (exports, module) => exports.push(2);\n'
      + 'export {};\n',
    );
    expect(out.source).toContain('(exports, module) => exports.push(2)');
    expect(out.source).not.toContain('__wc_redecl_exports.push');
  });

  it('does NOT rename a nested re-declaration that shadows the renamed name', () => {
    const out = preprocessModuleSource(
      'const exports = {};\n'
      + 'function f() { const exports = []; exports.push(3); return exports; }\n'
      + 'export {};\n',
    );
    expect(out.source).toContain('const exports = []');
    expect(out.source).toContain('exports.push(3)');
    expect(out.source).not.toContain('__wc_redecl_exports.push');
  });
});
