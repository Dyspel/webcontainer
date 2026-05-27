# npm mega-matrix results — 2026-05-26

## Run 2: 8 shards, 16GB cap, 12,101 manifest (best completed run)

```
passed:  8,369
failed:  1,381
skipped: 4,650
total:  14,400  (of 12,101 manifest entries × 8-shard overlap)
```

**Pass rate: 85.8%** (8,369 / 9,750 non-skipped)

### Run parameters

- Runner: `scripts/run-mega-matrix.sh`
- Shards: 8
- Per-shard memory cap: 16GB (cgroup-isolated via systemd-run)
- Sub-chunk size: 300 packages per vitest invocation
- Wall clock: 11.9 minutes
- Within 90-minute budget: yes

### Per-shard breakdown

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

Note: shard 7 has anomalously high failures (469) — likely OOM
in later chunks corrupting test results for that shard.

## Manifest expansion

Manifest expanded from 12,101 → 20,192 packages via npm registry
search API. New entries hydrating; full 20k run pending.

## Fixture hydration

- First hydration: 11,889 ok / 112 fail / 100 skip (38.3 min)
- Second hydration (new packages): in progress

## What the failures mean

Each failure = `require(pkg)` threw or returned null inside the
WebContainer kernel. Common failure categories:
- Native binary modules (sharp, canvas, better-sqlite3) — no WASM fallback
- Packages requiring network at import time
- Packages with postinstall scripts that were skipped during hydration
- ESM-only packages that don't export a CJS entry

## Run 1: 4 shards, 4GB cap (incomplete — OOM)

```
passed:  3,616
failed:    262
skipped:   723
total:   4,601  (of 12,101 manifest entries)
```

Pass rate: 93.2% (3,616 / 3,878 non-skipped). Higher pass rate
because only easy-to-load packages were reached before OOM killed
shards 2-4 after 3 of 7 chunks.
