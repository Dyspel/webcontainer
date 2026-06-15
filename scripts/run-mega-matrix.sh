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
# .exit files survive across runs and confused crash diagnostics last time;
# wipe them along with logs/json.
rm -f "$OUT_DIR"/shard-*.json "$OUT_DIR"/shard-*.log "$OUT_DIR"/shard-*.exit

# Per-shard memory cap. With WASM kernel + V8 heap + dependency loading
# each shard peaks around 2-3 GB; 4 GB cap leaves room for spikes but
# fires OOM inside the cgroup instead of taking down the whole system.
# The 2026-05-17 hard crash happened because N=16 vitest shards + 16
# concurrent pnpm-install retries exhausted 91 GB physical RAM with
# nothing capping individual shards — OOM killed VSCode, then cascade-
# killed essential userspace, then the kernel froze (2-min journald gap
# → forced reboot). With this cap, a runaway shard self-immolates and
# the rest of the system stays up.
SHARD_MEM_MAX="${SHARD_MEM_MAX:-4G}"
USE_CGROUP="${USE_CGROUP:-1}"
# Per-CHUNK wall-clock cap. The MemoryMax cgroup only kills *memory-growth*
# hangs (they OOM); CPU-spin / blocking-require hangs never allocate, never
# OOM, and would pin a shard's chunk forever (throughput decays to zero — seen
# on the 25k top-download slice where babel-preset/codelyzer/storybook spin).
# RuntimeMaxSec makes systemd SIGTERM→SIGKILL the entire scope cgroup after
# this many seconds, killing the spin regardless of process-tree shape so the
# shard's chunk loop advances. 0 disables. Verified: RuntimeMaxSec works on
# transient --scope units here.
MEGA_CHUNK_TIMEOUT="${MEGA_CHUNK_TIMEOUT:-120}"
if [ "$USE_CGROUP" = "1" ] && systemd-run --user --scope -q -p MemoryMax=128M -- true 2>/dev/null; then
  WRAP="systemd-run --user --scope --quiet -p MemoryMax=$SHARD_MEM_MAX -p MemorySwapMax=0"
  if [ "$MEGA_CHUNK_TIMEOUT" != "0" ]; then WRAP="$WRAP -p RuntimeMaxSec=$MEGA_CHUNK_TIMEOUT"; fi
  WRAP="$WRAP --"
  echo "[mega-matrix] per-shard cap: MemoryMax=$SHARD_MEM_MAX, per-chunk RuntimeMaxSec=${MEGA_CHUNK_TIMEOUT}s (cgroup-isolated)"
else
  WRAP=""
  echo "[mega-matrix] WARNING: no per-shard memory cap (systemd-run --user unavailable)"
fi

echo "[mega-matrix] launching $N parallel shards (output: $OUT_DIR)"
echo "[mega-matrix] started at $(date -Iseconds)"
START_EPOCH=$(date +%s)

cd packages/webcontainer
PIDS=()
# Pass --expose-gc so npm-mega-matrix.test.ts can call globalThis.gc()
# inside the kernel-module refresh path. The test's `refreshKernelModule`
# drops its reference to the old WASM module then asks V8 to actually
# release it; without expose-gc the old module's linear memory lingers
# until V8 schedules a major GC on its own (which can be later than the
# next refresh, doubling peak RSS at the boundary).
export NODE_OPTIONS="${NODE_OPTIONS:-} --expose-gc"

# Per-sub-run chunk size. wasm-bindgen's linear memory is one-way
# committed and Node's import cache keeps cache-busted modules alive,
# so within ONE vitest process RSS ratchets even with kernel.free()
# between tests. Sub-runs of CHUNK_SIZE fixtures fit comfortably under
# the SHARD_MEM_MAX cap and reset the WASM accumulation between chunks
# (each sub-run is a fresh node process). Default 500 verified by
# tests/mega-matrix-leak-probe.test.ts to stay under 2 GB.
CHUNK_SIZE="${MEGA_CHUNK_SIZE:-500}"
# Detect manifest size dynamically — supports WC_MANIFEST_PATH for 1M corpus
MANIFEST_FILE="${WC_MANIFEST_PATH:-packages/webcontainer/tests/fixtures/npm-manifest.json}"
# Relative path from repo root; we're about to cd into packages/webcontainer
[ -f "$MANIFEST_FILE" ] || MANIFEST_FILE="../../$MANIFEST_FILE"
TOTAL_ENTRIES=$(NO_COLOR=1 NODE_NO_WARNINGS=1 node --no-deprecation -e "process.stdout.write(String(require('$MANIFEST_FILE').length))" 2>/dev/null || echo 12101)
SHARD_SIZE=$(( TOTAL_ENTRIES / N + 1 ))
echo "[mega-matrix] manifest entries: $TOTAL_ENTRIES (from $MANIFEST_FILE)"
CHUNKS_PER_SHARD=$(( (SHARD_SIZE + CHUNK_SIZE - 1) / CHUNK_SIZE ))
echo "[mega-matrix] sub-chunking: shard~=${SHARD_SIZE} entries, ${CHUNKS_PER_SHARD} chunks/shard of ${CHUNK_SIZE} entries each"

