import { describe, it, expect } from 'vitest';
import { looksLikeESM, transformESMtoCJS } from '../worker/esm-transform.js';

describe('looksLikeESM', () => {
  it('detects import statements', () => {
    expect(looksLikeESM("import foo from 'bar'")).toBe(true);
    expect(looksLikeESM("import { a } from 'b'")).toBe(true);
    expect(looksLikeESM("import 'side-effect'")).toBe(true);
  });

  it('detects export statements', () => {
    expect(looksLikeESM('export default 42')).toBe(true);
    expect(looksLikeESM('export const x = 1')).toBe(true);
    expect(looksLikeESM('export { a, b }')).toBe(true);
  });

  it('returns false for plain CJS', () => {
    expect(looksLikeESM("const x = require('foo')")).toBe(false);
    expect(looksLikeESM('module.exports = {}')).toBe(false);
  });

  it('returns false for import/export in strings', () => {
    // This is a known false positive — the regex doesn't parse strings.
    // Accepted tradeoff: the transform is safe on CJS code.
    expect(looksLikeESM('const s = "import foo"')).toBe(false);
  });
});

describe('transformESMtoCJS', () => {
  it('transforms default import', () => {
    const result = transformESMtoCJS("import React from 'react';");
    expect(result).toContain("require('react')");
    expect(result).toContain('__esModule');
    expect(result).not.toContain('import');
  });

  it('transforms named imports', () => {
    const result = transformESMtoCJS("import { useState, useEffect } from 'react';");
    expect(result).toContain("const { useState, useEffect } = require('react')");
  });

  it('transforms named import with alias', () => {
    const result = transformESMtoCJS("import { foo as bar } from 'baz';");
    expect(result).toContain('foo: bar');
    expect(result).toContain("require('baz')");
  });

  it('transforms namespace import', () => {
    const result = transformESMtoCJS("import * as path from 'path';");
    expect(result).toContain("const path = require('path')");
  });

  it('transforms bare import', () => {
    const result = transformESMtoCJS("import './polyfill';");
    expect(result).toContain("require('./polyfill')");
  });

  it('transforms export default', () => {
    const result = transformESMtoCJS('export default { name: "test" };');
    expect(result).toContain('exports.default =');
    expect(result).toContain('__esModule');
  });

  it('transforms export named declarations', () => {
    const result = transformESMtoCJS('export const foo = 42;');
    expect(result).toContain('const foo = 42');
    expect(result).toContain('exports.foo = foo');
  });

  it('transforms export function', () => {
    const result = transformESMtoCJS('export function greet(name) { return "hi " + name; }');
    expect(result).toContain('function greet');
    expect(result).not.toContain('export function');
    expect(result).toContain('exports.greet = greet');
  });

  it('transforms export class', () => {
    const result = transformESMtoCJS('export class MyClass {}');
    expect(result).toContain('class MyClass');
    expect(result).not.toContain('export class');
    expect(result).toContain('exports.MyClass = MyClass');
  });

  it('transforms export { a, b }', () => {
    const result = transformESMtoCJS('export { foo, bar };');
    expect(result).toContain("'foo'");
    expect(result).toContain("'bar'");
  });

  it('transforms export with alias', () => {
    const result = transformESMtoCJS('export { internal as public };');
    expect(result).toContain("'public'");
    expect(result).toContain('internal');
  });

  it('preserves non-ESM lines unchanged', () => {
    const source = `const x = 1;
import foo from 'bar';
console.log(x);`;
    const result = transformESMtoCJS(source);
    expect(result).toContain('const x = 1;');
    expect(result).toContain('console.log(x);');
    expect(result).toContain("require('bar')");
  });

  it('sets __esModule flag when exports are present', () => {
    const result = transformESMtoCJS('export const a = 1;');
    expect(result).toContain('exports.__esModule = true');
  });

  it('handles mixed imports and exports', () => {
    const source = `import { join } from 'path';
export const fullPath = join('/a', 'b');
export default fullPath;`;
    const result = transformESMtoCJS(source);
    expect(result).toContain("require('path')");
    expect(result).toContain('exports.fullPath = fullPath');
    expect(result).toContain('exports.default =');
  });
});

