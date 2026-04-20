/**
 * Tests for the acorn-based ESM → CJS transform.
 */

import { describe, it, expect } from 'vitest';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform.js';

function parsesAsCJS(source) {
  // eslint-disable-next-line no-new, no-new-func
  new Function(source);
}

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
    expect(out).toContain('exports.x');
  });

  it('rewrites export function', () => {
    const out = transformESMtoCJSViaAst('export function f() { return 1; }');
    parsesAsCJS(out);
    expect(out).toContain('exports.f');
  });

  it('rewrites export class', () => {
    const out = transformESMtoCJSViaAst('export class C {}');
    parsesAsCJS(out);
    expect(out).toContain('exports.C');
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
});
