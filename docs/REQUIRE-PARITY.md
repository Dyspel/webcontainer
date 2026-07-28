# npm `require()` parity — the honest number

One reference that supersedes the scattered, mutually-contradicting
`MEGA-MATRIX-*` docs. It states the definition of "pass", reports the
**raw** rate and the **tiered** rate side by side, names exactly what the
tiered rate excludes, and flags every figure that is a projection rather
than a measurement.

## Definition of "pass" (read this first)

In **every** mega-matrix run, PASS means exactly one thing:

> `require(pkg)` (or a dynamic `import()` fallback) returned **without
> throwing and without returning null**, inside a **Node-hosted kernel
> simulation** (vitest worker realm, not a browser), with
> **`--ignore-scripts`** (so `postinstall` never ran and native bindings
> were never built).

This is the **weakest defensible** compatibility signal. It does **not**
mean the package ran, produced correct output, or that `npm install`
completed. A require()-only probe passes trivially for the utility
libraries that dominate the top of the download curve.

## Raw vs tiered — both numbers, one table

| Corpus (download-ranked) | **Raw** pass | Determinate | "Kernel-capability" (tiered) |
| ------------------------ | :----------: | :---------: | :--------------------------: |
| top-1,000                | 95.85%       | —           | ~93% |
| top-5,000                | 64.7%        | —           | — |
| top-8,000                | **55.34%**   | —           | — |
| top-10,000               | 52.6%        | —           | — |
| top-20,000               | 46.1%        | —           | — |
| top-25,000               | **57.52%**   | 64.45%      | 85.33% |
| top-50,000               | 40.1%        | —           | — |
| top-100,000              | **43.2%**    | —           | — |

The raw rate **falls monotonically** as the corpus broadens
(95.85% → 55% → 43%). The high numbers come from the download-weighted
head, dominated by trivial utilities that import anywhere.

## What the "kernel-capability" tier excludes (named)

The 85.33% figure at top-25k is **not** the rate a user sees. It is
computed after removing two categories from the denominator:

1. **Uninterruptible `require()` hangs** — synchronous CPU-spin / blocking
   requires that never return (no result frame). ~44% of one sample's
   failures. Infrastructure, not a kernel bug — but still a package a user
   cannot `require()`.
2. **No-CJS-entry** packages — ESM-only / bin-only / types-only / wasm
   packages that cannot be `require()`'d as CommonJS by definition. ~22%
   of the deep corpus.

Both are legitimately "not a kernel correctness bug." But they are
**subtracted from the denominator**, which is why the tiered rate is far
above the raw rate. Quote both, or neither.

## Systematic non-starters (whole categories that fail)

Native/binary modules (`sharp`, `canvas`, `better-sqlite3`, rollup/swc
arch bindings), postinstall-dependent packages, daemon/spawn-heavy tooling
(`nx`, `lerna`), `process.binding`-based bin scripts (Prisma), and
packages that write `>50MB` to the VFS.

## Figures that are PROJECTIONS, not measurements

Flagged so they are never quoted as measured:

- **"top-100k ≥ 85%"** — `STACKBLITZ-PARITY-2026-06-02.md` marks its own
  Exit #3 as **"PARTIAL (projection)"**; the only real measurement there
  is a 2,400-package slice. The full-100k push was "blocked by wall-clock
  hydration."
- **"top-100k = 92–96%"** (`MEGA-MATRIX-DOM-STUBS`) — a projection off the
  top-1,000 slice, **directly contradicted** by every actual 100k run
  (43.2%).
- **"~76% if MISSING_MODULE were closed"** (`MEGA-MATRIX-V6`) —
  hypothetical, never measured.

Known cross-doc contradictions (why a single reference was needed):
curated-12k **85.8% → "71.8% post-fixes"** on the same corpus; V7→V8
landed *more* kernel fixes yet got *fewer* absolute passes
(11,968 → 11,783); an early cgroup harness bug "silently reported 0/0/0
while claiming progress."

## Reproducing / improving the number

Harness: `scripts/run-mega-matrix.sh` + `scripts/scale-report.mjs`
(tiering) + `scripts/aggregate-mega-results.mjs` (diff). Evidence dirs
live on `/data2` (`mega-verify-v17*`, `-scale`).

