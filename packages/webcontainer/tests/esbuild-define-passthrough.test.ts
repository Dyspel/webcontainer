/**
 * P26b — the passthrough transform must honour `define`.
 *
 * Vite implements its `define:` config through esbuild's transform. When
 * esbuild-wasm is unreachable (browser-mode init needs host-served
 * /node_modules URLs, and it is also simply slow to warm), the stub falls
 * back to `passthroughTransform`, which returned the input VERBATIM —
 * silently dropping every substitution.
 *
 * Measured consequence (P26b, docs/repros/P18b): nuxt's built output kept
 * three bare defines, all in the Vite-built chunks and none in nitro's own —
 *     __NUXT_ASYNC_CONTEXT__ @ chunks/build/server.mjs
 *     __NUXT_VERSION__       @ chunks/build/server.mjs
 * — and the server 500'd every SSR request with
 * `ReferenceError: __NUXT_ASYNC_CONTEXT__ is not defined`, while the same
 * fixture built under real Node has ZERO bare defines (P24a differential).
 *
 * A pass-through that silently drops a requested substitution is worse than
 * one that refuses: the output looks fine and fails at runtime.
 */
import { describe, it, expect } from 'vitest';
import { createEsbuildModule } from '../worker/builtins/esbuild-stub.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const esbuild = createEsbuildModule() as any;

describe('P26b — passthrough transform honours define', () => {
  it('substitutes a bare identifier define', async () => {
    const r = await esbuild.transform('if (__NUXT_ASYNC_CONTEXT__) { go(); }', {
      loader: 'js',
      define: { __NUXT_ASYNC_CONTEXT__: 'false' },
    });
    expect(r.code).toContain('if (false)');
    expect(r.code).not.toContain('__NUXT_ASYNC_CONTEXT__');
  });

  it('substitutes multiple defines and leaves other code intact', async () => {
    const r = await esbuild.transform('const v = __NUXT_VERSION__; const m = __MODE__; keep(v, m);', {
      loader: 'js',
      define: { __NUXT_VERSION__: '"3.14.0"', __MODE__: '"prod"' },
    });
    expect(r.code).toContain('"3.14.0"');
    expect(r.code).toContain('"prod"');
    expect(r.code).toContain('keep(v, m)');
  });

  it('does not substitute inside a longer identifier', async () => {
    // `__NUXT_DATA__` is a real script-tag id in nuxt's renderer output and
    // must survive; a naive substring replace would corrupt it.
    const r = await esbuild.transform('const a = __NUXT_DATA__X; const b = Y__NUXT_DATA__;', {
      loader: 'js',
      define: { __NUXT_DATA__: 'null' },
    });
    expect(r.code).toContain('__NUXT_DATA__X');
    expect(r.code).toContain('Y__NUXT_DATA__');
  });

  it('is a no-op when no define is supplied', async () => {
    const src = 'const untouched = __NUXT_ASYNC_CONTEXT__;';
    const r = await esbuild.transform(src, { loader: 'js' });
    expect(r.code).toContain('__NUXT_ASYNC_CONTEXT__');
  });
});
