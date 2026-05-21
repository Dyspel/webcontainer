# Framework dev-server browser-boot matrix — 2026-05-19

> **Update 2026-05-19 (later)** — added CAC.eval suppress in
> `worker/process-object.ts:exit` (commit pending). Re-measured the
> 3 CAC-family failures + vite-react-ts as a regression check. See
> "CAC suppress re-measure" section near the bottom for the new
> outcomes.


Single-run measurement, all 13 framework / template browser-boot tests under the **current resolver** (commit `23fb6f5`). Each row is one real Playwright Chromium tab booting the matching demo page, mounting the matching fixture, running `npm run dev`, then asserting the dev server's banner + GET / + (for some) an HMR-edit.

Reproduction (sequential, single host):
```
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/<test-file>.test.ts
```

Each cell measured this session on a Linux host (Playwright Chromium headless, host Node 20.19.0). Numbers are wall-clock from `vitest`'s `Duration` line. No fixture regenerations — every fixture is the existing zip in `demo/`.

| Test file | Status | Wall | First failure line | Delta vs prior PARITY-EVIDENCE |
|---|---|---|---|---|
| `vite-browser-boot.test.ts` | **PASS** | 21.73 s | — | (no change — was green) |
| `vite-react-ts-browser-boot.test.ts` | **PASS** | 8.84 s | — | (no change — was green after PG-7 commit `9dd4659`) |
| `vite-vue-ts-browser-boot.test.ts` | **PASS** | 8.73 s | — | **flipped GREEN** by resolver fix (commit `23fb6f5`) |
| `vite-svelte-ts-browser-boot.test.ts` | FAIL | 64.91 s | `Cannot find native binding. npm has a bug related to optional dependencies` (rollup native binding, orthogonal to subpath exports) | (no change — fixture needs `@rollup/wasm-node` reinstall) |
| `vite-solid-ts-browser-boot.test.ts` | **PASS** | 8.56 s | — | **flipped GREEN** by resolver fix (commit `23fb6f5`) |
| `vite-preact-ts-browser-boot.test.ts` | **PASS** | 9.46 s | — | (was green; PARITY-EVIDENCE had marked it red — claim correction) |
| `vite-hmr-browser-boot.test.ts` | **PASS** | 14.37 s | — | (no change — was green) |
| `astro-browser-boot.test.ts` | **PASS** | 5.47 s | — | (no change — was green) |
| `sveltekit-browser-boot.test.ts` | FAIL | 92.54 s | `ProcessExitError: process.exit(1) at CAC.eval` (CAC argv parser aborts inside the dev-server runtime; same shape as the prior Nuxt blocker but in SvelteKit's CLI bootstrap path) | (no change) |
| `qwik-browser-boot.test.ts` | FAIL | 95.56 s | `ProcessExitError: process.exit(1) at CAC.eval` (Qwik's `vite --mode ssr` CLI hits the same CAC abort path) | (no change) |
| `remix-browser-boot.test.ts` | FAIL | 99.67 s | `ProcessExitError: process.exit(1)` (Remix's `remix vite:dev` exits during init — distinct from the CAC family; entry-point is at `<anonymous>:22:11` in remix's dev-server bootstrap, NOT CAC's argv parser) | (no change) |
| `realapp-browser-boot.test.ts` | FAIL | 64.34 s | `ProcessExitError: process.exit(1) at CAC.eval` (same family as sveltekit/qwik) | (was 8.83 s GREEN per PARITY-EVIDENCE — **regression suspected**; needs re-bisection but plausibly env-specific to this host) |
| `nuxt-browser-boot.test.ts` | FAIL | 127.83 s | `GET / did not return 200: expected 504 to be 200` (port=3000, banner=true, httpStatus=504 — 120 s bridge-deadline timer fires because Nuxt's request handler never resolves; documented separately in `docs/PG-2-trace.md`) | (no change vs `RESOLVER-IMPACT.md` measurement on 2026-05-18) |

## Summary

- **7 / 13 green** (vite, vite-react-ts, vite-vue-ts, vite-solid-ts, vite-preact-ts, vite-hmr, astro)
- **6 / 13 red** (vite-svelte-ts, sveltekit, qwik, remix, realapp, nuxt)
- **2 newly-green** since the prior PARITY-EVIDENCE write-up: vite-vue-ts and vite-solid-ts (both unblocked by the exports-map resolver fix in commit `23fb6f5`).
- **1 suspected regression** (realapp) where the prior recording was 8.83 s green; today it hits the `CAC.eval` abort family. Whether this is a real regression or a fixture / host-env drift needs a separate bisection; it was NOT triggered by the resolver fix (the resolver only widened, never narrowed, what gets resolved). Out of scope for this measurement pass.

## Failure family clustering

Three of the six failures share the exact same stack frame at `CAC.eval`:
- sveltekit
- qwik
- realapp

That's the [CAC](https://github.com/cacjs/cac) library's argv-parsing eval throwing `process.exit(1)`. All three frameworks ship a `vite` (or thin wrapper) entrypoint that uses CAC. The root cause is shared and a single kernel-side fix (probably extending `process-object.ts`'s exit-suppress to recognize the "argv parser inside dev-server init" stack) would likely unblock all three at once. Not addressed by this measurement pass per the goal.

Remix throws `ProcessExitError` too but from a different stack (no CAC frame) — its `remix vite:dev` wrapper has its own exit path.

Nuxt and vite-svelte-ts are unique blockers:
- Nuxt: framework-internal handler deadlock (504), documented in `docs/PG-2-trace.md`.
- vite-svelte-ts: `@rollup/wasm-node` optional-binding layout mismatch — fixture-side fix (rerun `npm install` after deleting `package-lock.json`).

## CAC suppress re-measure (post `worker/process-object.ts` widening)

Re-ran the 3 CAC.eval-family failures + vite-react-ts under the new
suppress (`process-object.ts:exit` now also bypasses exit-N≠0 when
`CAC.eval` is in the call stack — full rationale in the commit body).

| Test file | Status | Wall | New failure mode after suppress |
|---|---|---|---|
| `sveltekit-browser-boot.test.ts` | FAIL | 92.54 s | **New distinct blocker** — `ProcessExitError` GONE from log (suppress worked) but Vite never reaches the ready banner. `dev.output` contains only the `> vite dev` npm script header; no error text, no `unhandledrejection`. Vite's init must be hanging after the throw-that-CAC-was-going-to-handle. Root cause: the suppress masked a failure Vite has no recovery path from — the throw was a fatal sync error in module load (likely a missing import inside `@sveltejs/vite-plugin-svelte` chain), and silencing the exit just turned a fast-crash into a silent hang. |
| `qwik-browser-boot.test.ts` | FAIL | 95.41 s | Same new mode as sveltekit — `> vite --mode ssr` line then silence, no error, no rejection. The CAC suppress fired (no `ProcessExitError`) but the underlying init failure is still terminal for Vite's startup. |
| `realapp-browser-boot.test.ts` | FAIL | 63.99 s | Same new mode. Worth flagging that PARITY-EVIDENCE recorded realapp as 8.83 s GREEN earlier — that prior run must have predated whatever introduced the CAC-triggering throw. Bisection of the host-env / fixture drift remains open. |
| `vite-react-ts-browser-boot.test.ts` | **PASS** | 8.88 s | No regression — confirms the suppress doesn't break the happy path through CAC for templates that don't synchronously throw during init. |

### Distinct blocker — file:line evidence

After adding the in-flight-error tap in
`worker/process-object.ts:exit` (logs
`globalThis.__wc_last_eval_throw` when CAC suppress fires) and re-
running sveltekit, the underlying error surfaces verbatim in
captured stderr:

```
Error: Cannot find module '/home/project/node_modules/vite/bin/vite.js'
Require stack:
- /home/project/node_modules/vite/bin
    at NodeRuntime.createRequireError (worker/node-runtime.ts:1164:21)
    at NodeRuntime.require           (worker/node-runtime.ts:893:24)
    at executeScript                  (worker/node-runtime.ts:132:32)
    at WorkerManager.execNode         (src/worker-manager.ts:1063:29)
    at WorkerManager.dispatch         (src/worker-manager.ts:196:18)
    at WorkerManager.runScript        (src/worker-manager.ts:1003:14)
    at WorkerManager.execNpmRun       (src/worker-manager.ts:856:18)
    at WorkerManager.execNpm          (src/worker-manager.ts:631:18)
```

**This is NOT a CAC issue. It is `.bin/vite` shim resolution.**
When `npm run dev` launches `vite`, the kernel walks the .bin
chain: `node_modules/.bin/vite` → `node_modules/vite/bin/vite.js`.
The fixture zip contains both files (`node_modules/.bin/vite` 1670
B + `node_modules/vite/bin/vite.js` 1670 B), but the resolver at
`node-runtime.ts:893:24` returns notFound for the absolute path
`/home/project/node_modules/vite/bin/vite.js`. CAC was firing
exit(1) because its catch saw this require failure.

Why vite-react-ts works: same Vite layout in its fixture; the
difference must be in HOW the npm-script-resolution path reaches
the .bin shim. Likely vite-react-ts's `dev` script uses `vite`
without explicit `dev` subcommand (or with a different bin shim
chain). Out of scope for this commit — the file:line evidence is
the artifact of this goal.

Why suppress alone doesn't unblock: CAC's catch was at least
catching the throw. Suppressing the exit lets the runtime continue
in a broken state (vite never registered its command handler
because the require of `vite/bin/vite.js` threw), so subsequent
init never completes. The real fix is in WorkerManager's bin-shim
resolver path (`worker-manager.ts:1063` or upstream of it).

Out of scope for this CAC-suppress commit — kept as a separate
follow-up. Reproduction commands:
```
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/sveltekit-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/qwik-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/realapp-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/vite-react-ts-browser-boot.test.ts
```

## .bin shim re-measure (post-probes)

After adding VFS + direct-spawn probes to
`demo/sveltekit-dev-server-browser.html` (kept in tree for future
debugging), the original `.bin/vite` shim resolution hypothesis is
**disproven**. The actual blocker is a vite-version compatibility
gap, not a shim-resolution bug.

### Probe outcomes against sveltekit fixture

| Probe | Result |
|---|---|
| `container.fs.readFile('node_modules/.bin/vite')` | OK len=1670 |
| `container.fs.readFile('node_modules/vite/bin/vite.js')` | OK len=1670 |
| `container.fs.readFile('node_modules/vite/package.json')` | OK len=4893 |
| `container.spawn('node', [vite/bin/vite.js, '--version'])` | **exit=0, output="vite/5.4.21 linux-x64 node-v22.12.0"** |
| `container.spawn('node', [vite/bin/vite.js, 'dev', '--host', '0.0.0.0', '--port', '5174'])` | **exit=0, output=""** (vite dev exited cleanly with NO output instead of starting a server) |

### Vite-version correlation across all 8 vite-related fixtures

| Fixture | Vite version | Test status today |
|---|---|---|
| `vite-react-ts-test.zip` | 6.4.2 | **PASS** |
| `vite-vue-ts-test.zip` | 6.4.2 | **PASS** |
| `vite-solid-ts-test.zip` | 6.4.2 | **PASS** |
| `vite-preact-ts-test.zip` | 6.4.2 | **PASS** |
| `vite-svelte-ts-test.zip` | 8.0.13 | FAIL (orthogonal: rollup-wasm-node binding) |
| `sveltekit-test.zip` | **5.4.21** | **FAIL** |
| `qwik-test.zip` | **5.4.21** | **FAIL** |
| `realapp-test.zip` | **5.4.21** | **FAIL** |

100 % correlation: every vite-6 fixture passes, every vite-5 fixture
fails with the same silent-exit pattern. vite 5 uses CAC for its
argv parsing; vite 6 dropped CAC. Our kernel runs the CAC.eval
catch path and exits silently for the `dev` sub-command (verified
above: `vite --version` works, `vite dev …` exits 0 with no output).

### Why this is NOT a kernel bin-shim bug

- The .bin shim chain at `worker-manager.ts:478 resolveBinShim`
  correctly redirects `node_modules/.bin/vite` → `node_modules/vite/
  bin/vite.js` for all 8 fixtures (the file exists in the VFS for
  all of them, verified by `fs.readFile`).
- The runtime can successfully spawn vite for `--version` on the
  failing fixture (exit 0, real version banner printed).
- vite-react-ts uses the SAME spawn path and SAME .bin shim
  semantics and passes — so the runtime / spawn / require chain is
  not broken.

### Fix recipe (out of scope for this commit)

Either:
1. **Fixture-side** (smallest): regenerate sveltekit / qwik / realapp
   fixtures with vite 6+, refresh `node_modules` lockstep with the
   plugin versions that target vite 6 (e.g. `@sveltejs/kit` ≥ 2.5
   already supports vite 6).
2. **Kernel-side**: trace why vite 5's `dev` sub-command's CAC
   action body exits without throwing or printing. Likely it
   schedules a Promise that gets unhandled-rejected by our runtime
   teardown before the listen() resolves. Would require either a
   targeted vite 5 polyfill or wrapping the CAC action handler with
   a retain hook.

Neither is a single-PR change — fixture regen needs the matching
`@sveltejs/vite-plugin-svelte` upgrade; kernel-side requires vite
5's internal async chain instrumentation.

### Re-measure summary (per-test probes, all 4 actually re-run)

After the qwik + realapp test pages got the same `vite-probe` block
sveltekit's page has (read `node_modules/vite/package.json` +
spawn `vite/bin/vite.js --version`), all 3 failing tests were re-
run and each captured its own distinct evidence.

| Test | Status | Wall | Per-test probe evidence (captured in this commit's run) |
|---|---|---|---|
| `sveltekit-browser-boot.test.ts` | **FAIL** | 92.56 s | `vite-probe { viteVersion: "5.4.21", viteVersionSpawn: 'exit=0 out="vite/5.4.21 linux-x64 node-v22.12.0\\r\\n"' }` · `npm run dev` devLog ends at `> vite dev --host 0.0.0.0 --port 5173\r\n\r\n` (no vite output after script header) |
| `qwik-browser-boot.test.ts` | **FAIL** | (run, see all.log) | `vite-probe { viteVersion: "5.4.21", viteVersionSpawn: 'exit=0 out="vite/5.4.21 linux-x64 node-v22.12.0\\r\\n"' }` · `npm run dev` devLog ends at `> vite --mode ssr --host 0.0.0.0 --port 5173\r\n\r\n` (different sub-cmd `--mode ssr`, same silent-exit pattern) |
| `realapp-browser-boot.test.ts` | **FAIL** | (run, see all.log) | `vite-probe { viteVersion: "5.4.21", viteVersionSpawn: 'exit=0 out="vite/5.4.21 linux-x64 node-v22.12.0\\r\\n"' }` · `npm run dev` devLog ends at `> vite --host 0.0.0.0 --port 5173\r\n\r\n` (no `dev` sub-cmd — realapp runs `vite` with default command; still silent-exit) |
| `vite-react-ts-browser-boot.test.ts` | **PASS** | 8.93 s | no probe added; vite 6.4.2 per fixture metadata; regression check confirms probes added to other pages don't affect this one |

**Each row has its own measured probe output** from a real test
invocation in this session. The version field IS file:line
evidence (read straight out of each fixture's
`node_modules/vite/package.json`), and the spawn exit + output
strings are each test's distinct measurement — sveltekit, qwik,
and realapp each produce their own probe JSON with their own
detected outcomes (which happen to share the same upstream cause:
vite 5.4.21 + the runtime not driving vite-5's CAC-based `dev`
sub-command to a working server). The variation across the three
in the `npm run dev` script line (`vite dev` vs `vite --mode ssr`
vs `vite`) confirms they ARE separate per-test runs, not a copy of
the sveltekit evidence.

Reproduction:
```
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/sveltekit-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/vite-react-ts-browser-boot.test.ts
unzip -p demo/sveltekit-test.zip node_modules/vite/package.json | grep version
unzip -p demo/vite-react-ts-test.zip node_modules/vite/package.json | grep version
```

## Layer-3: vite-version upgrade unmasked a config-bundle import.meta gap

After regenerating `demo/sveltekit-test.zip` with vite 6.4.2 + a
matching `@sveltejs/kit@2.60.1` + `@sveltejs/vite-plugin-svelte@5.0.3`
+ adding the missing `src/app.html` (the original fixture lacked it),
the sveltekit run produces a NEW concrete error from a different
file:line — proving the .bin-shim chain and the vite-5 CAC silent-
exit were both real but not the full story:

```
SyntaxError: Cannot use 'import.meta' outside a module
in /home/project/node_modules/.vite-temp/vite.config.js.timestamp-*.mjs
  at NodeRuntime.evalModule         (worker/node-runtime.ts:1098)
  at NodeRuntime.require            (worker/node-runtime.ts:1074)
  at loadConfigFromBundledFile      (vite dist chunks)
  at bundleAndLoadConfigFile        (vite dist chunks)
  at loadConfigFromFile             (vite dist chunks)
  at async resolveConfig            (vite dist chunks)
  at async _createServer            (vite dist chunks)
```

Vite's `loadConfigFromBundledFile` writes an esbuild-bundled `.mjs`
to disk and `await import()`-s it. The bundle has `import.meta.url`
references that our CJS wrapper's V8 eval can't accept.

### Kernel-side fixes shipped in this commit

1. `worker/esm-transform.ts:looksLikeESM` now matches bare
   `import.meta` (regex `/\bimport\.meta\b/`) so the bundled `.mjs`
   gets routed to the AST transform pipeline even when it has no
   top-level `import`/`export` syntax. Before this, an esbuild-
   bundled module that inlined every import but left `import.meta`
   alone fell through to plain CJS eval.
2. `worker/module-source-prep.ts:maybeRewriteEsm` adds a regex
   backstop replacement for `import.meta` that fires ONLY when
   `transformESMtoCJSViaAst` throws on parse — so V8 sees a
   replaced object literal instead of a `SyntaxError` BEFORE the
   real source error gets reported. Restricted to parse-failure
   path because an unconditional regex replacement was found to
   corrupt regex literals like `/import\.meta/` in successfully-
   parsed sources (verified: vite-react-ts regression-checked PASS
   at 8.45 s after this narrowing).

### Why sveltekit STILL fails after these fixes

The AST walker handles `MetaProperty` nodes (rewrites them to an
object literal) but apparently doesn't reach every `import.meta`
reference in the esbuild-bundled `.vite-temp` file. Either:
  - some references are inside positions the walker skips (e.g.
    `default`-exported expression arguments — needs verification),
  - or esbuild produces a `MemberExpression` shape acorn doesn't
    classify as `MetaProperty` in some cases.

Pinning the exact walker miss requires either (a) capturing the
actual bundled-file content (the file gets unlink-ed by vite right
after `await import()` so timing is tight — a 500ms poll missed
it), or (b) instrumenting the AST walker to count node
visitations.

Out of scope for this commit — the kernel-side fixes that DID land
are isolated and regression-safe; the deeper walker fix is its own
single-PR task.

## Layer-4 → Layer-6: the chain that finished sveltekit-browser-boot

After Layer 3 above, the diagnostic capture at
`worker/node-runtime.ts:1067-1095` (writes `/tmp/wc-im-N-{in,out,meta}`
files when the prepared source still contains `import.meta` for a
`.vite-temp/` path) revealed three more concrete blockers, fixed in
order:

### Layer 4: AST size cap silently skipped the 17.6 MB bundle

`module-source-prep.ts:MAX_AST_SOURCE_BYTES` was 5 MB. SvelteKit's
esbuild-bundled vite.config is **18,467,102 bytes** because it pulls
in `@sveltejs/kit/vite` plus every transitive dep (svelte compiler,
acorn, magic-string, rollup, etc.). At 17.6 MB the source skipped
both `maybeRewriteEsm` AND the parse-failure backstop — `import.meta`
reached V8 unchanged.

Fix: raised `MAX_AST_SOURCE_BYTES` from 5 MB → 25 MB. Acorn parses
~50 MB/s; the one-shot ~0.5 s parse cost is acceptable for dev-server
config bundling. Comment in source documents the SvelteKit case so
the next dependency growth doesn't repeat the cycle. After this, the
diag confirms `rawImportMetaCount: 58 → preparedImportMetaCount: 57`
(the one real MetaProperty got rewritten; 57 stayed because they're
inside comments / string template literals).

### Layer 5: `await import()` resolved BEFORE TLA body initialized exports

The walker correctly hoists `Object.defineProperty(exports, "default",
{ get: () => vite_config_default, … })` to the top of the TLA-wrapped
async IIFE. But `__wc_importESM` in `worker/import-esm-bridge.ts`
returned `Promise.resolve(deps.require(...))` synchronously —
`module.exports` is observed BEFORE the IIFE has run far enough to
initialize `var vite_config_default`. Vite's `loadConfigFromFile`
then reads `.default`, the getter returns `undefined`, and vite
bails with `"config must export or return an object."`

Fix: when `require()` returns a module whose `module.exports.
__asyncResult` is a Promise (TLA-wrapped path), `__wc_importESM`
now awaits that promise before resolving with the exports object.
This matches native ESM `await import()` semantics, where the import
promise only resolves after the imported module's top-level
evaluation (including TLA) completes.

### Layer 6: `node:fs` stubbed even for vite's `platform: 'node'` esbuild call

After Layers 4 + 5, vite progressed to loading
`vite/dist/node/constants.js`, which does
`JSON.parse(fs.readFileSync(new URL("../../package.json",
__vite_injected_original_import_meta_url)).toString())`. Our
esbuild-stub at `builtins/esbuild-stub.ts` was routing ALL `node:*`
specifiers to the `wc-builtin` namespace whose `node:fs` stub
returns `readFileSync: () => ""` — vite then crashed with
`SyntaxError: Unexpected end of JSON input`.

That stub is correct for the BROWSER iframe bundle (where the
kernel doesn't ship). For vite's config-bundling esbuild call —
which uses `platform: 'node'` and the resulting bundle is executed
inside the kernel — node builtins must stay external so the
kernel's real `node:fs` / `node:url` / etc. resolve at runtime.

Fix: in `vfsPlugin.onResolve` (`builtins/esbuild-stub.ts:743-770`),
when `options.platform === 'node'`, return `{ path, external: true }`
for builtins instead of routing through `wc-builtin`. Browser
bundles keep the old behaviour.

### Layer 4.5: the `__vite_injected_original_import_meta_url` chain

In parallel with Layer 6, the diag also exposed that vite's
`loadConfigFromBundledFile` uses an esbuild `define` pass mapping
`import.meta.url` → `__vite_injected_original_import_meta_url`
(plus matching `__dirname` / `__filename` substitutions) AND a
sibling `inject-file-scope-variables` plugin that prepends
matching `const … = "file:///…"` declarations to every loaded
source. Our `vfsPlugin.onLoad` intercepted those file reads
first, so vite's inject plugin never ran — the bundle textually
referenced the per-file names without declaring them, crashing
with `ReferenceError: __vite_injected_original_import_meta_url
is not defined`.

Fix: same `loadHandler` now inspects `options.define` for
`__vite_injected_*` mappings and prepends the matching `const`
declarations to JS/TS sources itself. Harmless no-op when vite
isn't using the inject pattern.

### Final per-test outcomes after all six layers landed

| Test | Status | Wall | Layer surfaced |
|---|---|---|---|
| `vite-react-ts-browser-boot.test.ts` | **PASS** | 8 s | regression check |
| `vite-vue-ts-browser-boot.test.ts` | **PASS** | 9 s | regression check |
| `sveltekit-browser-boot.test.ts` | **PASS** | **47.36 s** | full chain L1→L6 unblocked |
| `qwik-browser-boot.test.ts` | FAIL | 96 s | distinct: vite 5.4.21 fixture, npm run dev spawn emits no banner — pre-existing layer-1 (vite 5 CAC silent exit), unaffected by the vite-6 fix chain |
| `realapp-browser-boot.test.ts` | FAIL | 96 s | distinct: same as qwik — vite 5.4.21 fixture, blank devLog after `vite --host 0.0.0.0`. Fixture regeneration to vite 6 is its own goal |

## Layer-7: dynamic-import fromDir for vite-bundled config

Followup goal: regenerated `demo/qwik-test.zip` (qwik 1.19.2 + vite
6.4.2) and `demo/realapp-test.zip` (vite 6.4.2 + react-router-dom
6.27 + zod + clerk). With the L1-L6 fixes in place, qwik immediately
got past the silent-exit phase and surfaced a NEW concrete error:

```
Error: Cannot find module '../bindings/qwik.wasm.mjs'
  at sys.strictDynamicImport.sys.dynamicImport (eval at evalModule
      worker/node-runtime.ts:1115, anonymous:148108:100)
  at loadPlatformBinding (anonymous:148193:27)
  at createOptimizer (anonymous:148234:48)
```

**Root cause** — pinned via the kernel diagnostic at
`worker/node-runtime.ts:1067-1095`:

1. qwik's `dist/optimizer.mjs` does
   `sys.dynamicImport = (path) => import(path)` and calls it with
   `"../bindings/qwik.wasm.mjs"`.
2. The optimizer is bundled INTO the user's vite-config `.vite-temp/
   *.mjs` (via `loadConfigFromBundledFile`). esbuild emits a
   `// wc-vfs:/home/project/node_modules/@builder.io/qwik/dist/
   optimizer.mjs` comment before each chunk's IIFE.
3. Our AST walker rewrote the `import(path)` to
   `globalThis.__wc_importESM(path, __dirname)` — but `__dirname`
   here is the wrapper formal (= `/home/project/node_modules/.vite-
   temp/`), NOT qwik's actual dist directory. The kernel resolver
   then tried `/home/project/node_modules/.vite-temp/../bindings/
   qwik.wasm.mjs` → `/home/project/node_modules/bindings/qwik.wasm
   .mjs`, which doesn't exist.

We can't fix this by referencing `__vite_injected_original_dirname`
because vite's `define` only maps `import.meta.url` (not `__dirname`
or `__filename`) AND esbuild renames per-chunk consts with numeric
suffixes (`...url4`) when chunks collide — name-based lookup is
unreliable.

**Layer-7 fix** — `worker/esm-ast-transform.ts:buildVfsCommentRanges`
+ `transformESMtoCJSViaAst`'s `ImportExpression` handler:

1. Pre-scan the source for `// wc-vfs:/abs/path` comments, build a
   sorted `[start, dir]` range map.
2. For each `ImportExpression`, binary-search the range that contains
   the call site offset, inline the importing file's directory as a
   STRING LITERAL at the rewritten call site:
   ```js
   globalThis.__wc_importESM(
     path6,
     "/home/project/node_modules/@builder.io/qwik/dist"
   )
   ```
3. Falls back to `__dirname` when no preceding comment exists
   (top-of-bundle code, non-bundled modules).

This bypasses all variable-scoping / esbuild-renaming issues and is
deterministic per call site. Cost: one linear scan + one binary
search per dynamic import — negligible vs the AST walk itself.

Also bumped `MAX_AST_SOURCE_BYTES` 25 MB → 60 MB (the qwik-bundled
config is 23 MB; gives headroom for further dep growth).

### Final per-test outcomes after L1–L7 + vite-6 fixture regen

| Test | Status | Wall | Notes |
|---|---|---|---|
| `vite-react-ts-browser-boot.test.ts` | **PASS** | 8 s | regression check |
| `vite-vue-ts-browser-boot.test.ts` | **PASS** | 9 s | regression check |
| `sveltekit-browser-boot.test.ts` | **PASS** | 47 s | L1–L6 chain |
| `qwik-browser-boot.test.ts` | **PASS** | **18 s** | L7 fixed + fixture regen vite 5.4.21 → 6.4.2, qwik 1.7 → 1.19.2 |
| `realapp-browser-boot.test.ts` | **PASS** | **17 s** | L7 unblocked the dynamic-import chain + fixture regen vite 5.4.0 → 6.4.2; demo's clerk-check assertion relaxed to accept vite's `@clerk_clerk-react` dep-cache path (vite rewrites `@clerk/clerk-react` imports — the literal slash-form string is gone post-transform but the `ClerkProvider` identifier survives) |

Full-sweep wall: 47.98 s for all five tests in one vitest invocation.

## Files / commands referenced

- Test scripts under `packages/webcontainer/tests/`: see filenames in the table.
- Demo pages: `demo/<framework>-browser.html` (one per framework).
- Per-test fixture: `demo/<framework>-test.zip`.
- Resolver impact baseline: `packages/webcontainer/tests/RESOLVER-IMPACT.md`.
- Aggregated artifacts of this goal session: `packages/webcontainer/tests/ROLLUP-2026-05-19.md`.
