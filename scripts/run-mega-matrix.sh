#!/usr/bin/env bash
# Chunked runner for the npm mega-matrix (~12 000 entries).
#
# Splits the manifest into N parallel shards via WC_MEGA_MATRIX_SHARD,
# spawns N vitest processes, aggregates pass/fail counts. Each shard
# writes a JSON summary into a per-shard file; the aggregator reads
# them after all shards exit.
#
# Default N = number of CPU cores (capped at 8 to avoid contention
# with the wasm-bindgen module-instance cache). Override with N=12.
#
# Usage:
#   bash scripts/run-mega-matrix.sh                # auto-pick N
#   N=12 bash scripts/run-mega-matrix.sh           # force N=12
#   N=4 WC_FIXTURES_ROOT=/path bash run...sh       # override fixtures
#
# Wall-clock target: under 90 minutes. The unsharded run takes
# ~4 hours single-threaded; with N=8 the cold-require cost dominates
# inside each shard (~7-9 min per shard).

set -uo pipefail
cd "$(dirname "$0")/.."

CORES=$(getconf _NPROCESSORS_ONLN || echo 4)
N="${N:-$(( CORES > 8 ? 8 : CORES ))}"
OUT_DIR="${OUT_DIR:-/tmp/mega-matrix-shards}"
mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/shard-*.json "$OUT_DIR"/shard-*.log

echo "[mega-matrix] launching $N parallel shards (output: $OUT_DIR)"
echo "[mega-matrix] started at $(date -Iseconds)"
START_EPOCH=$(date +%s)

cd packages/webcontainer
PIDS=()
for i in $(seq 1 "$N"); do
  (
    WC_MEGA_MATRIX_SHARD="$i/$N" \
      WC_MEGA_MATRIX_OUT="$OUT_DIR/shard-$i.json" \
      npx vitest run tests/npm-mega-matrix.test.ts \
      --reporter=default --no-file-parallelism \
      > "$OUT_DIR/shard-$i.log" 2>&1
    echo $? > "$OUT_DIR/shard-$i.exit"
  ) &
  PIDS+=($!)
done

# Wait on every shard (don't short-circuit on first failure — some
# shards may complete cleanly even if one explodes).
for pid in "${PIDS[@]}"; do wait "$pid" || true; done

END_EPOCH=$(date +%s)
ELAPSED_S=$((END_EPOCH - START_EPOCH))
ELAPSED_MIN=$(awk -v s="$ELAPSED_S" 'BEGIN{ printf "%.1f", s / 60 }')

echo "[mega-matrix] all shards exited after ${ELAPSED_MIN} min"

# Per-shard summary: extract Test count line from each shard log.
TOTAL_PASS=0
TOTAL_FAIL=0
TOTAL_SKIP=0
for i in $(seq 1 "$N"); do
  log="$OUT_DIR/shard-$i.log"
  exit_code=$(cat "$OUT_DIR/shard-$i.exit" 2>/dev/null || echo "?")
  summary=$(grep -E "^\s*Tests\s+" "$log" | tail -1 || echo "(no summary)")
  echo "shard $i (exit=$exit_code): $summary"
  # Parse counts: "Tests  X passed | Y failed | Z skipped (T)"
  p=$(echo "$summary" | grep -oE '[0-9]+ passed' | head -1 | grep -oE '[0-9]+' || echo 0)
  f=$(echo "$summary" | grep -oE '[0-9]+ failed' | head -1 | grep -oE '[0-9]+' || echo 0)
  s=$(echo "$summary" | grep -oE '[0-9]+ skipped' | head -1 | grep -oE '[0-9]+' || echo 0)
  TOTAL_PASS=$((TOTAL_PASS + p))
  TOTAL_FAIL=$((TOTAL_FAIL + f))
  TOTAL_SKIP=$((TOTAL_SKIP + s))
done

TOTAL=$((TOTAL_PASS + TOTAL_FAIL + TOTAL_SKIP))
echo "----------------------------------------------------------------"
echo "[mega-matrix] TOTAL across $N shards in ${ELAPSED_MIN} min"
echo "  passed:  $TOTAL_PASS"
echo "  failed:  $TOTAL_FAIL"
echo "  skipped: $TOTAL_SKIP"
echo "  total:   $TOTAL"
echo "----------------------------------------------------------------"

# Wall-clock budget check.
if [ "$ELAPSED_S" -gt 5400 ]; then
  echo "[mega-matrix] WARNING: exceeded 90-minute budget ($ELAPSED_S s)"
  exit 2
fi
echo "[mega-matrix] within 90-minute budget."
