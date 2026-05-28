# npm mega-matrix 1M-scale results — 2026-05-28

First measurements against the 1M-package manifest (sorted by npm
weekly downloads).

## Infrastructure

- **Manifest**: 1,000,000 packages (top 33,665 by downloads + 966k tail)
- **Source**: all-the-package-names (4,093,249 npm packages total)
- **Storage**: /data2 (9.1TB) — required to mount the additional disk
- **Fixtures hydrated**: 52,274 (top by downloads + framework set)

## Top 5k pass rate

Tested against `npm-manifest-1m-top5k.json` (top 5,000 packages by
weekly downloads — includes the most-downloaded packages on npm):

```
passed:  2,575
failed:  1,406
skipped:   319
tested:  3,981
rate:    64.7%
```

7 of 8 shards completed in 50 min before the last shard hung on a
heavy package and was killed.

## Comparison with smaller corpora

| Corpus | Tested | Pass rate |
|--------|--------|-----------|
| Curated 12k (handpicked top-downloads) | 9,750 | 85.8% |
| Curated 12k post-fixes | 11,609 | 71.8% |
| Top 5k by raw downloads (this run) | 3,981 | **64.7%** |
| Full 20k (curated + registry sweep) | 12,011 | 69.6% |

The "top 5k by raw downloads" has many transitive utilities
(`@types/*` stripped, but `is-buffer`, `is-plain-obj`, `is-stream`,
many tiny `ansi-*` etc.) plus heavyweight framework-internal packages
(`@aws-sdk/*`, `@babel/*`, `@nestjs/*`). The mix is harder than a
hand-curated top-downloads list.

## Path to 85%+

To improve pass rate on the 1M corpus, the next iterations need:
1. Address the ~770 packages that hung mid-test (likely WASM unreachable traps)
2. Better handling of heavy framework-internal packages
3. Fixture-level peer dep coverage (--shamefully-hoist already enabled)
4. Specialized stubs for common patterns in `@aws-sdk/*` etc.

## Run parameters

```bash
WC_MANIFEST_PATH=packages/webcontainer/tests/fixtures/npm-manifest-1m-top5k.json \
WC_FIXTURES_ROOT=/home/binyu/top100-fixtures \
N=8 SHARD_MEM_MAX=12G MEGA_CHUNK_SIZE=200 \
bash scripts/run-mega-matrix.sh
```

## Commits

- `b3d9c1d` — 1M npm manifest (33.7k ranked + 966k tail)
- `0598af5` — --shamefully-hoist --no-strict-peer-dependencies
- `14d2613` — 28k fixtures + peer-dep flags
- `113db27` — WC_MANIFEST_PATH env var support
- (this commit) — runner manifest-size fix + 100k/5k slices + 1M results
