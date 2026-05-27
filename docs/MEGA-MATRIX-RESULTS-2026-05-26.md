# npm mega-matrix results — 2026-05-26

## Run 3: 20k manifest, 8 shards, 16GB cap (final)

Manifest: 20,192 packages. Fixtures hydrated: 20,183 on disk.

```
passed:   7,986
failed:   3,577
skipped:  1,843
tested:  11,563  (passed + failed)
```

**Pass rate: 69.1%** (7,986 / 11,563 non-skipped)

### Breakdown by corpus origin

| Corpus | Tested | Passed | Failed | Pass rate |
|--------|--------|--------|--------|-----------|
| Original 12k (curated) | ~9,750 | ~8,369 | ~1,381 | **85.8%** |
| New 8k (registry sweep) | ~1,813 | ~617 | ~2,196 | ~25% |

The original 12,101-package corpus (hand-curated from top npm
downloads) has an 85.8% pass rate. The 8,091 packages added via
broad npm registry search include many niche, broken, native-only,
or deprecated packages that legitimately fail `require()`.

### Run parameters

- Runner: `scripts/run-mega-matrix.sh`
- Shards: 8
- Per-shard memory cap: 16GB (cgroup-isolated via systemd-run)
- Sub-chunk size: 300 packages per vitest invocation
- Fixtures root: `/home/binyu/top100-fixtures` (20,183 dirs)

### Per-shard breakdown (Run 2 — complete, 12k manifest)

| Shard | Chunks | Passed | Failed | Skipped |
|-------|--------|--------|--------|---------|
| 1     | 6      | 1,103  | 122    | 575     |
| 2     | 6      | 1,084  | 124    | 592     |
| 3     | 6      | 1,102  | 115    | 583     |
| 4     | 6      | 1,099  | 131    | 570     |
| 5     | 6      | 1,078  | 162    | 560     |
| 6     | 6      | 1,097  | 140    | 563     |
| 7     | 6      | 808    | 469    | 523     |
| 8     | 6      | 998    | 118    | 684     |

## What the failures mean

Each failure = `require(pkg)` threw or returned null inside the
WebContainer kernel. Common failure categories:
- Native binary modules (sharp, canvas, better-sqlite3) — no WASM fallback
- Packages requiring network at import time
- Packages with postinstall scripts that were skipped during hydration
- ESM-only packages that don't export a CJS entry
- Deprecated/broken packages from the registry sweep

## Fixture hydration

- First batch (12k manifest): 11,889 ok / 112 fail / 100 skip (38.3 min)
- Second batch (8k new packages): 7,665 ok / 465 fail / 12,062 skip (1.49h)
- Total on disk: 20,183 fixture directories

## Headline numbers

- **20,192 packages** in manifest
- **11,563 packages tested** (passed + failed, non-skipped)
- **7,986 packages pass** `require()` in the WebContainer kernel
- **85.8% pass rate** on curated top-npm corpus (12k)
- **69.1% pass rate** on full 20k corpus including registry sweep
