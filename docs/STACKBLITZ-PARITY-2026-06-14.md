# StackBlitz npm-require parity push — 2026-06-14

Session goal: drive the npm-`require()` parity push on `parity/close-require-gaps` to a
definitive, defensible number, in six phases. Builds on the 8 fix commits already on the
branch. Companion to `docs/STACKBLITZ-PARITY-2026-06-02.md`.

## Outcome

| Phase | What | Result |
|---|---|---|
| 1 | Definitive new-kernel number, 8,000-pkg sample (incl. hangs) | **55.34%** raw (4,427/8,000). Of failures: 44% hang/OOM, 39% hydration, 17% genuine correctness → kernel correctness on loadable-non-hang ≈ **92%** |
| 2 | Matched old-vs-new diff (revert 4 kernel files to `9fd3371`, same sample) | **+213 fixed, 0 regressions** on 6,264 matched slugs; 65.77% → 69.17%. Kernel fixes strictly net-positive |
| 3 | Hydration backfill + reprobe (2k slice) | Genuine-peer MISSING drop **77.3%** (34/44, ≥60% target). Surfaced that MISSING_MODULE conflates missing-peer with **NO_CJS_ENTRY** |
| 4 | Trace-driven frontier loop (4 DOM fixes + 1 exclusion) | Determinate matched rate 67.08% → **71.34%** (NET +241 all-work, +57 Phase-4). **Found & fixed 2 real regressions** (see below). 20/20 tests, tsc delta 0 |
| 5 | Scale to top-25k download-ranked | **85.33% kernel-capability** (excl hangs + no-CJS-entry), 64.45% determinate, 57.52% raw, on 9,827 captured. Required a harness timeout fix to complete |
| 6 | Land it | This doc + memory + green gates |

## Headline: parity is tiered, and the raw rate understates the kernel

The single most important finding is that a flat "pass rate" is misleading for a require()
probe over the long tail. Three structural, **non-kernel** factors depress it and grow with
download rank:

1. **Uninterruptible `require()` hangs** — synchronous CPU-spin / blocking requires that
   never return. They produce no result frame (EMPTY). Infrastructure, not a kernel bug.
2. **No CJS entry** — ESM-only / bin-only / types-only / wasm packages that *cannot* be
   `require()`'d as CommonJS by definition. ~22% of the deep corpus.
3. **Unmet external peers** — corpus/hydration gaps, not kernel gaps.

Excluding (1) and (2) gives the **kernel-capability** rate — "of packages that have a CJS
entry and don't hang, what fraction does the kernel `require()`?":

| corpus | kernel-capability |
|---|---|
| top-1,000 | ~93% |
| **top-10k (this run)** | **85.33%** |

The genuine kernel-addressable residual across the top-10k is small: ~972 / 9,827 (~10%) —
445 EXT_PEER (mostly hydration), 292 OTHER, 105 PARSE_ERROR, 66 UNDEFINED_PROPERTY,
48 NOT_A_FUNCTION, 16 ESM_TOKEN.

## Kernel patches landed this session (`worker/node-runtime.ts`, all additive)

The Phase-4 trace loop surfaced and fixed the next frontier of DOM/Web-API gaps. All are
inert `typeof X === 'undefined'` global stubs (regression-free by construction) **except**
the `document.querySelector` change and the deliberately-excluded `HTMLTemplateElement`:

1. **Fix 8 — style target.** `document.querySelector`/`getElementsByTagName` resolve the
   `head`/`body`/`html` singletons (and `#`/`.`/`:root` forms) to the real stub elements, so
   style-loader / insert-css find a mount point (was "Couldn't find a style target").
2. **Fix 9 — customElements registry.** Inert `define`/`get`/`whenDefined`/`upgrade` so
   web-component packages load (was "customElements is not defined").
3. **Fix 10 — class globals.** `HTMLInputElement`…, observers (Resize/Intersection/Mutation),
   `Image`, `CSSStyleSheet` (with insertRule/replace/replaceSync) — subclassable + inert.
4. **Fix 11 — Document/screen/manipulators.** Capital-D `Document`/`DocumentType`/`Text`
   ctors, `window.screen`, modern ChildNode manipulators (prepend/append/before/after/…).
5. **Fix 12 — HTMLTemplateElement EXCLUSION (a fix that is a *removal*).** Merely *defining*
   `HTMLTemplateElement` flips React-DOM / @storybook/components onto their `<template>`-based
   HTML path, which then reads `document.createElement('template').content` — a
   DocumentFragment the element stub doesn't carry — and crashes at load. Bisected to exactly
   this global. Excluded; reverts to its pre-stub (undefined) state. Locked by a test.

All locked by `tests/regression-npm-require-fixes.test.ts` (Fix 8–12) → **20/20 pass**.

## Harness fix (`scripts/run-mega-matrix.sh`) — per-chunk `RuntimeMaxSec`

The MemoryMax cgroup only kills **memory-growth** hangs (they OOM). CPU-spin / blocking
requires never allocate, never OOM, and pinned a shard's chunk **forever** — throughput on
the 25k slice decayed to 0.38/s and two earlier attempts died. Fix: add per-chunk
`RuntimeMaxSec` to the systemd `--scope` wrap, so systemd SIGTERM→SIGKILLs the *entire scope
cgroup* after a wall-clock cap regardless of process-tree shape. The run then completed (all
shards 98/98) and EMPTY became *bounded* (1,057) instead of unbounded permanent stalls. This
is a durable improvement — every future mega-run is now guaranteed terminable.

## Methodology (the part worth keeping)

- **Hang-noise filtering.** A naive matched diff over two full mega-runs showed −102
  "regressions"; 95.8% were uninterruptible hangs (EMPTY records burning 40s–20min), not
  code. *Always* exclude slugs that were EMPTY/hang in either run before computing a matched
  NET — the raw matched diff carries a ~2–3% phantom-regression floor.
- **Deterministic controlled A/B for attribution.** To attribute a code delta, run
  fixes-in vs fixes-reverted (`git stash`) on a small manifest, 3× each. Only stable flips
  (FFF vs PPP) are real. This is how the 7 apparent Phase-4 regressions collapsed to 2 real
  ones, which a binary bisect then pinned to a single global.
- **NO_CJS_ENTRY decomposition.** MISSING_MODULE conflates "missing external peer" with
  "package has no CJS entry". Classify by whether the missing module is the package's own
  slug / a relative path (→ NO_CJS_ENTRY, structural) vs a different package (→ EXT_PEER,
  addressable). Tooling: `scripts/scale-report.mjs`.

## Evidence (durable, on /data2)

- `/data2/PHASE1-RESULT.md` … `/data2/PHASE5-RESULT.md`
- Raw run dirs: `/data2/mega-verify-v17`, `-v17-OLD`, `-v18-nonhang`, `-scale`
- Report tool: `scripts/scale-report.mjs`; aggregate/diff: `scripts/aggregate-mega-results.mjs`

## Gates

- `cd packages/webcontainer && npx tsc --noEmit` → 20 errors, **delta 0** (all pre-existing
  in `worker/builtins/*` + one Generator cast in `node-runtime.ts`; present with and without
  this session's edits).
- `npx vitest run tests/regression-npm-require-fixes.test.ts` → **20/20 pass**.

Commits are intentionally **deferred for human review** (the tiered-number framing and the
harness change warrant a look). No push / PR opened.