for i in $(seq 1 "$N"); do
  (
    SHARD_LOG="$OUT_DIR/shard-$i.log"
    : > "$SHARD_LOG"  # truncate

    # Per-shard chunk loop. Each chunk is a fresh vitest invocation
    # so the WASM module's accumulated memory is fully released
    # between chunks (process exit). Output appended to the shard log;
    # the aggregator scans for ALL "Tests X passed | …" lines and
    # sums them.
    SHARD_EXIT=0
    for c in $(seq 1 "$CHUNKS_PER_SHARD"); do
      RANGE_START=$(( (c - 1) * CHUNK_SIZE ))
      RANGE_END=$(( c * CHUNK_SIZE ))
      echo "[mega-matrix:shard-$i] chunk $c/$CHUNKS_PER_SHARD range=$RANGE_START-$RANGE_END" >> "$SHARD_LOG"
      WC_MEGA_MATRIX_SHARD="$i/$N" \
        WC_MEGA_MATRIX_RANGE="$RANGE_START-$RANGE_END" \
        WC_MEGA_MATRIX_OUT="$OUT_DIR/shard-$i.chunk-$c.jsonl" \
        $WRAP npx vitest run tests/npm-mega-matrix.test.ts \
        --reporter=default --no-file-parallelism \
        >> "$SHARD_LOG" 2>&1
      ec=$?
      if [ "$ec" -ne 0 ]; then SHARD_EXIT="$ec"; fi
    done
    echo "$SHARD_EXIT" > "$OUT_DIR/shard-$i.exit"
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
  # Sub-chunking means there's one "Tests X passed | …" line per chunk.
  # Sum them all per shard.
  shard_p=0; shard_f=0; shard_s=0; chunks=0
  while IFS= read -r summary; do
    chunks=$((chunks + 1))
    p=$(echo "$summary" | grep -oE '[0-9]+ passed' | head -1 | grep -oE '[0-9]+' || echo 0)
    f=$(echo "$summary" | grep -oE '[0-9]+ failed' | head -1 | grep -oE '[0-9]+' || echo 0)
    s=$(echo "$summary" | grep -oE '[0-9]+ skipped' | head -1 | grep -oE '[0-9]+' || echo 0)
    shard_p=$((shard_p + p))
    shard_f=$((shard_f + f))
    shard_s=$((shard_s + s))
  done < <(grep -E "^\s*Tests\s+" "$log" 2>/dev/null)
  echo "shard $i (exit=$exit_code, $chunks chunks): Tests $shard_p passed | $shard_f failed | $shard_s skipped"
  TOTAL_PASS=$((TOTAL_PASS + shard_p))
  TOTAL_FAIL=$((TOTAL_FAIL + shard_f))
  TOTAL_SKIP=$((TOTAL_SKIP + shard_s))
done

TOTAL=$((TOTAL_PASS + TOTAL_FAIL + TOTAL_SKIP))
echo "----------------------------------------------------------------"
echo "[mega-matrix] TOTAL across $N shards in ${ELAPSED_MIN} min"
echo "  passed:  $TOTAL_PASS"
echo "  failed:  $TOTAL_FAIL"
echo "  skipped: $TOTAL_SKIP"
echo "  total:   $TOTAL"
echo "----------------------------------------------------------------"

# Trace-driven analysis: rank failure categories by manifest-weighted
# impact so the next kernel fix is the highest-leverage one. Outputs
# the human-readable digest by default; pass MEGA_TRACE_JSON=1 to also
# emit a machine-readable JSON next to it.
if compgen -G "$OUT_DIR/*.jsonl" > /dev/null; then
  echo "[mega-matrix] trace analysis ($(ls "$OUT_DIR"/*.jsonl | wc -l) chunks):"
  cd "$(dirname "$0")/.."
  node scripts/analyze-mega-traces.mjs --dir="$OUT_DIR" --top=15 2>&1
  if [ "${MEGA_TRACE_JSON:-0}" = "1" ]; then
    node scripts/analyze-mega-traces.mjs --dir="$OUT_DIR" --json > "$OUT_DIR/analysis.json"
    echo "[mega-matrix] machine-readable analysis: $OUT_DIR/analysis.json"
  fi
fi

# Wall-clock budget check.
if [ "$ELAPSED_S" -gt 5400 ]; then
  echo "[mega-matrix] WARNING: exceeded 90-minute budget ($ELAPSED_S s)"
  exit 2
fi
echo "[mega-matrix] within 90-minute budget."
