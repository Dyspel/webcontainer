# GRADE.md — credibility pass (before → after)

Branch: `grade-up/credibility-pass` (6 commits on base `00a72b8`).
Goal: raise the repo from **D+/C on the "full StackBlitz compatibility"
promise** to **at least B+** by closing the *credibility gap* (claims vs
code) and the cheap real defects — **without faking numbers**. B+ here
means: an honestly-scoped, defensibly-tested WebContainer-alike whose
docs match its behavior.

This file records what changed, per criterion, with the evidence.

## Gates (this pass introduced zero regressions)

| Gate | Result |
| ---- | ------ |
| `npx tsc --noEmit` (packages/webcontainer) | **clean (exit 0)** |
| Curated deterministic slice (18 files: all touched files + core contracts + SAB) | **370 passed / 8 skipped (visible), 0 failed** |
| Broad deterministic slice (127 files; excludes Playwright browser-boots, mega-matrix, and the worker/thread/rpc/port-binding tests that abort the runner on this constrained local host) | **3043 passed / 21 skipped / 4 failed** |
| Are the 4 failures mine? | **No.** None are in this pass's 14-file diff. Proven pre-existing: reverting my `src/*` to base `00a72b8` and re-running the 4 files reproduces **4 failed / 59 passed** identically. |

The 4 pre-existing failures (documented, not hidden): `integration.test.ts`
(readline-against-stdin, a ~12s timeout), `native-module-stubs.test.ts`
(`fsevents` stub shape), `package-patches.test.ts` (clsx CJS shim), and
`worker/__tests__/package-patches.spec.ts` (the retired
`PG3-next-reloadMatchers`). All predate this branch and live in files it
did not touch.

Note on "skips VISIBLE": the whole point of C2 is that skips now surface
as skips. The 8/21 skipped above are real, honest skips (opt-in
browser-boots, offline-gated probes, dep-absent integration suites) —
not hidden by config.

## Grade

- **Engineering quality:** unchanged — B+/A- (substantial, real systems work).
- **"Full StackBlitz compatibility" promise:** was **D+/C-** because the
  scoreboard overstated coverage the repo's own evidence contradicts and
  the test gate was gamed. After this pass the docs match the code, the
  gate is honest, and the cheap defects are fixed with regression locks —
  the deliverable is now **honestly scoped and defensibly tested**.

## Per-criterion evidence

### C1 — Truth-in-advertising  ·  commit `f59e953`
- `docs/PARITY.md` rewritten from an all-✓ table to a three-tier
  **✓ / ◐ / ~ / ✗** scoreboard graded by claim strength
  (`require()-loads` < `200-on-/` < `runs-correctly`). Every ✓ links to a
  **default-suite** test.
- Corrected rows the evidence contradicts: only **Vite + Next.js** are
  default-suite-proven; **Astro & Remix HMR ✗**, **Qwik dev-boot ✗**,
  **Nuxt HMR ~**; require()-parity stated raw (55% @8k, 43% @100k) with
  the tiered 85% shown only alongside its exclusion list. No "should work"
  language.
- README gains a `## Compatibility` scoreboard mirroring the same tiers.

### C2 — Stop gaming the gate  ·  commit `f982294`
- `vitest.config.mjs`: removed the argv-reshaping — no more single-file
  narrowing under `-t <framework>` (which dodged a `grep -E skipped`
  gate) and no more force-setting `WC_RUN_BROWSER_BOOT=1` on the bare
  `vitest run`. Verified: `grep -cE 'process.argv|detectFrameworkFocus|
  isBareFrameworkBootInvocation|env.WC_RUN_BROWSER_BOOT *='` → **0**.
- Root `npm test`: the `echo "..." && exit 1` stub is replaced with a
  real `vitest run` entrypoint. (Root `package.json` is `.gitignore`d —
  `.gitignore:35` — so this is a local-working-tree fix; the *tracked*
  canonical entrypoint `packages/webcontainer/package.json` already had an
  honest `"test": "vitest run"`.)

### C3 — Honest framework proofs  ·  commit `cf54927`
- Astro/SvelteKit/Qwik/Remix/Nuxt browser-boots: kept opt-in (they are
  expensive Playwright e2e; ungating would make the default suite red on
  the known-broken Qwik boot) and **marked ~/✗ at their real status in the
  scoreboard** — the criterion's explicit "OR mark them" branch.
