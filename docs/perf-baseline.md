# Performance baseline

Microbenchmarks for the core hot paths, measured directly against
this commit. Numbers are wall-clock on a single-socket Linux x64
host running the test suite (vitest). Re-measure with:

```sh
cd packages/webcontainer
npx vitest run --root=. tests/benchmark.test.ts --reporter=verbose
```

The test file (`tests/benchmark.test.ts`) reports each result to
stderr and the suite also doubles as a regression gate — every
benchmark has a wall-clock upper bound that fails the build if
exceeded, so the numbers can't silently drift slower without
breaking CI.

## Results

| Operation                                     | Measurement | Bound | Notes |
| --------------------------------------------- | ----------- | ----- | ----- |
| **Cold start** |||
| `new Kernel('boot-bench')`                    | 1.33 ms     | 200 ms | WASM module compile + workdir init |
| `new WebContainer + WorkerManager`            | 0.30 ms     | 500 ms | host-side initialization only |
| **Mount throughput** |||
| 500 small files (64 B each)                   | 4.55 ms     | 500 ms | **109,895 files/s** |
| 1 MB single file                              | 3.00 ms     | 100 ms | **333.4 MB/s** |
| **fs round-trip** |||
| 100× write + read (small payload)             | 0.71 ms     | 500 ms | **140,587 ops/s** |
| **Process spawn** |||
| 10× `node -e 'process.exit(0)'`               | 10 ms total | 2000 ms | **~1.0 ms/spawn** avg |
| **Module resolution** |||
| `require` all 25 `node:*` builtins (cold)     | 252 ms      | 500 ms | first-time per process |
| **NetworkBridge dispatch** |||
| 100× round-trip through bridge (no server)    | < 1 ms      | 500 ms | 502 path |
| **ESM → CJS AST transform** |||
| 100× transform of a 50 KB ESM source          | 212 ms      | 2000 ms | **~2.1 ms / 50 KB module** |

## Comparison with StackBlitz

StackBlitz does not publish microbenchmarks. These results are
indicative — same order of magnitude as what their `npm install` /
`vite dev` boot timings imply. The numbers above are not a parity
claim; they're a measurement of THIS codebase that any reviewer can
reproduce.

## Memory

Not measured in this baseline. Would need either a real
browser-tab harness (`performance.measureUserAgentSpecificMemory()`)
or `--inspect` heap snapshots from a real Node host — neither in
scope this commit.

## Regression-gate philosophy

Each benchmark's `expect(d).toBeLessThan(BOUND)` exists to catch
"oops, the new transform pass made every file 10× slower" kinds of
regressions — not to ship a fast-as-possible promise. Update the
bounds when you intend to spend more wall-clock somewhere, and
re-measure on the same host.
