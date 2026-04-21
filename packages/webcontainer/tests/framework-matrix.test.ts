/**
 * Framework-matrix transform regression tests.
 *
 * For each framework in /tmp/framework-fixtures, feeds critical
 * source files through the full runtime transform pipeline
 * (AST + regex passes + CJS wrapper) and asserts the output parses
 * under acorn. This catches transform regressions in seconds
 * instead of the minutes a browser-based end-to-end boot takes.
 *
 * To populate fixtures, run (outside the container):
 *   mkdir -p /tmp/framework-fixtures/<name>
 *   cd /tmp/framework-fixtures/<name>
 *   cp demo/<name>-test.zip content
 *   npm install
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform';
import * as acorn from 'acorn';

const FIXTURES = '/tmp/framework-fixtures';

function applyRuntimeTransforms(source: string): string {
  let clean = source;
  if (clean.startsWith('#!')) {
    const nl = clean.indexOf('\n');
    clean = nl === -1 ? '' : clean.slice(nl);
  }
  clean = clean.replace(
    /\bimport\s*\(\s*(['"`])(.*?)\1\s*\)/g,
    `(globalThis.__wc_importESM ? globalThis.__wc_importESM($1$2$1, __dirname) : Promise.resolve().then(() => require($1$2$1)))`
  );
  if (/\bimport\s*\(/.test(clean)) {
    clean =
      'const __wc_dynimp = (s) => globalThis.__wc_importESM ? globalThis.__wc_importESM(s, __dirname) : import(s);\n' +
      clean.replace(/\bimport\s*\(/g, '__wc_dynimp(');
  }
  clean = clean.replace(/\bimport\.meta\.url\b/g, `'file://' + __filename`);
  if (clean.length < 100_000) {
    clean = transformESMtoCJSViaAst(clean);
  }
  clean = clean.replace(
    /(^|[\n;])([ \t]*)(const|let|var)(\s+)(module|require|exports|__filename|__dirname)(\s*=)/g,
    (_m, boundary, ws, kw, sp, name, eq) =>
      `${boundary}${ws}${kw}${sp}__wc_redecl_${name}${eq}`
  );
  return clean;
}

function wrapCjs(src: string): string {
  return `(function(exports, require, module, __filename, __dirname, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate) {\n${src}\n})`;
}

function assertParses(raw: string, name: string): void {
  const transformed = applyRuntimeTransforms(raw);
  const wrapped = wrapCjs(transformed);
  try {
    acorn.parse(wrapped, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
    });
  } catch (e: any) {
    const pos = e.pos ?? 0;
    const ctx = wrapped.slice(Math.max(0, pos - 80), pos + 80);
    throw new Error(
      `${name}: ${e.message}\n  at line ${e.loc?.line}:${e.loc?.column}\n  context: …${ctx}…`
    );
  }
}

/** Critical files per framework. Each should transform + parse cleanly. */
const TARGETS: Array<{ fx: string; relPaths: string[] }> = [
  {
    fx: 'sveltekit',
    relPaths: [
      'node_modules/@sveltejs/kit/src/core/env.js',
      'node_modules/vite/dist/node/cli.js',
    ],
  },
  {
    fx: 'vite-react',
    relPaths: [
      'node_modules/vite/bin/vite.js',
      'node_modules/vite/dist/node/cli.js',
    ],
  },
  {
    fx: 'qwik',
    relPaths: [
      'node_modules/@builder.io/qwik/optimizer.mjs',
      'node_modules/vite/bin/vite.js',
    ],
  },
];

for (const { fx, relPaths } of TARGETS) {
  describe(`framework: ${fx}`, () => {
    for (const rel of relPaths) {
      const abs = `${FIXTURES}/${fx}/${rel}`;
      const exists = existsSync(abs);
      (exists ? it : it.skip)(rel, () => {
        const src = readFileSync(abs, 'utf8');
        assertParses(src, rel);
      });
    }
  });
}
