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
