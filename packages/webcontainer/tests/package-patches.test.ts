/**
 * Regression coverage for worker/package-patches.ts.
 *
 * Each test loads a verbatim source sample (extracted from the actual
 * fixture via `unzip -p`) for one L8X patch target, runs it through
 * applyPackagePatches(), and asserts the patch APPLIED (source differs
 * from input + contains the patch marker).
 *
 * If an upstream package version bumps and the regex matcher drifts,
 * the patch silently goes to NO-MATCH in the framework browser-boot
 * trace — but the human only notices when they run the sweep. These
 * tests fail fast at unit-test time.
 *
 * Patches without test coverage here (L8w napi-rs probe — file isn't
 * loaded; L8ac vite-node preConnect — file isn't loaded; L8af-v1
 * dev/index.js — file isn't loaded via patches; L8ah qwik
 * ssrDevMiddleware — file isn't loaded) are documented in
 * docs/PARITY-EVIDENCE.md but not asserted here because they're
 * preventive infrastructure for code paths that don't currently
 * route through our patches.
 */
import { describe, it, expect } from 'vitest';
import { applyPackagePatches } from '../worker/package-patches.js';
import { looksLikeESM, transformESMtoCJS } from '../worker/esm-transform.js';

describe('L8m globby checkCwdOption no-op', () => {
  it('replaces the body of checkCwdOption with a no-op for nitropack scanDir tolerance', () => {
    const src = `import path from "node:path";\n\nconst checkCwdOption = (cwd, fsImplementation = fs) => {\n\tif (!cwd || !fsImplementation.statSync) {\n\t\treturn;\n\t}\n\n\tlet stats;\n\ttry {\n\t\tstats = fsImplementation.statSync(cwd);\n\t} catch {\n\t\treturn;\n\t}\n\n\tif (!stats.isDirectory()) {\n\t\tthrow new Error(\`The cwd option must be a path to an existing directory\`);\n\t}\n};\n`;
    const out = applyPackagePatches('/home/project/node_modules/globby/index.js', src);
    expect(out).not.toBe(src);
    expect(out).toContain('PG-2 L8m');
  });
});

describe('L8n nitropack scanDir tolerates ENOENT', () => {
  it('extends the ENOTDIR catch to ENOTDIR || ENOENT', () => {
    const src = `  }).catch((error) => {\n    if (error?.code === "ENOTDIR") {\n      nitro.logger.warn(\n        \`Ignoring \\\`\${join$1(dir, name)}\\\`. It must be a directory.\`\n      );\n      return [];\n    }\n    throw error;\n  });\n`;
    const out = applyPackagePatches('/home/project/node_modules/nitropack/dist/core/index.mjs', src);
    expect(out).not.toBe(src);
    expect(out).toContain('error?.code === "ENOTDIR" || error?.code === "ENOENT"');
  });
});

describe('L8s SvelteKit build-time identifier substitution', () => {
  it('substitutes __SVELTEKIT_PATHS_BASE__ + siblings in paths/internal/server.js', () => {
    const src = `export let base = __SVELTEKIT_PATHS_BASE__;\nexport let assets = __SVELTEKIT_PATHS_ASSETS__ || base;\nexport const app_dir = __SVELTEKIT_APP_DIR__;\nexport const relative = __SVELTEKIT_PATHS_RELATIVE__;\n`;
    const out = applyPackagePatches(
      '/home/project/node_modules/@sveltejs/kit/src/runtime/app/paths/internal/server.js',
      src,
    );
    expect(out).not.toBe(src);
    expect(out).not.toContain('__SVELTEKIT_PATHS_BASE__');
    expect(out).not.toContain('__SVELTEKIT_PATHS_ASSETS__');
    expect(out).not.toContain('__SVELTEKIT_APP_DIR__');
    expect(out).not.toContain('__SVELTEKIT_PATHS_RELATIVE__');
    // Defaults that match Vite config.define for dev mode
    expect(out).toContain('""'); // PATHS_BASE
    expect(out).toContain('"_app"'); // APP_DIR
  });

  it('substitutes __SVELTEKIT_SERVER_TRACING_ENABLED__ in telemetry/otel.js', () => {
    const src = `export let otel = null;\n\nif (__SVELTEKIT_SERVER_TRACING_ENABLED__) {\n  otel = import('@opentelemetry/api');\n}\n`;
    const out = applyPackagePatches(
      '/home/project/node_modules/@sveltejs/kit/src/runtime/telemetry/otel.js',
      src,
    );
    expect(out).not.toBe(src);
    expect(out).not.toContain('__SVELTEKIT_SERVER_TRACING_ENABLED__');
    expect(out).toContain('false');
  });
});

