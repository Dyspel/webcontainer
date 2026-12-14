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
 *   cp demo/reference/<name>-test.zip content
 *   npm install
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { transformESMtoCJSViaAst, containsTopLevelAwait } from '../worker/esm-ast-transform';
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
  // No regex replacement of import.meta.url — the AST MetaProperty
  // handler covers it and, unlike regex, doesn't touch strings /
  // template literals. Keeping parity with runtime (node-runtime.ts).
  if (clean.length < 5_000_000) {
    clean = transformESMtoCJSViaAst(clean);
  }
  // TLA wrapping — mirrors node-runtime's hasTLA pass. Use AST-based
  // detection (not just column-0 regex) so TLA nested inside top-level
  // if/try/blocks is caught. The AST transform has already run above
  // and turned `import`/`export` into CJS, so we re-check on the
  // pre-transform source via `source` (not the `clean` post-transform).
  if (/\bawait\s/.test(source) && source.length < 5_000_000 && containsTopLevelAwait(source)) {
    clean = `module.exports.__asyncResult = (async () => {\n${clean}\n})();`;
  }
  // Mirrors node-runtime.ts:1093 — must be column-0 anchored so
  // function-body declarations don't get clobbered (see commit
  // adb7d48 for the Vite 504 incident).
  clean = clean.replace(
    /(^|[\n;])(const|let|var)(\s+)(module|require|exports|__filename|__dirname)(\s*=)/g,
    (_m, boundary, kw, sp, name, eq) =>
      `${boundary}${kw}${sp}__wc_redecl_${name}${eq}`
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

/** Walk a directory collecting files that match a predicate, up to `limit`. */
function walkFiles(
  dir: string,
  pred: (path: string) => boolean,
  limit = Infinity
): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const stack: string[] = [dir];
  while (stack.length && out.length < limit) {
    const cur = stack.pop()!;
    let entries: string[];
    try { entries = readdirSync(cur); } catch { continue; }
    for (const e of entries) {
      const p = join(cur, e);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) {
        if (e === '.git' || e === '.cache') continue;
        stack.push(p);
      } else if (pred(p)) {
        out.push(p);
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

/** Critical files per framework. Each should transform + parse cleanly. */
const TARGETS: Array<{ fx: string; relPaths: string[] }> = [
  {
    fx: 'sveltekit',
    relPaths: [
      'node_modules/@sveltejs/kit/src/core/env.js',
      'node_modules/@sveltejs/kit/src/core/utils.js',
      'node_modules/@sveltejs/kit/src/core/sync/sync.js',
      'node_modules/@sveltejs/kit/src/core/sync/create_manifest_data/index.js',
      'node_modules/@sveltejs/kit/src/core/sync/write_client_manifest.js',
      'node_modules/@sveltejs/kit/src/core/sync/write_root.js',
      'node_modules/@sveltejs/kit/src/exports/index.js',
      'node_modules/@sveltejs/kit/src/exports/vite/index.js',
      'node_modules/@sveltejs/kit/src/runtime/shared.js',
      'node_modules/@sveltejs/kit/src/runtime/pathname.js',
      'node_modules/vite/dist/node/cli.js',
    ],
  },
  {
    fx: 'vite-react',
    relPaths: [
      'node_modules/vite/bin/vite.js',
      'node_modules/vite/dist/node/cli.js',
      'node_modules/vite/dist/node/index.js',
      'node_modules/vite/dist/node/module-runner.js',
    ],
  },
  {
    fx: 'qwik',
    relPaths: [
      'node_modules/@builder.io/qwik/optimizer.mjs',
      'node_modules/@builder.io/qwik/core.mjs',
      'node_modules/@builder.io/qwik/core.prod.mjs',
      'node_modules/@builder.io/qwik/server.mjs',
      'node_modules/@builder.io/qwik-city/lib/index.qwik.mjs',
      'node_modules/@builder.io/qwik-city/lib/service-worker.mjs',
      'node_modules/vite/bin/vite.js',
    ],
  },
  {
    fx: 'astro',
    relPaths: [
      'node_modules/astro/dist/cli/index.js',
      'node_modules/astro/dist/core/build/index.js',
      'node_modules/astro/dist/core/config/config.js',
      'node_modules/astro/dist/core/app/index.js',
      'node_modules/astro/dist/runtime/server/index.js',
      'node_modules/astro/astro.js',
    ],
  },
  {
    fx: 'remix',
    relPaths: [
      'node_modules/@remix-run/dev/dist/cli.js',
      'node_modules/@remix-run/dev/dist/index.js',
      'node_modules/@remix-run/serve/dist/cli.js',
      'node_modules/@remix-run/node/dist/index.js',
      'node_modules/@remix-run/react/dist/index.js',
    ],
  },
  {
    fx: 'next',
    relPaths: [
      'node_modules/next/dist/cli/next-dev.js',
      'node_modules/next/dist/cli/next-build.js',
      'node_modules/next/dist/bin/next',
      'node_modules/next/dist/server/next.js',
      'node_modules/next/dist/server/lib/start-server.js',
    ],
  },
  {
    fx: 'nuxt',
    relPaths: [
      'node_modules/nuxt/dist/index.mjs',
      'node_modules/nuxt/bin/nuxt.mjs',
    ],
  },
];

/** Key npm packages whose dist/ folders should be walked per framework. */
const BROAD_SCAN: Record<string, string[]> = {
  sveltekit: [
    'node_modules/@sveltejs/kit/src',
    'node_modules/vite/dist/node',
    'node_modules/svelte/src/runtime',
    'node_modules/svelte/src/compiler',
    'node_modules/esbuild/lib',
    'node_modules/postcss',
  ],
  'vite-react': [
    'node_modules/vite/dist/node',
    'node_modules/@vitejs/plugin-react/dist',
    'node_modules/react-refresh',
    'node_modules/esbuild/lib',
  ],
  qwik: [
    'node_modules/@builder.io/qwik-city/lib',
    'node_modules/@builder.io/qwik/dist',
    'node_modules/vite/dist/node',
    'node_modules/esbuild/lib',
  ],
  astro: [
    'node_modules/astro/dist/cli',
    'node_modules/astro/dist/core',
    'node_modules/astro/dist/runtime',
    'node_modules/astro/dist/vite-plugin-astro',
    'node_modules/astro/dist/config',
    'node_modules/astro/dist/assets',
    'node_modules/astro/dist/content',
    'node_modules/vite/dist/node',
    'node_modules/rollup/dist',
  ],
  remix: [
    'node_modules/@remix-run/dev/dist',
    'node_modules/@remix-run/node/dist',
    'node_modules/@remix-run/react/dist',
    'node_modules/@remix-run/serve/dist',
    'node_modules/@remix-run/server-runtime/dist',
    'node_modules/@remix-run/router/dist',
    'node_modules/vite/dist/node',
  ],
  next: [
    'node_modules/next/dist/cli',
    'node_modules/next/dist/server/lib',
    'node_modules/next/dist/server/app-render',
    'node_modules/next/dist/build',
    'node_modules/next/dist/client',
    'node_modules/next/dist/shared',
  ],
  nuxt: [
    'node_modules/nuxt/dist',
    'node_modules/@nuxt/kit/dist',
    'node_modules/@nuxt/vite-builder/dist',
    'node_modules/@nuxt/schema/dist',
    'node_modules/h3/dist',
    'node_modules/nitropack/dist',
    'node_modules/unenv/runtime',
  ],
};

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

    // Glob-based: vite content-hashed chunks (names differ per install).
    const viteChunks = `${FIXTURES}/${fx}/node_modules/vite/dist/node/chunks`;
    if (existsSync(viteChunks)) {
      const files = walkFiles(viteChunks, (p) => /\/dep-.*\.js$/.test(p), 5);
      for (const f of files) {
        const rel = f.slice(`${FIXTURES}/${fx}/`.length);
        it(rel, () => assertParses(readFileSync(f, 'utf8'), rel));
      }
    }

    // Broad scan: every (js|mjs|cjs) file under the framework's key
    // directories, excluding pre-minified variants. Intentionally
    // unbounded — the whole suite still runs well under 15s and the
    // goal is to surface every transform regression, not cap the
    // test count for aesthetics.
    const dirs = BROAD_SCAN[fx] ?? [];
    for (const relDir of dirs) {
      const absDir = `${FIXTURES}/${fx}/${relDir}`;
      if (!existsSync(absDir)) continue;
      const files = walkFiles(
        absDir,
        (p) => /\.(js|mjs|cjs)$/.test(p) && !/\.(min|prod)\.(js|mjs|cjs)$/.test(p),
        Infinity,
      );
      for (const f of files) {
        const rel = f.slice(`${FIXTURES}/${fx}/`.length);
        it(`scan: ${rel}`, () => assertParses(readFileSync(f, 'utf8'), rel));
      }
    }
  });
}
