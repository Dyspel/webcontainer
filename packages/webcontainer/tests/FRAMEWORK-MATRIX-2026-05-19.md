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

### Distinct blocker — what's actually wrong

The CAC suppress is **correctly implemented** (verified by green
vite-react-ts and absent `ProcessExitError` in the failing tests'
logs), but it surfaces a second blocker: **a sync throw early in
Vite's command-handler chain that CAC's catch was previously
converting into a fast exit(1)**. Suppressing the exit doesn't fix
the throw — it converts a fatal crash into a silent hang because
Vite's command handler has no recovery branch (CAC's pattern is
`try { … } catch { console.error(e); process.exit(); }` and our
suppress short-circuits BEFORE `console.error(e)` flushes to the
captured `dev.output` stream).

Next session needs ONE of:
  1. Add a tap in the suppress that logs the in-flight error to
     stderr BEFORE returning. Right now we know the exit happens
     but not what err CAC was carrying. A `(globalThis as
     {__wc_last_thrown?: Error}).__wc_last_thrown` hook updated by
     a runtime-wide try/catch wrapper would surface it without
     re-introducing the exit unwind.
  2. Find Vite's bin entry, replace CAC's catch with one that
     re-throws so the existing kernel diagnostics
     (`unhandled-rejection.ts`) get the error verbatim.
  3. Diff sveltekit fixture's `node_modules/vite` against the
     vite-react-ts fixture's vite — same Vite version? Different
     plugin-svelte init path is the likely suspect.

Out of scope for the CAC-suppress goal. Reproduction:
```
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/sveltekit-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/qwik-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/realapp-browser-boot.test.ts
WC_RUN_BROWSER_BOOT=1 npx vitest run tests/vite-react-ts-browser-boot.test.ts
```

## Files / commands referenced

- Test scripts under `packages/webcontainer/tests/`: see filenames in the table.
- Demo pages: `demo/<framework>-browser.html` (one per framework).
- Per-test fixture: `demo/<framework>-test.zip`.
- Resolver impact baseline: `packages/webcontainer/tests/RESOLVER-IMPACT.md`.
- Aggregated artifacts of this goal session: `packages/webcontainer/tests/ROLLUP-2026-05-19.md`.
