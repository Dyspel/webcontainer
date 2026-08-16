/**
 * P27d — `export { x }` must bind the MODULE-LEVEL `x`, not a same-named
 * declaration nested inside a function.
 *
 * Found via sveltekit build-serve (P27d). adapter-node's generated
 * `handler.js` declares `const handler` twice: once inside a helper
 * (`const handler = serve(path.join(dir, 'prerendered'))`, line 1239) and once
 * at module scope (line 1366), then ends with `export { handler };`.
 *
 * In-container, `import { handler } from './handler.js'` arrived **undefined**,
 * so `polka().use(handler)` fell through polka's `typeof base === 'function'`
 * branch into the mount-path branch and called trouter's `parse(undefined)`:
 *
 *   TypeError: Cannot read properties of undefined (reading 'split')
 *
 * Differential (2026-08-16, binyu@server): real Node builds AND serves the
 * identical adapter-node output — 200, 1003 bytes, carrying `__sveltekit_…`
 * and `data-sveltekit-preload-data`. So this is ours, not the adapter's.
 */
import { describe, it, expect } from 'vitest';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform.js';

/** Evaluate transformed CJS and hand back its module.exports. */
function evalCJS(source: string): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', source)(
    module, module.exports, () => ({}),
  );
  return module.exports;
}

describe('P27d — export binding resolution vs. function-scoped shadows', () => {
  it('exports the module-level binding, not the one nested in a function', () => {
    const out = transformESMtoCJSViaAst(`
function serve_prerendered(dir) {
  const handler = () => 'INNER';
  return handler;
}
const handler = () => 'OUTER';
export { handler };
`);
    const ns = evalCJS(out);
    expect(typeof ns.handler, `handler must be exported as a function, got ${typeof ns.handler}`).toBe('function');
    expect((ns.handler as () => string)()).toBe('OUTER');
  });

  it('exports a module-level const declared AFTER a nested same-named const', () => {
    // The exact adapter-node ordering: the nested declaration appears first in
    // source order, the module-level one much later, export last.
    const out = transformESMtoCJSViaAst(`
function a() { const v = 1; return v; }
function b() { const v = 2; return v; }
const v = { real: true };
export { v };
`);
    const ns = evalCJS(out);
    expect(ns.v).toEqual({ real: true });
  });
});
