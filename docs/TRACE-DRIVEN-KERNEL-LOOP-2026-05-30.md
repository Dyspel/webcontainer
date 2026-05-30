# Trace-driven kernel iteration loop

The mega-matrix is now an explicit feedback loop: every run produces
structured traces that drive the next kernel change. This doc walks
through the pipeline and the first iteration that ran end-to-end.

## Pipeline

1. **Probe** — `tests/npm-mega-matrix.test.ts` calls `require(<pkg>)`
   in a fresh kernel per package. The probe records:
   `{ slug, pkg, ok, esm?, err, category, signature, durationMs }`
   per package and appends one JSONL line per test to
   `WC_MEGA_MATRIX_OUT`. Append-per-test instead of aggregate-on-exit
   because vitest 4.x's worker pool eats `afterAll` + `beforeExit`
   hooks; only inline writes are durable across cascade-traps.

2. **Classify** — every failure gets a category and a signature:
   - `MISSING_MODULE` → missing module name (hydration debt)
   - `ESM_TOKEN`, `PARSE_ERROR`, `WASM_UNREACHABLE`
   - `UNDEFINED_PROPERTY` → the missing property name
   - `NOT_A_FUNCTION` → the offending callee
   - `CTOR_WITHOUT_NEW`, `PROCESS_BINDING`, `MODULE_PRIVATE`,
     `VFS_LIMIT`, `TIMEOUT`, `OTHER`
   The signature lets the analyzer cluster same-root-cause failures
   across hundreds of packages.

3. **Analyze** — `scripts/analyze-mega-traces.mjs` reads all shard
   JSONL chunks, joins each failure against the manifest's
   download-rank, weights by `1 / (1 + rank/1000)` so top-1000 fixes
   count more than top-100k fixes. Output: failures-by-category,
   sub-buckets per signature, "highest-leverage" list ordered by
   weighted impact, plus top-10 slowest passes.

4. **Investigate + verify** — a workflow (one agent per failure
   signature) reads the offending package source and the kernel,
   proposes a concrete fix with a before/after snippet, then 3-lens
   adversarial verify (`correctness`, `invariants`, `breakage`).
   Only proposals with zero refutations land. Synthesizer emits a
   single coherent change-set with an apply-order.

5. **Apply + rerun** — apply the change-set, rerun the same slice,
   diff pass rate. Loop.

## v1 → v5 iteration log

```
v1 baseline (top-1000):                        924 passed / 40 failed / 36 skipped — 95.85%
v2 + globalPaths + DOMParser/XMLSerializer:    925 passed / 39 failed                — 95.95% (+1)
v3 + document.implementation:                  926 passed / 38 failed                — 96.06% (+1)
v4 + 6 workflow-vetted kernel fixes:           577 passed / 387 failed               — 59.85% (REGRESSION)
v5 + async-hook-jl/cls-hooked cascade-skip:    [in progress]
```

The v4 regression is itself a perfect demonstration of the loop:
the analyzer surfaced a brand-new dominant signature
(`Maximum call stack size exceeded` 350× starting at rank 600 — but
NOT starting at rank 0) within minutes of the run finishing. Tracing
the cluster's first failure (`async-hook-jl@600`) to its package
source identified the cascade trigger: `async-hook-jl` monkey-patches
global `setTimeout`/`setImmediate`/`Promise` at require-time, and
since the patches live on the vitest worker's globalThis (not inside
the WASM module), the cascade-guard refresh every 25 tests can't
release them. Without the trace categorizer surfacing
"rank-clustered new signature", the regression would have looked
like 350 unrelated failures.

## Files

- `tests/npm-mega-matrix.test.ts` — probe + per-test JSONL append
- `scripts/analyze-mega-traces.mjs` — leverage-weighted bucket report
- `scripts/run-mega-matrix.sh` — multi-shard runner; emits traces
  per chunk and calls analyzer at the end of every run
- `.claude/.../workflows/scripts/mega-trace-kernel-fixes-*.js` —
  the investigate + adversarial-verify workflow script

## Notes on iteration speed

- A full top-1000 slice runs in ~5–9 min single-shard. That's the
  inner loop. Top-100k under sharded layout is ~30 min; 1M is the
  outer loop (wall-clock days for hydration).
- Adversarial 3-lens verify caught zero refutes ≠ "no risk".
  Cascade-trigger packages (async-hook-jl, cls-hooked) load fine
  in isolation but poison the shared vitest worker. The lens design
  should be extended to include `isolation` — does the fix let any
  package install global side effects?
- Run a 30-package smoke before committing 8 fixes at once. The
  smoke would have caught a top-30 regression but not the rank-600
  cascade — for late-rank regressions, the trace pipeline is the
  detector.
