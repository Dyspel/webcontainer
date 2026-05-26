/**
 * Advanced coverage for resolveBareSubpathViaExports:
 *   1. `*` pattern keys (`"./dist/*": "./dist/*.js"`).
 *   2. `development` / `production` condition keys (Vue + Svelte ship
 *      separate dev/prod builds keyed on these).
 *   3. Combinations — pattern key whose target is a conditional object,
 *      pattern target with `*` inside a conditional branch, etc.
 *
 * The function is pure (takes a `read` callback), so no kernel boot.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { resolveBareSubpathViaExports } from '../worker/builtins/resolve-exports.js';

function makeRead(files: Record<string, string>) {
  return (p: string) => {
    if (p in files) return files[p];
    throw new Error('ENOENT: ' + p);
  };
}

describe('resolveBareSubpathViaExports — pattern keys', () => {
  it('expands `*` for a plain-string pattern target', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: { './dist/*': './dist/*.js' },
      }),
    });
    const got = resolveBareSubpathViaExports('pkg/dist/foo', '/p/src', read);
    expect(got).toBe('/p/node_modules/pkg/dist/foo.js');
  });

  it('expands `*` inside a conditional-object target', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: {
          './dist/*': {
            import: './dist/*.mjs',
            require: './dist/*.cjs',
          },
        },
      }),
    });
    const got = resolveBareSubpathViaExports('pkg/dist/bar', '/p/src', read);
    // CJS-context: when no `browser` is present, `require` wins over
    // `import` so callers of `require('pkg/dist/bar')` get the CJS sibling
    // (otherwise the bridge default-wraps ESM and breaks
    // `var x = require(...); x(...)` consumers like @babel/runtime helpers).
    expect(got).toBe('/p/node_modules/pkg/dist/bar.cjs');
  });

  it('matches longest-prefix pattern when several apply (Node spec)', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: {
          './*': './generic/*.js',
          './dist/*': './dist/*.js', // more specific
        },
      }),
    });
    const got = resolveBareSubpathViaExports('pkg/dist/widget', '/p/src', read);
    expect(got).toBe('/p/node_modules/pkg/dist/widget.js');
  });

  it('captures multi-segment `*` (e.g. `nested/sub`)', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: { './dist/*': './out/*.js' },
      }),
    });
    const got = resolveBareSubpathViaExports('pkg/dist/nested/sub', '/p/src', read);
    expect(got).toBe('/p/node_modules/pkg/out/nested/sub.js');
  });

  it('returns null when no pattern matches and no exact key exists', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: { './dist/*': './dist/*.js' },
      }),
    });
    const got = resolveBareSubpathViaExports('pkg/other/foo', '/p/src', read);
    expect(got).toBeNull();
  });

  it('prefers an exact-key match over a pattern that would also match', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: {
          './dist/foo': './dist/foo-explicit.mjs',
          './dist/*': './dist/*.js',
        },
      }),
    });
    const got = resolveBareSubpathViaExports('pkg/dist/foo', '/p/src', read);
    expect(got).toBe('/p/node_modules/pkg/dist/foo-explicit.mjs');
  });
});

describe('resolveBareSubpathViaExports — development / production conditions', () => {
  const SVELTE_LIKE = JSON.stringify({
    exports: {
      './internal': {
        // browser sits outermost — matches the real Svelte layout we care
        // about (browser-safe build path) and exercises our `browser` >
        // `development` ordering.
        browser: {
          development: './src/internal/dev.js',
          production: './src/internal/prod.js',
          default: './src/internal/index.js',
        },
      },
    },
  });

  afterEach(() => {
    delete process.env.WC_RESOLVE_DEV;
    delete process.env.NODE_ENV;
  });

  it('picks `development` when options.dev is true', () => {
    const read = makeRead({
      '/p/node_modules/svelte/package.json': SVELTE_LIKE,
    });
    const got = resolveBareSubpathViaExports(
      'svelte/internal',
      '/p/src',
      read,
      { dev: true },
    );
    expect(got).toBe('/p/node_modules/svelte/src/internal/dev.js');
  });

  it('picks `production` when options.dev is false', () => {
    const read = makeRead({
      '/p/node_modules/svelte/package.json': SVELTE_LIKE,
    });
    const got = resolveBareSubpathViaExports(
      'svelte/internal',
      '/p/src',
      read,
      { dev: false },
    );
    expect(got).toBe('/p/node_modules/svelte/src/internal/prod.js');
  });

  it('honours WC_RESOLVE_DEV=1 when no explicit option is given', () => {
    process.env.WC_RESOLVE_DEV = '1';
    const read = makeRead({
      '/p/node_modules/svelte/package.json': SVELTE_LIKE,
    });
    const got = resolveBareSubpathViaExports(
      'svelte/internal',
      '/p/src',
      read,
    );
    expect(got).toBe('/p/node_modules/svelte/src/internal/dev.js');
  });

  it('honours NODE_ENV=development when no explicit option is given', () => {
    process.env.NODE_ENV = 'development';
    const read = makeRead({
      '/p/node_modules/svelte/package.json': SVELTE_LIKE,
    });
    const got = resolveBareSubpathViaExports(
      'svelte/internal',
      '/p/src',
      read,
    );
    expect(got).toBe('/p/node_modules/svelte/src/internal/dev.js');
  });

  it('falls through to `default` when the chosen dev/prod branch is absent', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: {
          './x': {
            browser: {
              development: './x.dev.js',
              default: './x.js',
            },
          },
        },
      }),
    });
    // Asking for prod; only `development` and `default` exist, so we
    // skip development and land on default.
    const got = resolveBareSubpathViaExports(
      'pkg/x',
      '/p/src',
      read,
      { dev: false },
    );
    expect(got).toBe('/p/node_modules/pkg/x.js');
  });
});

describe('resolveBareSubpathViaExports — pattern + condition combos', () => {
  afterEach(() => {
    delete process.env.WC_RESOLVE_DEV;
  });

  it('pattern key with browser+development+production branches', () => {
    const exports_ = {
      './runtime/*': {
        browser: {
          development: './runtime/*.dev.mjs',
          production: './runtime/*.prod.mjs',
          default: './runtime/*.mjs',
        },
        default: './runtime/*.js',
      },
    };
    const read = makeRead({
      '/p/node_modules/framework/package.json': JSON.stringify({ exports: exports_ }),
    });

    const dev = resolveBareSubpathViaExports(
      'framework/runtime/core',
      '/p/src',
      read,
      { dev: true },
    );
    expect(dev).toBe('/p/node_modules/framework/runtime/core.dev.mjs');

    const prod = resolveBareSubpathViaExports(
      'framework/runtime/core',
      '/p/src',
      read,
      { dev: false },
    );
    expect(prod).toBe('/p/node_modules/framework/runtime/core.prod.mjs');
  });

  it('pattern key + import/require split + scoped package', () => {
    const read = makeRead({
      '/p/node_modules/@scope/pkg/package.json': JSON.stringify({
        exports: {
          './lib/*': {
            import: './lib/*.mjs',
            require: './lib/*.cjs',
          },
        },
      }),
    });
    const got = resolveBareSubpathViaExports(
      '@scope/pkg/lib/util',
      '/p/src',
      read,
    );
    // CJS-context order: `require` wins when no `browser` condition exists.
    expect(got).toBe('/p/node_modules/@scope/pkg/lib/util.cjs');
  });
});

describe('resolveBareSubpathViaExports — CJS-context order (@babel/runtime regression)', () => {
  // Regression: 10+ mega-matrix packages crashed at require() time with
  // "_inheritsLoose is not a function" / "_defineProperty is not a function".
  // Root cause: @babel/runtime ships every helper twice — CJS at
  //   helpers/<name>.js  (module.exports = fn)
  // and ESM at
  //   helpers/esm/<name>.js (export default fn)
  // — keyed in the exports map as `{ node, import, default }`. The previous
  // condition order put `import` before `node`, so the walker picked the
  // ESM file; our CJS-from-ESM bridge then wrapped it as `{ default: fn }`,
  // and consumers (downshift, @keystone-ui/*, @antv/g*, worker-timers, …)
  // crashed on `var x = require('@babel/runtime/helpers/inheritsLoose'); x(t, o)`.
  // Fix: when no `browser` condition is present anywhere under the matched
  // entry, switch to a CJS-preferring order (`require > node > … > import`).
  // `browser`-shipping packages still get import-first so we recurse into
  // their `import: { browser: ... }` branches (vue/compiler-sfc and friends).
  it('picks `node` over `import` for @babel/runtime helper subpaths', () => {
    const read = makeRead({
      '/p/node_modules/@babel/runtime/package.json': JSON.stringify({
        exports: {
          './helpers/inheritsLoose': [
            {
              node: './helpers/inheritsLoose.js',
              import: './helpers/esm/inheritsLoose.js',
              default: './helpers/inheritsLoose.js',
            },
            './helpers/inheritsLoose.js',
          ],
        },
      }),
    });
    const got = resolveBareSubpathViaExports(
      '@babel/runtime/helpers/inheritsLoose',
      '/p/src',
      read,
    );
    expect(got).toBe('/p/node_modules/@babel/runtime/helpers/inheritsLoose.js');
  });

  it('picks `require` when both `import` and `require` are siblings (no browser)', () => {
    const read = makeRead({
      '/p/node_modules/pkg/package.json': JSON.stringify({
        exports: {
          './sub': { import: './sub.mjs', require: './sub.cjs' },
        },
      }),
    });
    const got = resolveBareSubpathViaExports('pkg/sub', '/p/src', read);
    expect(got).toBe('/p/node_modules/pkg/sub.cjs');
  });

  it('still prefers `browser` when it exists deep inside an `import` branch', () => {
    // vue/compiler-sfc shape: import: { browser: '...mjs' }. A naive CJS-
    // first order would pick `node` at the top level and miss the browser
    // build entirely. We detect any `browser` descendant and switch back
    // to import-first to find it.
    const read = makeRead({
      '/p/node_modules/vue/package.json': JSON.stringify({
        exports: {
          './compiler-sfc': {
            node: './compiler-sfc/index.js',
            import: { browser: './compiler-sfc/index.browser.mjs', default: './compiler-sfc/index.mjs' },
          },
        },
      }),
    });
    const got = resolveBareSubpathViaExports('vue/compiler-sfc', '/p/src', read);
    expect(got).toBe('/p/node_modules/vue/compiler-sfc/index.browser.mjs');
  });
});
