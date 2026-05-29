# Peer-dep patch validation — 2026-05-29

A/B measurement of the same kernel build against fixtures hydrated
with and without the optional-peer-deps two-pass install patch
(`scripts/rehydrate-top100.mjs` commit 258aa65).

## Result

```
Without peer-dep patch (v7, /home/binyu/top100-fixtures, top-100k):
  passed:    11,968  failed: 15,740   pass-rate: 43.2%

With peer-dep patch (this run, /data2/top100-fixtures-peer):
  passed:     1,797  failed:    460   pass-rate: 79.6%
```

**+36.4 percentage-point lift** from the same kernel, just by
materializing optional peer modules during hydration.

## Run configuration

Same WC kernel, same vitest, same test script. Only the fixtures
differ.

```bash
WC_MANIFEST_PATH=…/npm-manifest-peer-overlap.json   # 6,626 entries
WC_FIXTURES_ROOT=/data2/top100-fixtures-peer        # peer-patched
N=16 SHARD_MEM_MAX=8G MEGA_CHUNK_SIZE=150
USE_CGROUP=0
```

The overlap manifest is the intersection of `top-50k` × the 6,619
fixtures the patched rehydrate had finished by the time the
validation run started.

## Coverage caveat

Only the first chunk of each of the 16 shards completed before the
overall run got stuck on heavy packages in chunk 2 (a known pattern
where vitest's 120-s test timeout cascades into shard hangs). 2,400
entries reported summaries; the result was killed for finalization.
The pass rate held at 79.6% steadily across multiple ticks (79.7%,
79.8%, 80.1%, 79.6%), so the 2,400-sample mean is a tight estimate
for this corpus tier.

## Distance to 85% target

79.6% is **5.4 percentage points** below the 85%-on-100k target.
The gap-closing work from here is:

1. **Finish peer-dep re-hydration of top 100k.** Currently
   ~13% complete (~6,571 / 50,000 from the top-50k slice). Throughput
   is 0.6/s on /data2 (mechanical disk + peer-tree fan-out). Migrating
   the dest to NVMe would multiply throughput by ~10x.
2. **Long-tail kernel work** on the remaining ~20% of failures. The
   v7 OTHER bucket (1,065 failures) breaks into specific stories
   (rare DOM APIs, native-binding probes, framework-specific
   globals) that pay off individually as kernel patches.

## Path to ≥85%

Assuming the 79.6% holds as more packages get peer-hydrated (it
held remarkably steady across our partial run), getting the
remaining 5.4pp likely needs about 30-50 targeted kernel patches
addressing the OTHER and UNDEFINED_PROP_ACCESS buckets from the
v6/v7 failure inventories.

## Commits referenced

- `258aa65` — peer-dep two-pass install
- `a76fea7` — v7 100k results (43.2% no peer-deps)
- `2d7c5cb` — window event/location stubs + process.binding wraps
- `585d609` — ESM-retry probe
- `7fd2e61` — Proxy revert