describe('L8u citty runMain swallows ENOENT-for-/server', () => {
  it('guards process.exit(1) with an ENOENT-string check', () => {
    const src = `\t} catch (error) {\n\t\tif (error instanceof CLIError) {\n\t\t\tawait showUsage$1(...await resolveSubCommand(cmd, rawArgs));\n\t\t\tconsole.error(error.message);\n\t\t} else console.error(error, "\\n");\n\t\tprocess.exit(1);\n\t}\n`;
    const out = applyPackagePatches('/home/project/node_modules/citty/dist/index.mjs', src);
    expect(out).not.toBe(src);
    expect(out).toContain('PG-2 L8u');
    expect(out).toContain('ENOENT.*stat');
  });
});

describe('L8y nuxt-cli handler: no stub page', () => {
  it('times out the init wait and falls through to nuxt\'s own loading screen (no stub HTML)', () => {
    const src = `\t\tthis.handler = async (req, res) => {\n\t\t\tif (this.#loadingError) {\n\t\t\t\trenderError(req, res, this.#loadingError);\n\t\t\t\treturn;\n\t\t\t}\n\t\t\tawait _initPromise;\n\t\t\tif (this.#handler) this.#handler(req, res);\n\t\t\telse this.#renderLoadingScreen(req, res);\n\t\t};\n`;
    const out = applyPackagePatches('/home/project/node_modules/@nuxt/cli/dist/dev-DFnFBwYf.mjs', src);
    expect(out).toContain('PG-2 L8y');
    // The L8ae/L8ao stub (hard-coded data-nuxt HTML) is gone: when nuxt's
    // handler is not installed, the request gets nuxt's real loading screen.
    expect(out).not.toContain('Starting Nuxt...');
    expect(out).not.toContain('dev-bootstrap');
    expect(out).toContain('renderLoadingScreen(req, res)');
  });

  it('L8y fires in isolation when only the await-pattern is present (no renderLoadingScreen line)', () => {
    // Synthetic source: matches L8y's regex but not L8ae's full handler signature.
    // Asserts L8y patches alone (Promise.race appears, L8ae stub absent).
    const src = `async function foo(req, res) {\n\tawait _initPromise;\n\tif (this.#handler) this.#handler(req, res);\n}`;
    const out = applyPackagePatches('/home/project/node_modules/@nuxt/cli/dist/dev-DFnFBwYf.mjs', src);
    expect(out).not.toBe(src);
    expect(out).toContain('Promise.race');
    expect(out).toContain('PG-2 L8y');
    expect(out).not.toContain('Starting Nuxt...'); // L8ae stub didn't fire
  });
});

describe('L8ad nuxt-cli IPC fork enabled=false', () => {
  it('hardcodes IPC.enabled to false instead of process.send-dependent check', () => {
    const src = `var IPC = class {\n\tenabled = !!process.send && !process.title?.includes("vitest") && process.env.__NUXT__FORK;\n\tconstructor() {\n\t\tif (this.enabled) process.once("unhandledRejection", () => {});\n\t}\n};\n`;
    const out = applyPackagePatches('/home/project/node_modules/@nuxt/cli/dist/dev-DFnFBwYf.mjs', src);
    expect(out).not.toBe(src);
    expect(out).toContain('PG-2 L8ad');
    expect(out).toContain('enabled = false');
  });
});

