/**
 * P30a — top-level awaits are reported to the loader.
 *
 * The loader's wait-graph closed the non-cyclic TLA case, but a cycle running
 * through a module's own top-level `await` stayed invisible — the graph only
 * held edges awaitDeps creates (docs/repros/P29d-loader-graph-blind-spot.md).
 * maybeWrapTLA's wrapper now rewrites top-level `await X` to
 * `await __wcTA((X))`, forwarding to the loader's `__wcTlaAwait`, and tags the
 * module's own `__asyncResult` via `__wcTlaStart`.
 *
 * These rows drive prepareModuleSource output with helper stubs, pinning:
 * top-level awaits report; function-body awaits do not; helpers absent means
 * plain passthrough (the transform-only consumers must not break).
 */
import { describe, it, expect } from 'vitest';
import { prepareModuleSource } from '../worker/module-source-prep.js';

function evalWrapped(
  src: string,
  helpers?: { tlaAwait?: (id: string, v: unknown) => unknown; tlaStart?: (id: string, p: unknown) => unknown },
): { exports: Record<string, unknown> } {
  const module = { exports: {} as Record<string, unknown> };
  // eslint-disable-next-line no-new-func
  new Function(
    'module', 'exports', 'require', '__filename', '__wcTlaStart', '__wcTlaAwait', src,
  )(module, module.exports, () => ({}), '/proj/m.mjs', helpers?.tlaStart, helpers?.tlaAwait);
  return module;
}

describe('P30a — await instrumentation', () => {
  it('reports a top-level await to the loader, with the module id', async () => {
    const seen: Array<{ id: string; v: unknown }> = [];
    const prep = prepareModuleSource("export const x = 1;\nawait Promise.resolve('tick');\n");
    expect(prep.wrappedTLA).toBe(true);
    const m = evalWrapped(prep.source, { tlaAwait: (id, v) => { seen.push({ id, v }); return v; } });
    await m.exports.__asyncResult;
    expect(seen).toHaveLength(1);
    expect(seen[0].id).toBe('/proj/m.mjs');
    expect(typeof (seen[0].v as Promise<unknown>).then).toBe('function');
  });

  it('does NOT report awaits inside functions', async () => {
    const seen: unknown[] = [];
    const prep = prepareModuleSource(
      "async function f() { return await Promise.resolve(1); }\nexport const p = f();\nawait p;\n",
    );
    const m = evalWrapped(prep.source, { tlaAwait: (_id, v) => { seen.push(v); return v; } });
    await m.exports.__asyncResult;
    // Only the top-level `await p`, never f's internal await.
    expect(seen).toHaveLength(1);
  });

  it('tags the module __asyncResult via __wcTlaStart', async () => {
    let tagged: unknown = null;
    const prep = prepareModuleSource("await Promise.resolve();\nexport const done = true;\n");
    const m = evalWrapped(prep.source, { tlaStart: (id, p) => { tagged = { id, p }; return p; } });
    expect((tagged as { id: string }).id).toBe('/proj/m.mjs');
    expect((tagged as { p: unknown }).p).toBe(m.exports.__asyncResult);
    await m.exports.__asyncResult;
    expect(m.exports.done).toBe(true);
  });

  it('degrades to identity when the helpers are absent', async () => {
    const prep = prepareModuleSource("await Promise.resolve();\nexport const ok = 'still-loads';\n");
    const m = evalWrapped(prep.source); // no helpers at all
    await m.exports.__asyncResult;
    expect(m.exports.ok).toBe('still-loads');
  });
});
