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

describe('preprocessModuleSource: legacy export regex', () => {
  it('rewrites named export {a, b}', () => {
    const out = preprocessModuleSource('const a=1; const b=2; export {a, b};');
    expect(out.source).toContain('Object.assign(module.exports,');
  });

  it('rewrites export {a as renamed}', () => {
    const out = preprocessModuleSource('const a=1; export {a as renamed};');
    expect(out.source).toContain('renamed:a');
  });

  it('rewrites export default <ident>', () => {
    const out = preprocessModuleSource('const x={}; export default x;');
    expect(out.source).toContain('module.exports=x;');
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

  it('does NOT run AST on small ESM source (regex path is enough)', () => {
    const out = preprocessModuleSource('export const x = 1;');
    expect(out.astRan).toBe(false);
  });
});
