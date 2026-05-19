# Resolver-fix impact sweep (commit 23fb6f5)

Measurement-only pass — what the exports-map override (`browser → import → default → node`) unblocked, and what it didn't. Numbers are from local runs on 2026-05-18.

## 1. Full vitest suite

Command: `npx vitest run --exclude='**/npm-mega-matrix.test.ts'`
(Excludes mega-matrix — its dedicated `WC_MATRIX_RUN_FULL` runner is the supported way to exercise it; a plain `vitest run` times out after ~30 min and the worker is force-killed by vitest-pool.)

| Metric         | Count |
|----------------|-------|
| Test files     | 2 failed · 106 passed · 35 skipped (143 total) |
| Tests          | 116 failed · 3815 passed · 269 skipped (4200 total) |
| Wall duration  | 13.34 s (transform 13.78 s · tests 67.98 s) |

### The 116 failures are NOT regressions from this commit

- **`tests/top-n-matrix.test.ts` — 115 tests fail with `ENOENT: no such file or directory, scandir '/tmp/top100-fixtures/<pkg>/node_modules'`**
  Cause: fixtures are hydrated at `/mnt/data/top100-fixtures` (per task #87) but the test reads from `/tmp/top100-fixtures`. Environmental — this commit does not touch `tests/top-n-matrix.test.ts` or its fixture-path constant.
- **`tests/native-module-stubs.test.ts > fsevents` — 1 test** throws `fsevents: native binding unavailable in browser runtime (non-darwin platform)` from `worker/builtins/native-stubs.ts:272`. Pre-existing platform check; not modified by this commit. The stack involves `node-runtime.ts:resolveVirtualPackage` which runs BEFORE my exports-override in `require()`, so the same stub is still returned.

Confirmation that this commit is upstream of nothing in the failure paths:
```
$ git diff HEAD~1 HEAD --stat
 packages/webcontainer/tests/resolve-exports.test.ts     | 191 +++++++++++++++++++++
 packages/webcontainer/worker/builtins/esbuild-stub.ts   |  70 +++++---
 packages/webcontainer/worker/builtins/index.ts          |  22 +++
 packages/webcontainer/worker/builtins/resolve-exports.ts| 160 +++++++++++++++++
 packages/webcontainer/worker/node-runtime.ts            |  31 ++++
```
Neither `top-n-matrix.test.ts` nor `native-stubs.ts` are in this set.

## 2. Three previously-red browser-boot tests

| Test | Before | After | Wall |
|---|---|---|---|
| `tests/vite-vue-ts-browser-boot.test.ts` | FAIL `Failed to resolve vue/compiler-sfc` | **PASS** (commit's primary target — recorded again here for completeness) | 8.42 s |
| `tests/vite-svelte-ts-browser-boot.test.ts` | FAIL `Cannot find native binding. npm has a bug related to optional dependencies` (rollup native) | FAIL — **same error**, no change | 65.06 s |
| `tests/vite-solid-ts-browser-boot.test.ts` | FAIL (undocumented prior cause per PARITY-EVIDENCE) | **PASS** — newly unblocked by the resolver fix | 8.45 s |

Net: **2 of 3 previously-red vite-template tests now green** (vue-ts + solid-ts). svelte-ts blocker is `@rollup/wasm-node` optional-dep layout — orthogonal to subpath resolution.

Reproduction:
```
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/vite-vue-ts-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/vite-svelte-ts-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/vite-solid-ts-browser-boot.test.ts
```

## 3. Nuxt browser-boot — separate block, no change

Command: `WC_RUN_BROWSER_BOOT=1 npx vitest run tests/nuxt-browser-boot.test.ts`

| Metric | Before | After |
|---|---|---|
| Port bound | 3000 | 3000 |
| Banner seen | true | true |
| `httpStatus` (GET /) | 504 | **504** (unchanged) |
| Wall duration | ~128 s (120 s bridge deadline + boot) | ~128 s |

**No change — Nuxt block is downstream of the resolver.** The 504 is `worker/builtins/http.ts`'s 120 s handler-deadline timer firing because Nuxt's request handler never resolves. The resolver fix removed plugin-vue's `require('vue/compiler-sfc')` blocker but did not unstick whatever Nuxt's runMain / Nitro handler is awaiting. PG-2's root cause remains framework-internal renderer deadlock.

## Summary

Resolver fix landed cleanly: zero regressions in the in-suite tests, and the matrix of previously-broken framework templates moves from 1/4 green (just react-ts) to **3/4 green** (react-ts + vue-ts + solid-ts). The two remaining blockers — svelte-ts rollup-native and Nuxt deadlock — are unrelated to subpath exports.
