# P7a — the gate flake: three causes behind one symptom

**Status: RESOLVED 2026-07-28.** 5 consecutive green `gate:matrix` runs on
binyu@server after the fixes below (series 5). Full suite 168 files / 3233
tests / 0 failed on the same commit.

## Symptom

`npm run gate:matrix` went red roughly 1 run in 5, always on a different row,
and the summary printed only a count. A re-run usually passed, so every red
was undiagnosable after the fact.

## Why it stayed unexplained so long

The reds carried no page state. P5b had built
`tests/helpers/browser-result.ts` specifically to dump the page's last
`#result` on timeout — and **no gated row was ever migrated to it**. All 13
still called `page.waitForFunction` directly. The helper existed, was
documented, and did nothing. Nothing below was findable until 10 rows were
migrated (commit f023c9d).

## Cause 1 — demo results were not sticky

Every demo page routes progress notes AND its `unhandledrejection` listener
through the same writer that publishes the final result:

```js
function log(msg) { ...; setResult({ status: 'progress', last: msg }); }
window.addEventListener('unhandledrejection', (e) => log(...));
```

A rejection arriving after `{ok:...}` was published overwrote the finished
result with a progress blob, so the poller **waited out its full budget on a
run that had already succeeded**.

Why it surfaced only now: the pre-migration tests passed playwright options in
the 2nd argument position, so options were dropped and polling fell back to
rAF (~16ms) — narrow enough to usually catch the terminal payload before it was
clobbered. Honouring the declared 500ms interval widened the window.

**This means the previous greens were not evidence of correctness.** The astro
row's 5/5 depended on sampling a ~16ms race window; it went to 4/5 FAILING once
polling was honest, then back to green once the race was actually fixed.

Fix: `setResult` latches — once a payload carrying `ok` is published, later
writes are ignored. 24 pages.

## Cause 2 — 13 rows raced on one Vite dep cache

Every gated row spawns its own `npx vite` with `cwd=demo/`, so all share
`demo/node_modules/.vite`. When that cache is stale — as it is on the first
gate run after any `dist/` rebuild — six or seven servers re-optimize into the
same directory. Vite renames `deps_temp_<hash>` over `deps` atomically; one
racer wins and the losers wait on a bundle swapped underneath them. The page
never receives its module and `#result` sits at `PENDING` (observed once for a
full 900 s). A leftover `deps_temp_2b6a53f1` was still on disk as evidence.

Fix: the gate runs `vite optimize --force` once before spawning vitest, so no
row needs to optimize. A failed warm is reported, not assumed.

## Cause 3 — `npm install` exited 0 with a missing dependency (product defect)

Three rows failed together while reporting:

```
npm install ok
build exit=0
Cannot find module '@rolldown/pluginutils'
  Require stack: /home/project/node_modules/@vitejs/plugin-react/dist
```

`src/package-fetcher.ts` wrapped every registry fetch in
`catch { return null }`, commented "Package not found — skip it". A 429, 5xx,
timeout or reset was therefore indistinguishable from genuine absence, and the
crawler then marked the name `fetched` so it was never retried. The resolver
built a tree without the package and the install reported success; the gap
surfaced much later, far from its cause, as a require failure.

Concurrency exposed it: parallel installs pressured the registry enough for one
transitive dep to return non-200, so only that run shipped a hole. **Any
in-container npm install under load could hit this**, which makes it a parity
defect — real npm does not silently omit a dependency.

Fix: 404 still skips; anything else retries with backoff then throws, naming
the package. Locked by `tests/regression-npm-partial-install.test.ts`;
red-proven by restoring the swallow (3 of 4 tests fail, including
`promise resolved instead of rejecting`).

## Gate hardening kept

- FAIL now names the failing rows and writes `.gate-matrix-last-failure.log`.
  A red that says only "3 rows regressed" forces a re-run to diagnose, and
  these rows are flaky enough that the re-run can come back green.
- No retries were added anywhere. A retry that hides a real 1-in-4 regression
  is worse than the flake.

## Open, found here, NOT fixed

The astro fixture emits a genuine runtime crash — `Cannot read properties of
undefined (reading 'transformers')` in `@shikijs/core`, reached through Astro's
`getViteErrorPayload` error-overlay path. The row passes because the boot and
HTTP assertions hold; this fires on Astro's error path. Belongs to P7b.
