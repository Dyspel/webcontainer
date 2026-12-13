#!/usr/bin/env bash
# Run the mega-matrix harness over a sample manifest in SMALL FRESH-PROCESS
# chunks. Each chunk is:
#   - memory-capped by a transient cgroup (systemd-run --user --scope),
#   - sandboxed with bwrap (read-only filesystem, NO network) — the corpus is
#     arbitrary npm code, much of it near-zero-download,
#   - killed by a staleness watchdog when its trace stops growing (a package
#     that wedges the shared realm, P32c) instead of holding a slot until a
#     flat timeout.
# Whatever a killed chunk did not reach is re-run ALONE (indices file), which
# is the per-probe isolation the shared-realm harness lacks.
# The sandbox has its own PID namespace (--unshare-pid): killing it takes its
# vitest worker with it. Without that, the worker of a chunk killed on a
# SYNCHRONOUS hang was re-parented and kept spinning at 100% CPU, holding up
# to 1.9 GB, until someone noticed (28 of them after a day of runs, P35).
#
#   run.sh <sample.json> <outdir> [chunk=40] [parallel=6] [indices-file]
# env: WC_FIXTURES_ROOT (required), WC_PROBE_TIMEOUT_MS (20000),
#      WC_CHUNK_MEM (6G), WC_STALE_SEC (2x probe timeout + 60),
#      WC_MEGA_MATRIX_NO_EXCLUSIONS=1 — probe what the harness's exclusion
#      lists would skip (use with an indices file: some of those hang),
#      WC_REPO — the packages/webcontainer tree under test (default: this
#      repository's). It may be a git worktree whose node_modules is a
#      symlink: the real cache directories are what gets bound writable.
set -u
SAMPLE=$1; OUT=$2; CHUNK=${3:-40}; PAR=${4:-6}; IDX=${5:-}
: "${WC_FIXTURES_ROOT:?set WC_FIXTURES_ROOT to the hydrated fixture corpus}"
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(realpath "${WC_REPO:-$HERE/../../packages/webcontainer}")
NM=$(realpath "$REPO/node_modules")
PROBE_MS=${WC_PROBE_TIMEOUT_MS:-20000}
STALE=${WC_STALE_SEC:-$(( PROBE_MS / 500 + 60 ))}
MEM=${WC_CHUNK_MEM:-6G}
mkdir -p "$OUT" "$NM/.vite" "$NM/.vite-temp"
OUT=$(realpath "$OUT"); SAMPLE=$(realpath "$SAMPLE")
N=$(node -e 'console.log(require(process.argv[1]).length)' "$SAMPLE")
one() { # start end tag
  local s=$1 e=$2 tag=$3 trace="$OUT/trace-$3.jsonl"
  cd "$REPO" || exit 1
  systemd-run --user --scope --quiet -p MemoryMax="$MEM" -p MemorySwapMax=0 \
    bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc --unshare-net --tmpfs /tmp \
      --bind "$OUT" "$OUT" --bind "$NM/.vite" "$NM/.vite" --bind "$NM/.vite-temp" "$NM/.vite-temp" \
    env WC_FIXTURES_ROOT="$WC_FIXTURES_ROOT" WC_MANIFEST_PATH="$SAMPLE" \
        WC_MEGA_MATRIX_RANGE="$s-$e" WC_MEGA_MATRIX_OUT="$trace" WC_PROBE_TIMEOUT_MS="$PROBE_MS" \
        WC_MEGA_MATRIX_NO_EXCLUSIONS="${WC_MEGA_MATRIX_NO_EXCLUSIONS:-}" \
    npx vitest run tests/npm-mega-matrix.test.ts --reporter=json --outputFile="$OUT/report-$tag.json" \
    > "$OUT/log-$tag.txt" 2>&1 &
  local pid=$! last; last=$(date +%s)
  while kill -0 "$pid" 2>/dev/null; do
    sleep 5
    [ -e "$trace" ] && last=$(stat -c %Y "$trace")
    # skips write no trace row, so also count the log growing as progress
    local l; l=$(stat -c %Y "$OUT/log-$tag.txt" 2>/dev/null || echo 0); [ "$l" -gt "$last" ] && last=$l
    if [ $(( $(date +%s) - last )) -gt "$STALE" ]; then
      echo "$tag watchdog: no progress for ${STALE}s — killing" >> "$OUT/rc.txt"
      pkill -KILL -f "report-$tag\.json"; break
    fi
  done
  wait "$pid" 2>/dev/null; echo "$tag rc=$?" >> "$OUT/rc.txt"
}
export -f one; export WC_MEGA_MATRIX_NO_EXCLUSIONS=${WC_MEGA_MATRIX_NO_EXCLUSIONS:-}; export REPO NM OUT SAMPLE PROBE_MS STALE MEM WC_FIXTURES_ROOT
if [ -z "$IDX" ]; then
  seq 0 "$CHUNK" $((N-1)) | xargs -P "$PAR" -I{} bash -c "one {} \$(( {} + $CHUNK )) c{}"
else
  xargs -P "$PAR" -I{} bash -c 'one {} $(( {} + 1 )) s{}' < "$IDX"
fi
echo "run.sh finished $(date -Is)" >> "$OUT/rc.txt"