- `e2e-framework-boot.test.ts`: the dead hardcoded `/tmp/framework-fixtures`
  path is now overridable via `WC_FRAMEWORK_FIXTURES`, and opting in
  without a fixtures dir emits a loud `console.warn` that every framework
  will be **SKIPPED, not passed**. Verified it loads and skips cleanly
  (8 visible skips).

### C4 — Kill silent-green  ·  commit `0be081d`
- `npm-install.test.ts`: the 6 `if (!online) return;` guards (green while
  asserting nothing when offline) → `ctx.skip('npm registry unreachable
  (offline)')`.
- `benchmark.test.ts`: `expect(true).toBe(true)` → a real assertion (the
  kernel WASM the suite measures must exist and be >50 KB).
- Verified the other Agent-flagged `if(!x) return` sites are **not**
  silent-green: `http`/`ws`/`phase5`/`parity-builtins` narrow after a real
  `expect()`; the pg/tls/integrated relay suites already gate their
  `describe` with `skipIf(!RUN)` on collection-time deps (visible skips
  when fixtures absent).

### C5 — Cheap real defects, each with a default-suite regression test  ·  commit `6c444ab`
- `auth.loggedIn()`: was `new Promise(() => {})` (never settles — deadlocks
  every awaiting caller) while its docstring claimed it resolves. Now
  `Promise.resolve()`, matching the docstring. Lock:
  `tests/auth-loggedin-contract.test.ts` (races against a 1s timeout).
- `spawn({ output: false })`: was silently ignored; now suppresses output
  (threaded `WorkerManager.spawn` → `ContainerProcess`). Lock:
  `stackblitz-parity-process.test.ts` "output:false suppresses stdout
  (control run still emits it)".
- `spawn({ terminal: {cols,rows} })`: was hardcoded 80×24; now honored at
  spawn. Lock: same file, terminal-size cases.
- `export({ format: 'binary' })` / `mount(binary)`: were emitting/consuming
  `JSON.stringify(tree)` bytes masquerading as a `@webcontainer/snapshot`.
  Now **throw a clear "unsupported"** (StackBlitz's opaque binary format
  isn't implemented; use json/zip/getPersistence). Locks rewritten in
  `stackblitz-parity-api.test.ts` (the old tests that enshrined the lie
  now assert the throw). 38/38 across the three files pass.

### C6 — Raise the parity floor, reported honestly  ·  commit `18b45f7`
- `docs/REQUIRE-PARITY.md`: one reference superseding the contradictory
  `MEGA-MATRIX-*` docs. States the definition-of-pass (`require()` didn't
  throw, Node-sim, `--ignore-scripts`), reports **raw AND tiered** rates
  side by side, names the tiered exclusions (hangs + no-CJS-entry) and
  their share, and flags every projection (top-100k ≥85%, DOM-stubs
  92-96%) as **not a measurement**.
- **Live measurement (this pass, on `binyu@server`):** hydrated the top-100
  download-ranked packages and ran the real `npm-mega-matrix` probe over
  them → **98 passed / 2 skipped / 0 failed** (100% raw among probeable).
  The 2 skips are exactly the named structural exclusions: `@babel/runtime`
  (no CJS entry) and `csstype` (type-only). This is the *easy head* of the
  curve and is reported as such — it does **not** contradict the ~43–57%
  raw-at-scale reality; it confirms the tiered methodology.
- No new large sweep was launched (>2k-package sweeps are OOM-gated on the
  small host). "Improving the raw floor" is scoped as honest reporting +
  a reproducible bounded measurement, not a projection.

### C7 — Isolation honesty  ·  commit `f59e953` (with C1)
- README now states plainly, at the top, that it is **"Drop-in on API
  *shape*, not on security posture"**: `WebContainer.boot()` runs guest
  code in the host page's JS realm and is **not** safe-by-default;
  untrusted/AI code must use `bootIsolated()`. The pre-existing
  "⚠ Security: this is NOT a sandbox" section reinforces it, and the
  Compatibility table carries an explicit isolation ⚠ row.

## What this pass did NOT do (honest scope)

- Did not move the raw long-tail require()-parity number (that needs a
  deliberate, authorized, OOM-capped sweep + kernel frontier work).
- Did not fix the 4 pre-existing failures above (out of scope; unrelated
  to the credibility gap).
- Did not fix Astro/Remix HMR, Qwik boot, or Nuxt HMR — instead marked
  them at their true status so the scoreboard stops lying.
- Did not implement StackBlitz binary-snapshot interchange — chose the
  honest "throws unsupported" over JSON-in-disguise.
