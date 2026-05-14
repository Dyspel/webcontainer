import { describe, it, expect } from 'vitest';
import { prepareModuleSource } from '../worker/module-source-prep.js';

describe('prepareModuleSource: shebang', () => {
  it('strips a #! shebang line', () => {
    const out = prepareModuleSource('#!/usr/bin/env node\nconst x = 1;\n');
    expect(out.source).not.toContain('#!');
    expect(out.source).toContain('const x = 1;');
  });

  it('preserves line numbers by inserting a newline', () => {
    const out = prepareModuleSource('#!/usr/bin/env node\nconst x = 1;');
    // The shebang line is replaced by a blank line — `const x` is now on
    // line 2, matching the original source position.
    expect(out.source.split('\n')[1]).toContain('const x');
  });
});

describe('prepareModuleSource: ESM AST rewrite', () => {
  it('rewrites ESM source and stamps the AST marker', () => {
    const out = prepareModuleSource('import { x } from "./a.js";\nexport const y = x;\n');
    expect(out.source).toContain('__wc_ast_marker');
    // AST output uses CJS shapes
    expect(out.source).toMatch(/module\.exports|Object\.defineProperty|exports\./);
  });

  it('does NOT rewrite plain CJS source', () => {
    const cjs = 'const x = require("a"); module.exports = x;';
    const out = prepareModuleSource(cjs);
    // No AST marker means the rewrite was skipped (CJS shape).
    expect(out.source).not.toContain('__wc_ast_marker');
  });
});

describe('prepareModuleSource: TLA wrap', () => {
  it('wraps source that uses top-level await', () => {
    const out = prepareModuleSource('const x = await Promise.resolve(1);\n');
    expect(out.wrappedTLA).toBe(true);
    expect(out.source).toContain('module.exports.__asyncResult');
    expect(out.source).toContain('async () =>');
  });

  it('does NOT wrap source where await is only inside async functions', () => {
    const inAsyncFn = 'async function f() { const x = await fetch("/"); }\nconst y = 1;\n';
    const out = prepareModuleSource(inAsyncFn);
    expect(out.wrappedTLA).toBe(false);
  });

  it('does NOT wrap source with no await at all', () => {
    const out = prepareModuleSource('const x = 1;\n');
    expect(out.wrappedTLA).toBe(false);
  });
});
