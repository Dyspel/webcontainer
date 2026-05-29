# 1M mega-matrix tiered scaling results — 2026-05-28

| Slice | Tested | Passed | Failed | Skipped | Pass rate |
|-------|--------|--------|--------|---------|-----------|
| Top 5k | 3,981 | 2,575 | 1,406 | 319 | **64.7%** |
| Top 10k | 7,700 | 4,047 | 3,653 | 496 | **52.6%** |
| Top 20k | 15,549 | 7,173 | 8,376 | 1,050 | **46.1%** |
| Top 50k | 8,088 | 3,246 | 4,842 | 4,708 | **40.1%** |

Pass rate declines as corpus broadens — top 5k contains popular packages with
well-tested code, lower ranks include more obscure/abandoned/broken packages.

50k run hit high skip rate (4,708) because fixtures don't exist for many of
those packages. Hydration was paused at 52,274 fixtures.

## Run parameters

- WC_FIXTURES_ROOT=/home/binyu/top100-fixtures (NVMe)
- MEGA_CHUNK_SIZE=200, SHARD_MEM_MAX=12G
- 5k/10k/20k: N=16 shards
- 50k: N=32 shards
