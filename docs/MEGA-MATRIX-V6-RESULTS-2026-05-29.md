# npm mega-matrix v6 — 2026-05-29

10k mega-matrix run against `npm-manifest-1m-top10k.json` with all
kernel fixes applied and the systemd-run cgroup wrap disabled
(USE_CGROUP=0 — the wrap was silently killing chunks mid-run on
this hardware).

## Results

```
passed:  4,654
failed:  4,152
skipped:   569
tested:  9,375
pass-rate (of non-skipped):  52.9%
coverage of 10k entries:     93.8%
```

## Comparison vs. earlier 10k tier

| Run | Pass rate | Note |
|-----|-----------|------|
| 10k (earlier tier, pre-kernel-fixes) | 52.6% | recorded in MEGA-MATRIX-SCALING-2026-05-28 |
| 10k v6 (this run, kernel fixes) | **52.9%** | window event/location stubs, process.binding wraps, ESM-retry |

Marginal improvement (+0.3pp) because the new kernel fixes only
address a handful of distinct failure modes (window.addEventListener,
location.href, process.binding('timer_wrap'), ESM-only packages).
The dominant failure mode on the broad 10k tier is something
different: **peer-dep starvation**.

## Failure breakdown

```
2,047  Cannot find module 'X'      (missing peer deps in fixture)
1,065  OTHER                       (uncategorized — long tail)
  218  Cannot read properties of undefined  (kernel stubs)
  138  X is not a function         (kernel/DOM polyfill gaps)
```

Top missing peer modules (sorted by failure count):
```
41   lodash
39   react
31   vue
25   @angular/core
10   tslib
 9   @angular/forms
 8   @angular/common
 7   react-native
 6   mithril, express
 5   chalk, axios, @storybook/addons
```

If we could close the MISSING_MODULE family entirely, pass rate
would jump to **~76%** ((4,654 + 2,047) / (9,375 - 569)).

## Root cause of MISSING_MODULE: optional peer deps

Investigation: `ajv-formats` fails with `Cannot find module 'ajv'`.
Inspecting `ajv-formats/package.json`:

```json
"peerDependencies": { "ajv": "^8.0.0" },
"peerDependenciesMeta": { "ajv": { "optional": true } }
```

pnpm's `auto-install-peers` (default-true since v8) skips peers
marked `optional: true`. Our hydration script
(`scripts/rehydrate-top100.mjs`) writes a fixture-level
package.json with a single dep (`{ [entry.pkg]: '*' }`), so pnpm
gets no hint that `ajv` should be installed.

## Path to 85%+

1. **Patch hydration** to crack each package's `peerDependencies`
   from the registry response and add them as regular deps. Cost:
   re-hydrate ≥52k fixtures (network-bound; ~16 hours at observed
   1.5/s combined).
2. **Curated common-peer pool**: build a shared `node_modules`
   containing the top-30 most-failing peers (react, vue, lodash,
   @angular/*, tslib, …) and have the mega-matrix test export
   `NODE_PATH` pointing at it. Cheaper but doesn't help packages
   with exotic peers.
3. **Iterate on long-tail kernel gaps** to chip down the
   UNDEFINED_PROP_ACCESS and OTHER buckets (~33% of remaining
   failures). Each tells a specific story — manual reading of
   shard logs needed.

## Run parameters

```bash
USE_CGROUP=0 \
WC_MANIFEST_PATH=…/npm-manifest-1m-top10k.json \
WC_FIXTURES_ROOT=/home/binyu/top100-fixtures \
N=32 SHARD_MEM_MAX=8G MEGA_CHUNK_SIZE=200 \
OUT_DIR=/tmp/mega-matrix-shards-v6 \
bash scripts/run-mega-matrix.sh
```

## Hardware-level finding

The default `USE_CGROUP=1` path uses `systemd-run --user --scope -p
MemoryMax=…`. On this 128-core / 247 GB box, 32 such scopes
silently killed vitest mid-chunk: the chunk loop continued but no
"Tests N passed" summary was emitted, so the runner reported 0/0/0
totals while the work appeared to be progressing. Disabling the
wrap (`USE_CGROUP=0`) restored summary output and let 31/32 shards
finish in ~50 minutes. Memory pressure was not the limiter —
free RAM stayed above 50 GB throughout.

## Commits in this iteration

- `2d7c5cb` — window event/location stubs + process.binding wraps
- `585d609` — ESM-fallback retry in mega-matrix require probe
- `7fd2e61` — replace Proxy on globalThis with direct-attach helpers
  (the Proxy regressed identity checks in URL/Headers/AbortController)
