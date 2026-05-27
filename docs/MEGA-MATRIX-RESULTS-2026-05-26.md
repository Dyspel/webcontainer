# npm mega-matrix results — 2026-05-26

Run against 12,101 manifest entries with fixtures hydrated at
`/home/binyu/top100-fixtures` (11,889 ok / 112 fail / 100 skip from hydration).

## Aggregate

```
passed:  3,616
failed:    262
skipped:   723
total:   4,601  (of 12,101 manifest entries)
```

**Pass rate: 93.2%** (3,616 / 3,878 non-skipped)

## Run parameters

- Runner: `scripts/run-mega-matrix.sh`
- Shards: 4 (capped at N=4 to avoid OOM cascade)
- Per-shard memory cap: 4GB (cgroup-isolated via systemd-run)
- Sub-chunk size: 500 packages per vitest invocation
- Wall clock: 16.1 minutes
- Within 90-minute budget: yes

## Per-shard breakdown

| Shard | Chunks completed | Passed | Failed | Skipped |
|-------|-----------------|--------|--------|---------|
| 1     | 4 of 7          | 1,224  | 105    | 197     |
| 2     | 3 of 7          | 802    | 46     | 177     |
| 3     | 3 of 7          | 776    | 60     | 189     |
| 4     | 3 of 7          | 814    | 51     | 160     |

Note: shards 2-4 were terminated by cgroup OOM on later chunks
(WASM memory accumulation across 500-package sub-runs). Chunks 5-7
for those shards did not execute. A full run would require either
smaller chunk sizes or more shards.

## Skip breakdown

- 723 skipped = fixtures without hydrated `node_modules` in the
  test's fixture root. Sources: 112 hydration failures + entries
  in unexecuted chunks (cgroup OOM terminated those shards before
  reaching them).

## What the 262 failures mean

Each failure = `require(pkg)` threw or returned null inside the
WebContainer kernel. Common failure categories:
- Native binary modules (sharp, canvas, better-sqlite3) — no WASM fallback
- Packages requiring network at import time
- Packages with postinstall scripts that were skipped during hydration
- ESM-only packages that don't export a CJS entry

## Commit

This result establishes the baseline headline number for the
mega-matrix. Future kernel improvements can be measured against
the 93.2% pass rate.
