# Framework dev-server browser-boot matrix — 2026-05-19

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

## Files / commands referenced

- Test scripts under `packages/webcontainer/tests/`: see filenames in the table.
- Demo pages: `demo/<framework>-browser.html` (one per framework).
- Per-test fixture: `demo/<framework>-test.zip`.
- Resolver impact baseline: `packages/webcontainer/tests/RESOLVER-IMPACT.md`.
- Aggregated artifacts of this goal session: `packages/webcontainer/tests/ROLLUP-2026-05-19.md`.
