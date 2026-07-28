# B14 — SvelteKit build: adapter analyzes a built server chunk as non-module

Owning layer: framework-deep (ESM/CJS handling of an emitted chunk).
PARITY.md: SvelteKit build ~ (rollup bundling works via B7; B14 blocks
completion).  Reproduce (opt-in, real Chromium + the B9 flag):

    # framework-build-browser harness, ?fw=sveltekit
    # mount demo/sveltekit-test.zip; npm install @rollup/wasm-node@4.60.4;
    # npx vite build

Progress: `vite build` (with @rollup/wasm-node provisioned) emits
`.svelte-kit/output/server` (10 files) with NO "Unknown node type" — the
rollup bundle stage (fixed by B7) COMPLETES. It then errors at a later
SvelteKit build step that reads a built server chunk:

    Error: Cannot use import statement outside a module
      (analyze/validate_server_* reading a chunk under .svelte-kit/output/server)
      chunk head: import { join } from 'node:path';
                  import { pathToFileURL } from 'node:url'; ...

Root cause (hypothesis): the emitted server chunk is ESM but is loaded/
evaluated as CommonJS during SvelteKit's post-build analysis — a module-format
resolution mismatch in reading a generated chunk, distinct from the rollup
parse layer B7 fixes.

## Root cause CORRECTED + fixed (2026-07-26, commit 248172b)

The 2026-07-26 red/green tracker run (`tests/sveltekit-build-browser-boot.test.ts`,
binyu@server chromium) pinned the real failing file — NOT an emitted chunk:

    [wc-render] uncaught kind=evalModule-SyntaxError
      filename=/home/project/node_modules/@sveltejs/kit/src/core/postbuild/analyse.js
      sourceLen=8120  errMsg=Cannot use import statement outside a module
    [L8ao] kind=remaining-import-snippet idx=297
      snippet='...import { join } from 'node:path';\nimport { pathToFileURL } ...'

`analyse.js` is SvelteKit's OWN 8 KB ESM source. `preprocessModuleSource`
only ran the ESM→CJS AST transform for sources **>50 KB** (a perf guard);
the sub-threshold fallback pipeline rewrites dynamic `import()` and simple
exports but cannot rewrite top-level `import` DECLARATIONS — so the file
reached V8's CJS wrapper with raw import statements. The earlier
"emitted-chunk format mismatch" hypothesis was wrong.

**Fix:** small ESM-looking sources now run the same AST pass, with a
try/catch fallback to the legacy pipeline on parse errors
(`worker/module-preprocess.ts`, locks in `tests/module-preprocess.test.ts`
incl. a B14-shaped case). This was a general runtime bug: ANY small ESM
file with static imports funneled through preprocessModuleSource broke the
same way (e.g. `export const` in small files was also silently dropped).