describe('L8af SvelteKit IN_WEBCONTAINER hardcode', () => {
  it('replaces the IN_WEBCONTAINER runtime check with a literal true', () => {
    const src = `export const NULL_BODY_STATUS = [101, 103, 204, 205, 304];\n\n// eslint-disable-next-line n/prefer-global/process\nexport const IN_WEBCONTAINER = !!globalThis.process?.versions?.webcontainer;\n`;
    const out = applyPackagePatches(
      '/home/project/node_modules/@sveltejs/kit/src/runtime/server/constants.js',
      src,
    );
    expect(out).not.toBe(src);
    expect(out).not.toContain('!!globalThis.process?.versions?.webcontainer');
    expect(out).toContain('IN_WEBCONTAINER = true');
    expect(out).toContain('PG-3 L8af');
  });
});

describe('L8ag Astro compileAstro stub — DELETED (P9b)', () => {
  it('no longer rewrites compileAstro; the real compiler error surfaces', () => {
    const src = `  } catch (err) {\n    await enhanceCompileError({\n      err,\n      id: compileProps.filename,\n      source: compileProps.source,\n      config: compileProps.astroConfig,\n      logger\n    });\n    throw err;\n  }\n`;
    const out = applyPackagePatches(
      '/home/project/node_modules/astro/dist/vite-plugin-astro/compile.js',
      src,
    );
    // The stub converted compile failures into a fake success carrying an
    // astro-island marker — the marker gated rows assert. That is how the
    // Astro row read green for months while every render threw. With the
    // three P8 runtime fixes the compiler works, so the mask is gone.
    expect(out, 'compileAstro must flow through unpatched').toBe(src);
    expect(out).not.toContain('astro-island');
  });
});

describe('L8ak clsx CJS shim (retired — superseded by esm-transform L8am)', () => {
  // The L8ak source rewrite broke Vite SSR's analyzeImportedModDifference
  // (patched module lost its named `clsx` export). The registry keeps the
  // id as a never-matching entry; the real handling moved to L8am below.
  it('L8ak no longer touches clsx.mjs — source flows through unchanged', () => {
    const src = 'function r(e){return e}export function clsx(){return r(arguments)}module.exports=clsx;';
    const out = applyPackagePatches('/home/project/node_modules/clsx/dist/clsx.mjs', src);
    expect(out).toBe(src);
  });

  it('L8am: looksLikeESM detects the mid-line export in minified clsx.mjs', () => {
    const src = 'function r(e){return e}export function clsx(){return r(arguments)}module.exports=clsx;';
    expect(looksLikeESM(src)).toBe(true);
  });

  it('L8am: transformESMtoCJS eliminates the mid-line export keyword', () => {
    const src = 'function r(e){return e}export function clsx(){return r(arguments)}module.exports=clsx;';
    const out = transformESMtoCJS(src);
    expect(out).not.toMatch(/\bexport\s+function/);
    expect(out).toContain('function clsx');
  });
});

describe('L8ao Vite runInlinedModule build-time identifier rewrite', () => {
  it('rewrites __SVELTEKIT_* identifiers in runInlinedModule body', () => {
    const src = `var ESModulesEvaluator = class {
	startOffset = getAsyncFunctionDeclarationPaddingLineCount();
	async runInlinedModule(context, code) {
		await new AsyncFunction(ssrModuleExportsKey)(context);
	}
	runExternalModule(filepath) {
		return import(filepath);
	}
};`;
    const out = applyPackagePatches('/home/project/node_modules/vite/dist/node/module-runner.js', src);
    expect(out).toContain('__SVELTEKIT_SERVER_TRACING_ENABLED__');
    expect(out).toContain(".replace(/__SVELTEKIT_SERVER_TRACING_ENABLED__/g, 'false')");
    expect(out).toContain(".replace(/__SVELTEKIT_PATHS_BASE__/g, '\"\"')");
  });
});

describe('NO-MATCH safety', () => {
  it('returns source unchanged when filePath doesn\'t match any patch', () => {
    const src = 'export const x = 1;';
    const out = applyPackagePatches('/home/project/node_modules/some-unrelated-pkg/index.js', src);
    expect(out).toBe(src);
  });

  it('returns source unchanged when filePath matches but content doesn\'t (silent NO-MATCH)', () => {
    // Upstream globby v15 — different style than what L8m expects
    const src = 'const checkCwdOption = (cwd) => { /* completely different impl */ };';
    const out = applyPackagePatches('/home/project/node_modules/globby/index.js', src);
    // Patch's regex doesn't match → source unchanged
    expect(out).toBe(src);
  });
});
