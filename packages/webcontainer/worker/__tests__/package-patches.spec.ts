/**
 * Shape spec for the PATCHES registry exported from
 * `worker/package-patches.ts`. Companion to
 * `tests/package-patches.test.ts` which tests semantic behavior; this
 * file tests structural contract — every entry imported via PATCHES
 * has shape { id, issue, match: RegExp|Function, apply: Function }.
 *
 * Asserted contract (Swimlane C / node 98e93303):
 *  - `PATCHES` is a non-empty array
 *  - Every entry's `match` is RegExp OR Function
 *  - Every entry's `apply` is Function and pure-string-typed
 *  - Every entry carries an upstream issue id (PG-x / L8xx) inline,
 *    satisfying the anti-cheat comment rule (header §4)
 *  - `applyPackagePatches` is a no-op for files no patch matches
 */
import { describe, it, expect } from 'vitest';
import { PATCHES, applyPackagePatches, type PackagePatch } from '../package-patches';

describe('package-patches PATCHES registry', () => {
  it('exports a non-empty array of patches', () => {
    expect(Array.isArray(PATCHES)).toBe(true);
    expect(PATCHES.length).toBeGreaterThan(0);
  });

  it('every entry has shape { match: RegExp|Function, apply: Function }', () => {
    for (const patch of PATCHES) {
      const isRegExp = patch.match instanceof RegExp;
      const isFunction = typeof patch.match === 'function';
      expect(
        isRegExp || isFunction,
        `patch ${patch.id}: match must be RegExp or Function (got ${typeof patch.match})`,
      ).toBe(true);
      expect(
        typeof patch.apply,
        `patch ${patch.id}: apply must be Function`,
      ).toBe('function');
      expect(patch.apply.length, `patch ${patch.id}: apply must take 1 arg (source)`).toBe(1);
    }
  });

  it('every entry carries a stable id + an upstream issue id (PG-x / L8xx)', () => {
    for (const patch of PATCHES) {
      expect(typeof patch.id).toBe('string');
      expect(patch.id.length).toBeGreaterThan(0);
      expect(
        patch.issue,
        `patch ${patch.id}: issue must reference PG-x or L8xx`,
      ).toMatch(/(PG-|L8)/);
    }
  });

  it('ids are unique across the registry', () => {
    const ids = PATCHES.map((p) => p.id);
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(dupes, `duplicate patch ids: ${dupes.join(', ')}`).toEqual([]);
  });

  it('apply is a pure source-string transformer (returns string for any string input)', () => {
    for (const patch of PATCHES) {
      const out = patch.apply('// unrelated content\nconst x = 1;\n');
      expect(typeof out, `patch ${patch.id}: apply did not return a string`).toBe('string');
    }
  });
});

describe('package-patches L8an/L8ao + Next.js dev-bundler matcher reload', () => {
  function findById(id: string): PackagePatch | undefined {
    return PATCHES.find((p) => p.id === id);
  }

  it('exposes L8an (Astro response.js handle500Response)', () => {
    const p = findById('L8an');
    expect(p, 'L8an must be a registered patch').toBeDefined();
    expect(p!.match instanceof RegExp).toBe(true);
    expect((p!.match as RegExp).test('/home/project/node_modules/astro/dist/vite-plugin-astro-server/response.js')).toBe(true);
  });

  it('exposes L8ae carrying the L8ao framework-attributed-HTML marker', () => {
    const p = findById('L8ae');
    expect(p, 'L8ae must be a registered patch').toBeDefined();
    expect(p!.issue).toMatch(/L8ao/);
  });

  it('exposes PG3-next-reloadMatchers (Next.js dev-bundler matcher reload)', () => {
    const p = findById('PG3-next-reloadMatchers');
    expect(p, 'PG3-next-reloadMatchers must be a registered patch').toBeDefined();
    expect(p!.match instanceof RegExp).toBe(true);
    expect((p!.match as RegExp).test('/home/project/node_modules/next/dist/server/lib/router-utils/setup-dev-bundler.js')).toBe(true);
  });
});

describe('applyPackagePatches driver', () => {
  it('returns source unchanged when no patch matches the filePath', () => {
    const src = '// totally unrelated\nconst noop = () => 1;\nexport { noop };\n';
    const out = applyPackagePatches('/home/project/node_modules/unrelated-pkg/index.js', src);
    expect(out).toBe(src);
  });
});
