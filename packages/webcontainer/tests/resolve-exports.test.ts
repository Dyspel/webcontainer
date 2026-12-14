/**
 * Unit test for the kernel's exports-map subpath walker.
 *
 * Mocks vue's package.json layout (verified against the real
 * `demo/reference/vite-vue-ts-test.zip` fixture this session) and asserts that
 * `import 'vue/compiler-sfc'` lands on the .browser.mjs file. This is
 * the resolver hop that unblocks `@vitejs/plugin-vue`.
 *
 * Reduced: no kernel boot, no rpc, just a `read(path) -> string` fake.
 */
import { describe, it, expect } from 'vitest';
import { resolveBareSubpathViaExports } from '../worker/builtins/resolve-exports.js';

// Subset of vue@3.5.x's real package.json `exports`. Keep this aligned
// with the actual fixture; if you bump the vue pin, regenerate this from
// `cat /tmp/vue-ts-regen/node_modules/vue/package.json | jq .exports`.
const VUE_PKG_JSON = JSON.stringify({
  name: 'vue',
  version: '3.5.12',
  exports: {
    '.': {
      import: {
        types: './dist/vue.d.mts',
        node: './index.mjs',
        default: './dist/vue.runtime.esm-bundler.js',
      },
      require: {
        types: './dist/vue.d.ts',
        node: { default: './index.js' },
        default: './index.js',
      },
    },
    './server-renderer': {
      import: { default: './server-renderer/index.mjs' },
      require: { default: './server-renderer/index.js' },
    },
    './compiler-sfc': {
      import: {
        types: './compiler-sfc/index.d.mts',
        browser: './compiler-sfc/index.browser.mjs',
        default: './compiler-sfc/index.mjs',
      },
      require: {
        types: './compiler-sfc/index.d.ts',
        default: './compiler-sfc/index.js',
      },
    },
  },
});

function makeRead(files: Record<string, string>) {
  return (p: string) => {
    if (p in files) return files[p];
    throw new Error('ENOENT: ' + p);
  };
}

describe('resolveBareSubpathViaExports', () => {
  it('resolves vue/compiler-sfc to its browser ESM build', () => {
    const read = makeRead({
      '/home/project/node_modules/vue/package.json': VUE_PKG_JSON,
    });
    const got = resolveBareSubpathViaExports(
      'vue/compiler-sfc',
      '/home/project/node_modules/@vitejs/plugin-vue/dist',
      read,
    );
    expect(got).toBe(
      '/home/project/node_modules/vue/compiler-sfc/index.browser.mjs',
    );
  });

  it('walks up to find a hoisted node_modules', () => {
    const read = makeRead({
      // Hoisted at the workspace root, not next to the importer
      '/repo/node_modules/vue/package.json': VUE_PKG_JSON,
    });
    const got = resolveBareSubpathViaExports(
      'vue/compiler-sfc',
      '/repo/apps/web/src/components',
      read,
    );
    expect(got).toBe('/repo/node_modules/vue/compiler-sfc/index.browser.mjs');
  });

  it('returns null for unknown subpath', () => {
    const read = makeRead({
      '/p/node_modules/vue/package.json': VUE_PKG_JSON,
    });
    const got = resolveBareSubpathViaExports('vue/no-such-subpath', '/p/src', read);
    expect(got).toBeNull();
  });

  it('returns null for the bare package when no `browser` condition exists in `.`', () => {
    // vue's `.` entry has node + import + require + types but no `browser`.
    // We defer to the main resolver in that case.
    const read = makeRead({
      '/p/node_modules/vue/package.json': VUE_PKG_JSON,
    });
    const got = resolveBareSubpathViaExports('vue', '/p/src', read);
    expect(got).toBeNull();
  });

  it('overrides the bare package `.` entry when a `browser` condition exists', () => {
    // @vue/compiler-sfc's exports add a `browser` condition to its `.`
    // entry — exactly the signal that "this package has a browser-
    // specific build, prefer it." Without this override the Rust
    // resolver picks the `node` build and drags in postcss/magic-string
    // chains that won't evaluate in WebContainer.
    const read = makeRead({
      '/p/node_modules/@vue/compiler-sfc/package.json': JSON.stringify({
        exports: {
          '.': {
            node: './dist/cjs.js',
            import: { browser: './dist/esm-browser.mjs', default: './dist/esm.mjs' },
          },
        },
      }),
    });
    const got = resolveBareSubpathViaExports('@vue/compiler-sfc', '/p/src', read);
    expect(got).toBe('/p/node_modules/@vue/compiler-sfc/dist/esm-browser.mjs');
  });

  it('returns null for relative / absolute / # specifiers', () => {
    const read = makeRead({});
    expect(resolveBareSubpathViaExports('./foo', '/x', read)).toBeNull();
    expect(resolveBareSubpathViaExports('/abs', '/x', read)).toBeNull();
    expect(resolveBareSubpathViaExports('#imp', '/x', read)).toBeNull();
  });

  it('handles scoped packages: @scope/name/sub', () => {
    const read = makeRead({
      '/p/node_modules/@vue/runtime-core/package.json': JSON.stringify({
        exports: {
          './error': {
            import: { browser: './dist/error-browser.mjs', default: './dist/error.mjs' },
          },
        },
      }),
    });
    const got = resolveBareSubpathViaExports(
      '@vue/runtime-core/error',
      '/p/src',
      read,
    );
    expect(got).toBe('/p/node_modules/@vue/runtime-core/dist/error-browser.mjs');
  });

  it('falls back to `default` when `browser` and `import` are absent', () => {
    const read = makeRead({
      '/p/node_modules/foo/package.json': JSON.stringify({
        exports: { './sub': { default: './dist/sub.cjs' } },
      }),
    });
    const got = resolveBareSubpathViaExports('foo/sub', '/p/src', read);
    expect(got).toBe('/p/node_modules/foo/dist/sub.cjs');
  });

  it('handles fallback-array shape (Node spec extension)', () => {
    const read = makeRead({
      '/p/node_modules/foo/package.json': JSON.stringify({
        exports: { './sub': ['./first.js', { import: './second.mjs' }] },
      }),
    });
    const got = resolveBareSubpathViaExports('foo/sub', '/p/src', read);
    expect(got).toBe('/p/node_modules/foo/first.js');
  });

  it('returns null when no package.json is reachable along the parent chain', () => {
    const read = makeRead({});
    const got = resolveBareSubpathViaExports('vue/compiler-sfc', '/x/y/z', read);
    expect(got).toBeNull();
  });

  // Regression for the npm-flat layout: importer lives inside
  // `node_modules/@vitejs/plugin-vue/dist`, dependency `vue/` is hoisted at
  // the workspace root. The walker must step past `/node_modules` segments
  // rather than asking for `<dir>/node_modules/node_modules/vue/package.json`
  // (which never exists).
  it('finds a hoisted dep when importer lives inside another node_modules pkg', () => {
    const read = makeRead({
      '/home/project/node_modules/vue/package.json': VUE_PKG_JSON,
    });
    const got = resolveBareSubpathViaExports(
      'vue/compiler-sfc',
      '/home/project/node_modules/@vitejs/plugin-vue/dist',
      read,
    );
    expect(got).toBe('/home/project/node_modules/vue/compiler-sfc/index.browser.mjs');
  });
});