import { transformBundleImports } from '../worker/esm-bundle-transform.js';

describe('transformBundleImports — patterns Vite uses in its dist', () => {
  it('handles mixed default + named imports', () => {
    // This is the exact pattern from vite/dist/node/chunks/config.js:6:
    //   import fs, { existsSync, promises, readFileSync } from "node:fs";
    const src = 'import fs, { existsSync, promises, readFileSync } from "node:fs";';
    const out = transformBundleImports(src);
    // Expect no surviving `import` keyword that could make eval throw
    // "Cannot use import statement outside a module".
    expect(out).not.toMatch(/\bimport\s+[\w*{]/);
    // Expect the default and named destructurings both to be accessible
    // after the transform — behavior identical to Node's ESM interop.
    expect(out).toContain('require("node:fs")');
    expect(out).toContain('fs');
    expect(out).toContain('existsSync');
    expect(out).toContain('promises');
    expect(out).toContain('readFileSync');
  });

  it('handles mixed import with aliases', () => {
    const src = 'import path, { basename as b, dirname as d } from "node:path";';
    const out = transformBundleImports(src);
    expect(out).not.toMatch(/\bimport\s+[\w*{]/);
    expect(out).toContain('require("node:path")');
    // Aliased bindings should land as local names `b` and `d`.
    expect(out).toMatch(/\bb\b/);
    expect(out).toMatch(/\bd\b/);
  });

  it('handles export * from re-exports', () => {
    const src = 'export * from "./inner.js";';
    const out = transformBundleImports(src);
    expect(out).not.toMatch(/\bexport\b/);
    expect(out).toContain('require("./inner.js")');
  });

  it('handles export { a, b as c } from re-exports', () => {
    const src = 'export { a, b as c } from "./inner.js";';
    const out = transformBundleImports(src);
    expect(out).not.toMatch(/\bexport\s+\{/);
    expect(out).toContain('require("./inner.js")');
  });
});

describe('transformBundleImports — import.meta', () => {
  it('rewrites bare import.meta so eval does not throw', () => {
    const src = `
      const u = import.meta.url;
      const h = import.meta.hot;
      const e = import.meta.env;
      const m = import.meta;
      if (import.meta) doSomething();
    `;
    const out = transformBundleImports(src);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });
});

describe('transformBundleImports — regex-vs-division heuristic', () => {
  it('treats `/` after `return` keyword as a regex, not division', () => {
    const src = `
      function get() {
        return /(?:[^\\s'"\`]+?)/gm;
      }
      try { x = import.meta.url; } catch {}
    `;
    const out = transformBundleImports(src);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });

  it('recognises /regex/ after keywords return/typeof/throw/void/delete/in/of/instanceof/new/yield/await', () => {
    const keywords = ['return', 'typeof', 'throw', 'void', 'delete', 'in', 'of', 'instanceof', 'new', 'yield', 'await'];
    for (const kw of keywords) {
      const src = `function f() { ${kw} /'"/.test(x); import.meta.url; }`;
      const out = transformBundleImports(src);
      expect(out, `failed for keyword ${kw}`).not.toMatch(/\bimport\.meta\b/);
    }
  });
});

describe('transformBundleImports — regex char-class tracking', () => {
  it('does not close regex on / inside [^/]', () => {
    // Vite's deepImportRE: /^([^@][^/]*)\/|^(@[^/]+\/[^/]+)\//
    // Previously our scanner saw the first `/` inside `[^/]` and
    // thought the regex had closed there, which corrupted the next
    // thousand characters into imaginary strings and caused
    // import.meta to survive throughout the file.
    const src = `
      const re = /^([^@][^/]*)\\/|^(@[^/]+\\/[^/]+)\\//;
      const u = import.meta.url;
    `;
    const out = transformBundleImports(src);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });

  it('handles multiple / inside character classes', () => {
    const src = `
      const a = /[/]/g;
      const b = /[[\\]]/;
      const c = /[^/\\\\]+/;
      const m = import.meta;
    `;
    const out = transformBundleImports(src);
    expect(out).not.toMatch(/\bimport\.meta\b/);
  });
});