**This credibility pass did not launch a new sweep.** Large sweeps
(>2k packages) have OOM'd the host and are gated behind explicit
authorization + tighter caps. Improving the raw floor is real work
(closing the EXT_PEER/hydration and NO_CJS_ENTRY frontier) but it must be
run deliberately, not opportunistically — and its result must be reported
raw-and-tiered, per the table above, with no projection dressed up as a
measurement.


## P6b — measured require() floor over a bounded corpus (2026-07-27)

Measured on binyu@server. **Definition of pass**, identical to the rates above
so the numbers are comparable: `require(pkg)` returns non-null without
throwing, with `--ignore-scripts` (postinstall never ran, native bindings never
built). It does not mean the package *works*.

**Corpus**: a deterministic stride sample of the 20,192-entry manifest —
119 packages hydrated with `npm install <pkg> --ignore-scripts`, so real
dependency trees are present. 99 attempted; the rest are the mega-matrix's
own documented exclusions (`@types/*`, packages with no runtime entry).
Driven by `tests/npm-mega-matrix.test.ts`, the same harness the suite uses.

### Before / after

| | before | after |
|---|---|---|
| RAW pass | **79/99 = 79.8%** | **80/99 = 80.8%** |
| Parity-adjusted (see below) | **79/82 = 96.3%** | **80/82 = 97.6%** |
| Failures attributable to this runtime | **3** | **2** |

The fix between the two runs: `process.getBuiltinModule` (commit below), which
recovered `@mikro-orm/mongodb`. Locked by
`tests/regression-process-getbuiltinmodule.test.ts` in the default suite;
proven RED by removing the wiring and watching 3 of its 5 tests fail with the
original `AsyncLocalStorage not available`.

Full suite on the same commit: **167 files, 3226 tests passed, 0 failed.**

### Why "parity-adjusted" is the number that means something

A raw pass rate over an npm sample is mostly a measure of *npm*. 17 of the 20
before-run failures fail on **real Node too**, given the identical fixture
directory — verified by re-running each through the host's `node`
(`scripts/differential-vs-node.mjs`):

- published with no runtime entry at all (`@rippro/judge`, `@pacaf/wizard-ux`)
- an `exports` map with no main export (`shoal-web-sdk`, `strapi-plugin-embeddings`)
- a `main` pointing at a file absent from the tarball
- a dependency their own package.json never declared (`recoil-toolkit` → `react-dom`)

Counting those against this runtime understates parity. Only a package real
Node loads and this runtime does not is a defect here.

### The 2 that remain

- `@node-rs/jsonwebtoken` — native `.node` binding. Shared limit with
  StackBlitz; no WASM build ships. Not fixable here.
- `unrun` — `TypeError: Cannot read properties of undefined (reading
  'prototype')`. Genuine, unfixed, not yet root-caused.

### Two void runs, kept on the record

Neither produced a usable number, and both are recorded because each looked
plausible at first:

1. **A bespoke Node-host driver returned 0/40, all `module-not-found`.** The
   listing used `find -type f -size -1M`; GNU find rounds sizes *up* to the
   unit, so `-1M` matches only 0-byte files and every package mounted with
   **zero files**. Verified: `find -type f` → 8 files, `-size -1M` → 0. An
   earlier revision of this document blamed a 150-file truncation for dropping
   the entry named by `main` — **that diagnosis was wrong**, and it is
   corrected here rather than deleted, because it was plausible, specific, and
   committed. The only reason it surfaced is that 0% is not a believable
   floor; a defect yielding 60% instead of 75% would have been published as
   fact. That driver was deleted outright, not repaired: diagnosis showed it
   killed its own host process mid-run, at exit code 0, on a trivial
   `console.log` guest as readily as on real packages.
2. **A pack-only corpus scored 20/99.** 68 of the 79 failures were a missing
   *dependency* (`axios`, `@angular/core`, `lru-cache`) because `npm pack`
   ships a tarball with no dependency tree. That measured the hydrator.
   `scripts/analyze-floor-trace.mjs` now always splits "package itself would
   not load" from "a dependency was absent" and refuses to endorse a trace
   where the latter exceeds 20% of attempts.

The published rates elsewhere in this document (95.85% top-1k, 55.34% top-8k,
57.52% top-25k, 43.2% top-100k) are unchanged and still come from the earlier
sweeps cited above. The bounded corpus is a different, much smaller sample and
its numbers are not a replacement for them.
