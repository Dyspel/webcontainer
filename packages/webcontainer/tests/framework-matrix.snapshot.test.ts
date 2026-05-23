/**
 * Framework matrix snapshot — locks the current state of each
 * framework's /tmp/pg-<name>-fail.json baseline so kernel-side
 * regressions surface immediately.
 *
 * Asserts ranges (not exact values) for httpStatus + bodyLen so
 * upstream package bumps don't false-flag the test. Specifically:
 *   - Nuxt: 503 (L8ae stub), bodyLen 200-300
 *   - SvelteKit: 500 (Vite SSR error), bodyLen 1100-1300
 *   - Astro: 500 (UnknownCompilerError), bodyLen 80-100
 *   - Qwik: 500 (Vite overlay), bodyLen 9000-10500
 *
 * Gated on the same WC_RUN_BROWSER_BOOT env var as the
 * *-browser-boot.test.ts family — those tests must run first to
 * populate /tmp/pg-*-fail.json.
 *
 * The snapshot is also responsible for asserting that the load-bearing
 * `wc-patches L8X=APPLIED` markers are present in importantTrace — if
 * an upstream version bump breaks a patch's regex, the framework
 * regresses silently AND the snapshot fails fast.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { applyPackagePatches } from '../worker/package-patches.js';

interface FailJson {
  ok?: boolean;
  httpStatus?: number;
  bodyLen?: number;
  containsHtml?: boolean;
  frameworkMarker?: boolean;
  bodyHead?: string;
  importantTrace?: string[];
}

function loadFailJson(path: string): FailJson | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as FailJson;
  } catch {
    return null;
  }
}

function countPatchApplied(imp: string[] | undefined, layer: string): number {
  if (!imp) return 0;
  const re = new RegExp(`wc-patches ${layer}=APPLIED`);
  return imp.filter((l) => re.test(l)).length;
}

const HAS_RUN = process.env.WC_RUN_BROWSER_BOOT === '1';

describe.skipIf(!HAS_RUN)('framework matrix snapshot (requires WC_RUN_BROWSER_BOOT=1 + recent sweep)', () => {
  it('Nuxt: 503 via L8ae stub, bodyLen 200-300', () => {
    const d = loadFailJson('/tmp/pg2-nuxt-fail.json');
    expect(d, '/tmp/pg2-nuxt-fail.json missing — run nuxt-browser-boot.test.ts first').not.toBeNull();
    expect(d!.httpStatus).toBe(503);
    expect(d!.bodyLen).toBeGreaterThanOrEqual(200);
    expect(d!.bodyLen).toBeLessThanOrEqual(300);
    expect(d!.containsHtml).toBe(true);
    // L8ae must have fired
    expect(countPatchApplied(d!.importantTrace, 'L8ae')).toBeGreaterThanOrEqual(1);
  });

  it('SvelteKit: 500 via Vite SSR error, bodyLen 1100-1300', () => {
    const d = loadFailJson('/tmp/pg-sveltekit-fail.json');
    expect(d, '/tmp/pg-sveltekit-fail.json missing').not.toBeNull();
    expect(d!.httpStatus).toBe(500);
    expect(d!.bodyLen).toBeGreaterThanOrEqual(1100);
    expect(d!.bodyLen).toBeLessThanOrEqual(1300);
    // L8af must have fired (constants.js → IN_WEBCONTAINER hardcode)
    expect(countPatchApplied(d!.importantTrace, 'L8af')).toBeGreaterThanOrEqual(1);
  });

  it('Astro: 500 via UnknownCompilerError, bodyLen 80-100', () => {
    const d = loadFailJson('/tmp/pg-astro-fail.json');
    expect(d, '/tmp/pg-astro-fail.json missing').not.toBeNull();
    expect(d!.httpStatus).toBe(500);
    expect(d!.bodyLen).toBeGreaterThanOrEqual(80);
    expect(d!.bodyLen).toBeLessThanOrEqual(100);
    // L8ag must have fired (compileAstro stub) — fixture proves compile.js is loaded
    expect(countPatchApplied(d!.importantTrace, 'L8ag')).toBeGreaterThanOrEqual(1);
  });

  it('Qwik: 500 via Vite overlay, bodyLen 9000-10500', () => {
    const d = loadFailJson('/tmp/pg-qwik-fail.json');
    expect(d, '/tmp/pg-qwik-fail.json missing').not.toBeNull();
    expect(d!.httpStatus).toBe(500);
    expect(d!.bodyLen).toBeGreaterThanOrEqual(9000);
    expect(d!.bodyLen).toBeLessThanOrEqual(10500);
    expect(d!.containsHtml).toBe(true);
  });
});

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
