/**
 * P27d — does the ESM→CJS transform rewrite an imported binding referenced
 * under `typeof`?
 *
 * This exists to check the INSTRUMENT before trusting it. A bisect probe
 * reported `typeof handler === 'undefined'` for `import { handler } from
 * './handler.js'`. But `typeof` on an *unrewritten, undeclared* identifier
 * also yields "undefined" — without throwing — so that reading is only
 * evidence if `typeof` references are rewritten like any other.
 *
 * Four of nuxt's eight refuted HMR mechanisms were the instrument being the
 * artifact. Check first.
 */
import { describe, it, expect } from 'vitest';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform.js';

describe('P27d — imported-binding references under typeof', () => {
  it('rewrites a plain call reference', () => {
    const out = transformESMtoCJSViaAst("import { handler } from './h.js';\nuse(handler);");
    expect(out).toMatch(/use\(__wcimp_\d+\.handler\)/);
  });

  it('rewrites a reference under typeof', () => {
    const out = transformESMtoCJSViaAst("import { handler } from './h.js';\nconsole.log(typeof handler);");
    expect(out, `typeof reference left unrewritten:\n${out}`).toMatch(/typeof __wcimp_\d+\.handler/);
  });

  it('rewrites an aliased reference under typeof', () => {
    const out = transformESMtoCJSViaAst("import { handler as h } from './h.js';\nconsole.log(typeof h);");
    expect(out, `aliased typeof reference left unrewritten:\n${out}`).toMatch(/typeof __wcimp_\d+\.handler/);
  });
});
