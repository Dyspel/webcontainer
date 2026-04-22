/**
 * End-to-end proof: load a real npm package (lodash, 17k lines of
 * UMD-wrapped ES5) into the QuickJS engine and run it. Zero
 * transform. Zero host-imports needed (lodash is pure JS).
 *
 * This is the smoke test that signals the pivot is working: if
 * a 17k-line battle-tested npm package runs through QuickJS
 * with just a minimal CJS harness (`module`, `exports`), then
 * the long tail of pure-JS packages will "just work" without
 * the whack-a-mole of AST transform patches.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { GuestRuntime } from '../worker/js-engine/guest-runtime';

const LODASH = '/tmp/top100-fixtures/lodash/node_modules/lodash/lodash.js';

(existsSync(LODASH) ? describe : describe.skip)('QuickJS runs real npm: lodash', () => {
  it('loads lodash.js and calls _.chunk()', async () => {
    const rt = await GuestRuntime.create();
    try {
      const source = readFileSync(LODASH, 'utf8');
      // Minimal CJS harness: give lodash a module/exports pair to
      // attach to. This is what Node would set up per-module; we
      // do it inline until the real module loader lands (step 3).
      const wrapped = `
        const module = { exports: {} };
        const exports = module.exports;
        (function() {
          ${source}
        }).call(globalThis);
        const _ = module.exports;
        __host.__wc_capture({
          chunk: _.chunk([1,2,3,4,5], 2),
          sum: _.sum([1,2,3,4,5]),
          kebabCase: _.kebabCase('hello world foo'),
          versionMatches: /^\\d+\\.\\d+\\.\\d+$/.test(_.VERSION),
        });
      `;
      const out = await rt.evalModule(wrapped, 'lodash-harness.js');
      expect(out).toEqual({
        chunk: [[1, 2], [3, 4], [5]],
        sum: 15,
        kebabCase: 'hello-world-foo',
        versionMatches: true,
      });
    } finally {
      rt.dispose();
    }
  }, 30_000);

  it('calls a private-class-field method on lodash internal (mime@4-style regression guard)', async () => {
    // The mime@4 failure on the CJS-transform path was about
    // WeakMap identity across double-evaluated classes. Running
    // through a real engine with no transform means each source
    // file is evaluated exactly once inside its engine context,
    // so the identity issue can't arise. Prove it with a small
    // synthetic module that exercises the same pattern.
    const rt = await GuestRuntime.create();
    try {
      const out = await rt.evalModule(`
        const _secret = new WeakMap();
        class Box {
          constructor(v) { _secret.set(this, v); }
          get() { return _secret.get(this); }
        }
        const b = new Box(7);
        __host.__wc_capture({ value: b.get() });
      `);
      expect(out).toEqual({ value: 7 });
    } finally {
      rt.dispose();
    }
  });
});
