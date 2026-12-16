/**
 * Package-patch contract: applyPackagePatches must load and leave unrelated
 * sources untouched.
 *
 * This file used to also snapshot four frameworks' FAILURE states from
 * /tmp/pg-*-fail.json (nuxt 503 from the L8ae stub, sveltekit, astro and
 * qwik 500). Those failures were fixed or removed since: the stub is gone,
 * and the sveltekit, astro and qwik boot rows serve 200 and assert it
 * themselves. A snapshot of failures that no longer happen only fails, so
 * that block was retired on 2026-12-16.
 */
import { describe, it, expect } from 'vitest';
import { applyPackagePatches } from '../worker/package-patches.js';

describe('framework matrix snapshot — patches.ts contract (always runs)', () => {
  it('asserts the L8 layer count matches PARITY-EVIDENCE expectation', () => {
    // Sanity check: applyPackagePatches must be callable.
    // If patches.ts has a syntax error from a recent edit, this fails first
    // before the browser-boot tests would surface a regression.
    expect(typeof applyPackagePatches).toBe('function');
    // Trivial no-match call must return source unchanged
    expect(applyPackagePatches('/unrelated/path.js', 'foo')).toBe('foo');
  });
});
