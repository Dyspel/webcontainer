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
