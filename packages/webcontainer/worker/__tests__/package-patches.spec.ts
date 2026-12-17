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

  it('every entry carries a stable id + an upstream issue id (PG-x / L8xx / Pnn)', () => {
    for (const patch of PATCHES) {
      expect(typeof patch.id).toBe('string');
      expect(patch.id.length).toBeGreaterThan(0);
      // The rule is "every patch names the bug it works around". PG-x and
      // L8xx are the two original schemes; phase ids (P29d, P33b, …) are the
      // third and are just as traceable — each has a docs/repros/<id>-*.md
      // entry. Accepting them beats borrowing an unrelated L8 number to
      // satisfy a regex, which would name the wrong bug.
      expect(
        patch.issue,
        `patch ${patch.id}: issue must reference PG-x, L8xx, or a phase id (P33b)`,
      ).toMatch(/(PG-|L8|P\d+[a-z]?)/);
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

  it('no longer registers L8an — the SSR-error stub is deleted (P9b)', () => {
    // L8an turned Astro SSR errors into 200s carrying an astro-island marker,
    // so the gated row asserted the mask instead of a render. All seven
    // framework rows pass without it; rows now also reject stub signatures.
    expect(findById('L8an'), 'L8an must NOT be registered').toBeUndefined();
  });

  it('no longer registers L8ae — the nuxt dev fake-page stub is deleted', () => {
    // L8ae answered every nuxi dev request with hard-coded "Starting Nuxt..."
    // HTML carrying data-nuxt, so the nuxt dev rows asserted the stub instead
    // of a render. nuxt dev's real state is in the capability matrix.
    expect(findById('L8ae'), 'L8ae must NOT be registered').toBeUndefined();
  });

  it('PG3-next-reloadMatchers stays retired (A/B-proven dead code, 1c73416)', () => {
    const p = findById('PG3-next-reloadMatchers');
    expect(p, 'PG3-next-reloadMatchers was retired — re-registering it needs a new A/B run').toBeUndefined();
  });
});

describe('applyPackagePatches driver', () => {
  it('returns source unchanged when no patch matches the filePath', () => {
    const src = '// totally unrelated\nconst noop = () => 1;\nexport { noop };\n';
    const out = applyPackagePatches('/home/project/node_modules/unrelated-pkg/index.js', src);
    expect(out).toBe(src);
  });
});

describe('P33c-emnapi-browser-main', () => {
  const patch = PATCHES.find((p) => p.id === 'P33c-emnapi-browser-main')!;
  // Verbatim from @emnapi/core 1.10.0 (emnapi-core.cjs.js) and
  // 2.0.0-alpha.3 (plugins/threadsafe-function.js, emnapi-core.js).
  const v1 = "var isBrowserMain = typeof window !== 'undefined' && typeof document !== 'undefined' && !ENVIRONMENT_IS_NODE;";
  const v2 = "const isBrowserMain = typeof window !== 'undefined' && typeof document !== 'undefined' && !emscripten_runtime.ENVIRONMENT_IS_NODE;";
  const v2ret = "return (typeof window !== 'undefined' && typeof document !== 'undefined' && !ENVIRONMENT_IS_NODE) ? 1 : 0;";

  it('matches @emnapi/core dist files only', () => {
    const m = patch.match as RegExp;
    expect(m.test('/home/project/node_modules/@emnapi/core/dist/emnapi-core.cjs.js')).toBe(true);
    expect(m.test('/home/project/node_modules/@emnapi/core/dist/plugins/async-work.js')).toBe(true);
    expect(m.test('/home/project/node_modules/@emnapi/runtime/dist/emnapi.cjs.js')).toBe(false);
  });

  it('rewrites every detection site in both emnapi generations', () => {
    for (const src of [v1, v2, v2ret, `${v1}\n${v1}`]) {
      const out = patch.apply(src);
      expect(out).not.toContain('ENVIRONMENT_IS_NODE');
      expect(out).toContain('__wcCannotBlock');
    }
  });

  it('answers "cannot block" = false on a thread that can block (Node main)', () => {
    const g = globalThis as { __wcCannotBlock?: boolean };
    delete g.__wcCannotBlock;
    const out = patch.apply(v1.replace('var ', 'globalThis.__probe = ').replace('isBrowserMain = ', ''));
    // eslint-disable-next-line no-new-func
    new Function(out)();
    expect((globalThis as { __probe?: boolean }).__probe).toBe(false);
    delete g.__wcCannotBlock;
  });
});

describe('P33b-wasi-async-instantiate', () => {
  const patch = PATCHES.find((p) => p.id === 'P33b-wasi-async-instantiate')!;
  const call = '({instance: __napiInstance, module: __wasiModule, napiModule: __napiModule} = __emnapiInstantiateNapiModuleSync(__wasmFile, {}));';

  // rolldown 1.2.5's loader takes the runtime from @napi-rs/wasm-runtime and
  // ends without a semicolon; 1.5.1's bundles the runtime (require_runtime)
  // and ends with one plus per-export copies. Both must instantiate through
  // the async counterpart from the same module and keep module.exports.
  for (const [label, head, tail] of [
    ['1.2.5 shape',
      "const {\n  emnapiAsyncWorkPlugin: __emnapiAsyncWorkPlugin,\n  instantiateNapiModuleSync: __emnapiInstantiateNapiModuleSync,\n} = require('@napi-rs/wasm-runtime')\n",
      'module.exports = __napiModule.exports\n'],
    ['1.5.1 shape',
      'const { emnapiAsyncWorkPlugin: __emnapiAsyncWorkPlugin, instantiateNapiModuleSync: __emnapiInstantiateNapiModuleSync } = require_runtime();\n',
      'module.exports = __napiModule.exports;\nmodule.exports.minify = __napiModule.exports.minify;\n'],
  ] as const) {
    it(`rewrites the instantiate call and keeps the exports object: ${label}`, () => {
      const out = patch.apply(`${head}${call}\n${tail}`);
      expect(out).toContain('instantiateNapiModule: __wcInstantiateNapiModuleAsync');
      expect(out).toContain('await __wcInstantiateNapiModuleAsync(__wasmFile');
      expect(out).not.toContain("require('@napi-rs/wasm-runtime').instantiateNapiModule");
      expect(out).not.toMatch(/^module\.exports = /m);
      expect(out).toMatch(/^Object\.assign\(module\.exports, __napiModule\.exports\);?$/m);
      // The patched destructure must still parse (one more key in it).
      const patchedHead = out.slice(0, out.indexOf('({instance'));
      // eslint-disable-next-line no-new-func
      expect(() => new Function('require', 'require_runtime', patchedHead)).not.toThrow();
    });
  }
});
