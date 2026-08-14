#!/usr/bin/env bash
# P20c — CAPPED shape-defect hunt.
#
# Both P19 kernel bugs were broad-class and neither framework-specific:
#   - new http.Server(handler) / new net.Server(handler) left the bridge
#     undefined (any package constructing a server directly)
#   - `export const { X } = y` exported nothing (any package using
#     destructuring exports)
# Neither was found by the framework matrix; both were found by running real
# package code. That is evidence the ~13% mega-matrix failure rate is a modest
# number of SHAPE-level defects rather than a thousand bespoke ones.
#
# This tests that hypothesis cheaply and, above all, SAFELY.
#
# SAFETY — read before changing anything here:
#   The full ~12 000-entry sweep OOM'd this host on 2026-05-26 (N=16 parallel
#   vitest shards, each peaking 2-3 GB). This script is deliberately the
#   opposite shape:
#     * ONE process. No sharding, no parallelism, ever.
#     * A hard range cap (default 150 entries).
#     * A real RSS ceiling via a systemd cgroup scope (MemoryMax + MemorySwapMax),
#       so an overrun kills this process instead of the machine.
#       NOT `ulimit -v`: that caps VIRTUAL address space, and V8 reserves far
#       more virtual than it uses. The first version of this script used it and
#       node aborted at ~15 MB of live heap with
#       "MarkCompactCollector: young object promotion failed" — a cap that makes
#       the run impossible is not a safety feature.
#     * A wall-clock timeout, so a hung package cannot pin the box.
#   Do NOT "speed this up" by adding shards. The parallel runner already
#   exists (scripts/run-mega-matrix.sh) and is what took the host down.
#
# Usage:
#   bash scripts/p20c-shape-hunt.sh              # first 150 entries
#   LIMIT=60 bash scripts/p20c-shape-hunt.sh     # smaller sample

set -uo pipefail
cd "$(dirname "$0")/.."

# Resolve node/npx ourselves. Launched detached (nohup setsid), this script gets
# no login shell, so nvm's bin is absent from PATH and both `npx vitest` and the
# bucketer's `node` failed with "No such file or directory" — after the cgroup
# and range work had already been set up correctly, which made it read like a
# harness bug rather than a PATH one.
if ! command -v node >/dev/null 2>&1; then
  for d in "$HOME"/.nvm/versions/node/*/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" && export PATH && break
  done
fi
command -v node >/dev/null 2>&1 || { echo "[p20c] FATAL: no node on PATH" >&2; exit 3; }
echo "[p20c] node: $(command -v node) $(node -v)"

LIMIT="${LIMIT:-150}"
OUT_DIR="${OUT_DIR:-$HOME/p20c}"
TRACE="$OUT_DIR/trace.jsonl"
LOG="$OUT_DIR/run.log"
# 6 GB: comfortably above a single shard's 2-3 GB peak and far below the host's
# capacity. Enforced as a cgroup memory limit, matching run-mega-matrix.sh.
MEM_MAX="${MEM_MAX:-6G}"
# 45 min: the sequential cold-require cost dominates; 150 entries should land
# well inside this. A hang trips it instead of running forever.
WALL_SECS="${WALL_SECS:-2700}"

if [ "$LIMIT" -gt 400 ]; then
  echo "REFUSING: LIMIT=$LIMIT exceeds the capped-hunt ceiling of 400." >&2
  echo "The full sweep OOM'd this host on 2026-05-26. Use run-mega-matrix.sh" >&2
  echo "deliberately and with authorization if a full sweep is really wanted." >&2
  exit 2
fi

mkdir -p "$OUT_DIR"
rm -f "$TRACE" "$TRACE.header.json" "$LOG"

# Prefer a cgroup scope; if systemd-run is unavailable, run UNCAPPED and say so
# loudly rather than substituting a cap that breaks the run.
if systemd-run --user --scope -q -p MemoryMax=128M -- true 2>/dev/null; then
  WRAP="systemd-run --user --scope --quiet -p MemoryMax=$MEM_MAX -p MemorySwapMax=0 --"
  echo "[p20c] memory cap: cgroup MemoryMax=$MEM_MAX"
else
  WRAP=""
  echo "[p20c] WARNING: systemd-run unavailable — running UNCAPPED. Watch it." >&2
fi

# Fixture corpus. Default /mnt/data/top100-fixtures is NOT mounted on this host
# (that is why the first real run reported rc=0 with 150/150 SKIPPED — every
# entry hit "fixture not on disk"). Point at a rebuilt corpus and REFUSE to run
# against an empty one, so "nothing ran" can never again read as "nothing failed".
FIXTURES="${WC_FIXTURES_ROOT:-$HOME/p20c-fixtures}"
export WC_FIXTURES_ROOT="$FIXTURES"
NFIX=$(ls -1 "$FIXTURES" 2>/dev/null | wc -l)
if [ "$NFIX" -lt 10 ]; then
  echo "[p20c] REFUSING: fixture corpus at $FIXTURES has $NFIX entries." >&2
  echo "[p20c] Run scripts/p21b-build-fixtures.sh first — a skipped run is not a pass." >&2
  exit 4
fi
echo "[p20c] fixtures: $FIXTURES ($NFIX entries)"
[ -n "${WC_MANIFEST_PATH:-}" ] && echo "[p20c] manifest override: $WC_MANIFEST_PATH"

echo "[p20c] sequential hunt: entries 0-$LIMIT, wall ${WALL_SECS}s"

(
  cd packages/webcontainer
  WC_MEGA_MATRIX_RANGE="0-$LIMIT" \
  ${WC_MANIFEST_PATH:+WC_MANIFEST_PATH="$WC_MANIFEST_PATH"} \
  WC_MEGA_MATRIX_OUT="$TRACE" \
  timeout --signal=TERM --kill-after=60 "$WALL_SECS" \
    $WRAP npx vitest run tests/npm-mega-matrix.test.ts --no-file-parallelism
) > "$LOG" 2>&1
RC=$?

echo "[p20c] vitest rc=$RC"
if [ $RC -eq 124 ] || [ $RC -eq 137 ]; then
  echo "[p20c] ABORTED: hit the wall-clock or memory ceiling. Reporting partial trace." >&2
fi

node scripts/p20c-bucket.mjs "$TRACE" | tee "$OUT_DIR/buckets.txt"
echo "[p20c] ALLDONE rc=$RC"
