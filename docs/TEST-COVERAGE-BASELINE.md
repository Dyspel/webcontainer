# Test Coverage Baseline

_Status: tooling landed; numbers below are a **subset baseline**, not full coverage._
_Date: 2026-06-05 · Package: `packages/webcontainer` · Criterion #5 (code half)_

## Tooling now in place

- **`@vitest/coverage-v8` `^4`** added to `devDependencies` (matches the installed
  `vitest` major, 4.x — measured against `vitest@4.1.7` / `@vitest/coverage-v8@4.1.8`).
- **`vitest.config.ts`** carries a `test.coverage` block:
  - `provider: 'v8'`
  - `include: ['worker/**', 'src/**']`
  - `exclude: ['tests/**', '**/__tests__/**', '**/*.d.ts', '**/node_modules/**']`
  - `reporter: ['text', 'json-summary', 'lcov']`
  - `reportsDirectory: 'coverage'`
- **`npm run coverage`** script (`vitest run --coverage`). Generated `coverage/`
  output is gitignored.

## Subset baseline (NOT full coverage)

The full test suite contains slow browser-boot / e2e / fixture-driven
(mega-matrix) tests that are unsuitable for a fast, deterministic coverage
gate. This baseline was measured over a **curated set of 11 pure unit/contract
test files** so it can run in seconds in CI:

```
tests/buffer.test.ts          tests/esm-transform.test.ts
tests/events.test.ts          tests/module-source-prep.test.ts
tests/stream.test.ts          tests/resolve-exports.test.ts
tests/util.test.ts            tests/assert-module.test.ts
tests/path-trailing-slash.test.ts   tests/crypto.test.ts
tests/regression-npm-require-fixes.test.ts
```

### Overall (subset baseline)

| Metric     | %      | covered / total |
| ---------- | ------ | --------------- |
| Lines      | 16.98% | 2180 / 12837    |
| Branches   | 13.84% | 1148 / 8292     |
| Functions  | 11.01% | 309 / 2806      |
| Statements | 15.98% | 2423 / 15160    |

**Files run: 11** (curated fast unit/contract subset). These percentages are a
floor measured from a deliberately small slice — they are a **starting baseline
for the ratchet**, not the project's true coverage. Running the broader suite
(integration + mega-matrix) exercises far more of `worker/**`, but is too slow
and non-deterministic to gate on directly.

### By area (subset baseline, line %)

| Area               | Lines % | covered / total |
| ------------------ | ------- | --------------- |
| `worker/` (root)   | 40.1%   | 895 / 2232      |
| `worker/builtins/` | 19.5%   | 1153 / 5905     |
| `worker/js-engine/`| 0.0%    | 0 / 404         |
| `src/`             | 3.1%    | 132 / 4296      |

`src/**` and `worker/js-engine/**` are near-zero here because the curated subset
is worker-builtin / contract focused; the host-facing `src/**` surface and the
QuickJS engine glue are exercised mainly by the browser-boot and e2e tests that
this subset deliberately excludes.

## Module gaps — 0/1-test modules

These modules have little-to-no direct unit coverage (effectively 0 or 1
dedicated test) and are the highest-value targets for new contract tests:

- `worker/module-eval-diagnostics.ts`
- `worker/worker-file-hook.ts`
- `worker/builtins/crypto-rsa.ts`
- `worker/kernel-rpc-adapter.ts`
- `worker/import-esm-bridge.ts`

## Skipped tests

There is a meaningful population of skipped/quarantined specs across the suite
(tracked figure from prior parity sessions: **~74 files carrying a skip**).
A fresh scan of `tests/` + `worker/__tests__/` on this branch finds **56 files**
using `it.skip` / `test.skip` / `describe.skip` / `.todo` (64 total occurrences);
the repo has drifted since the 74 figure was recorded. Either way, these skips
hide real coverage debt and should be triaged as part of the ratchet rollout —
each un-skip either restores coverage or documents an accepted gap.

## Expansion recommendations

1. **Instrument — done.** `@vitest/coverage-v8` + `npm run coverage` + reporters
   are wired. (CI yaml intentionally not wired here.)
2. **Ratchet in CI.** Add a coverage floor on the curated fast subset and ratchet
   it upward over time (fail the build if line/branch/function % regresses below
   the recorded baseline). Start at the numbers above.
3. **Promote the mega-matrix top-1000 as a gate.** The mega-matrix top-1000 probe
   is the strongest real-world signal we have; gate on its pass rate (currently
   tracked separately) alongside the unit-coverage floor.
4. **Fill the module gaps.** Add direct contract tests for the five 0/1-test
   modules listed above (start with `kernel-rpc-adapter` and `import-esm-bridge`,
   which are central to the require/resolve path).
5. **Property-test the evaluator.** The module evaluator / require resolver is the
   highest-leverage surface; property-based tests (random valid/invalid specifiers,
   relative/extensionless/exports-map permutations) would catch resolution
   regressions the example-driven tests miss.
6. **Un-skip triage.** Work down the skipped-test population; each restores coverage
   or formally documents an accepted gap.
