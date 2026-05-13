/**
 * Sibling of the column-0 redecl-stripper fix (4791dbb): top-level
 * destructuring assignments collide with wrapper params too.
 *
 *   const { setTimeout, clearTimeout } = require('node:timers');
 *
 * lives at the top of undici's snapshot-recorder. The wrapper-param
 * stripper missed it because it only checked `id.type === 'Identifier'`.
 * Result: SyntaxError "Identifier 'setTimeout' has already been
 * declared" during module eval — every framework that pulls undici
 * (Nuxt, Qwik via Vite's fetch path, h3) fails to boot.
 */
import { describe, it, expect } from 'vitest';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform.js';
import * as acorn from 'acorn';

function parses(src: string): boolean {
  const wrapped = `(function(exports, require, module, __filename, __dirname, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate) {\n${src}\n})`;
  try {
    acorn.parse(wrapped, { ecmaVersion: 'latest', sourceType: 'script' });
    return true;
  } catch {
    return false;
  }
}

describe('redecl-destructure stripper', () => {
  it("strips `const { setTimeout, clearTimeout } = require('node:timers')`", () => {
    const src = `const { setTimeout, clearTimeout } = require('node:timers');\nconst x = setTimeout;`;
    const out = transformESMtoCJSViaAst(src);
    expect(parses(out)).toBe(true);
  });

  it("preserves destructuring that DOES introduce new names", () => {
    const src = `const { foo, bar } = require('./other');\nconst x = foo + bar;`;
    const out = transformESMtoCJSViaAst(src);
    expect(out).toContain('foo');
    expect(out).toContain('bar');
    expect(parses(out)).toBe(true);
  });

  it("preserves mixed destructuring with non-collision names", () => {
    // If ANY destructured name doesn't collide, leave the whole decl in
    // place — stripping would lose the un-collided binding. The wrapper
    // param then re-binds setTimeout, which is fine because the local
    // const is in a child scope (the CJS wrapper IIFE).
    const src = `const { setTimeout, customName } = require('./other');\nconst x = customName;`;
    const out = transformESMtoCJSViaAst(src);
    expect(out).toContain('customName');
  });

  it("survives the actual undici snapshot-recorder header", () => {
    const src = `'use strict'
const { writeFile, readFile, mkdir } = require('node:fs/promises')
const { dirname, resolve } = require('node:path')
const { setTimeout, clearTimeout } = require('node:timers')
module.exports = { writeFile, setTimeout };`;
    const out = transformESMtoCJSViaAst(src);
    expect(parses(out)).toBe(true);
  });
});
