#!/usr/bin/env bash
# Sharded runner — fan out across N processes with per-shard memory caps,
# mirroring scripts/run-mega-matrix.sh. Each shard partitions the manifest
# via WC_AGENTS_SHARD=i/N and writes its JSON output to a per-shard file.
# The aggregator merges per-shard JSON into one combined report.
#
# Usage:
#   bash scripts/run-sharded.sh                   # auto-pick N
#   N=12 bash scripts/run-sharded.sh              # force N=12
#   N=8 PACKAGES=500 bash scripts/run-sharded.sh  # bigger budget
set -uo pipefail
cd "$(dirname "$0")/.."

CORES=$(getconf _NPROCESSORS_ONLN || echo 4)
N="${N:-$(( CORES > 8 ? 8 : CORES ))}"
PACKAGES="${PACKAGES:-500}"
OUT_DIR="${OUT_DIR:-/tmp/agents-sim-shards}"
mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/shard-*.json "$OUT_DIR"/shard-*.log "$OUT_DIR"/shard-*.exit

SHARD_MEM_MAX="${SHARD_MEM_MAX:-4G}"
USE_CGROUP="${USE_CGROUP:-1}"
if [ "$USE_CGROUP" = "1" ] && systemd-run --user --scope -q -p MemoryMax=128M -- true 2>/dev/null; then
  WRAP="systemd-run --user --scope --quiet -p MemoryMax=$SHARD_MEM_MAX -p MemorySwapMax=0 --"
  echo "[agents-sim] per-shard cap: MemoryMax=$SHARD_MEM_MAX (cgroup-isolated)"
else
  WRAP=""
  echo "[agents-sim] WARNING: no per-shard memory cap (systemd-run --user unavailable)"
fi

echo "[agents-sim] launching $N parallel shards (output: $OUT_DIR)"
START=$(date +%s)
export NODE_OPTIONS="${NODE_OPTIONS:-} --expose-gc"

PIDS=()
for i in $(seq 1 "$N"); do
  (
    WC_AGENTS_SHARD="$i/$N" \
      $WRAP npx --no-install tsx src/cli.ts \
        --packages="$PACKAGES" --concurrency=2 \
        --json="$OUT_DIR/shard-$i.json" \
        --no-html \
        > "$OUT_DIR/shard-$i.log" 2>&1
    echo $? > "$OUT_DIR/shard-$i.exit"
  ) &
  PIDS+=($!)
done
for p in "${PIDS[@]}"; do wait "$p" || true; done

ELAPSED=$(( $(date +%s) - START ))
ELAPSED_MIN=$(awk -v s="$ELAPSED" 'BEGIN{ printf "%.1f", s / 60 }')
echo "[agents-sim] all shards exited after ${ELAPSED_MIN} min"

# Aggregate: union of all per-shard outcomes into one combined JSON.
COMBINED="${COMBINED:-/tmp/agents-sim-combined.json}"
node -e '
  const {readFileSync, writeFileSync, readdirSync} = require("fs");
  const dir = process.argv[1];
  const out = process.argv[2];
  const shards = readdirSync(dir).filter(f => /^shard-\d+\.json$/.test(f)).sort();
  const merged = { version: 1, generatedAt: new Date().toISOString(), shards: shards.length, outcomes: [] };
  for (const f of shards) {
    try {
      const r = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
      if (Array.isArray(r.outcomes)) merged.outcomes.push(...r.outcomes);
    } catch (e) { console.warn(`skip ${f}: ${e.message}`); }
  }
  const totals = { pass: 0, fail: 0, skip: 0 };
  for (const o of merged.outcomes) totals[o.status] = (totals[o.status]||0) + 1;
  merged.summary = { total: merged.outcomes.length, ...totals };
  writeFileSync(out, JSON.stringify(merged, null, 2));
  console.log(`[agents-sim] combined: ${merged.outcomes.length} outcomes — ${totals.pass} pass · ${totals.fail} fail · ${totals.skip} skip`);
  console.log(`[agents-sim] wrote ${out}`);
' "$OUT_DIR" "$COMBINED"
