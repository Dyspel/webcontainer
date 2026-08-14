#!/usr/bin/env bash
# P21b — rebuild a CAPPED slice of the mega-matrix fixture corpus.
#
# Why this exists: the shape hunt reported `vitest rc=0` with 150/150 tests
# SKIPPED. Not a pass — every entry skipped with "fixture not on disk", because
# $FIXTURES_ROOT defaults to /mnt/data/top100-fixtures and that volume is no
# longer mounted on this host. The corpus is gone.
#
# That matters beyond this script: the recorded "~13% of npm packages fail"
# baseline CANNOT currently be re-measured at all until a corpus exists.
#
# Layout is the one documented in npm-mega-matrix.test.ts:
#   $FIXTURES_ROOT/<slug>/node_modules/<pkg>
# built by `npm init -y && npm install <pkg>` inside each slug dir.
#
# SAFETY: sequential, capped, and each install is individually timed out so one
# pathological package cannot stall the batch. Writes under $HOME by default —
# NOT /mnt/data, which is exactly the mount that disappeared.

set -uo pipefail
cd "$(dirname "$0")/.."

LIMIT="${LIMIT:-150}"
ROOT="${WC_FIXTURES_ROOT:-$HOME/p20c-fixtures}"
# P22e: overridable so a seeded RANDOM sample (p22e-sample-manifest.mjs) can
# drive the build instead of the alphabetical head, which is spam-dense and
# overstates failure rates (measured, P21b).
MANIFEST="${MANIFEST:-packages/webcontainer/tests/fixtures/npm-manifest.json}"
PKG_TIMEOUT="${PKG_TIMEOUT:-90}"

if ! command -v node >/dev/null 2>&1; then
  for d in "$HOME"/.nvm/versions/node/*/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" && export PATH && break
  done
fi
command -v npm >/dev/null 2>&1 || { echo "[p21b] FATAL: no npm on PATH" >&2; exit 3; }

[ -f "$MANIFEST" ] || { echo "[p21b] FATAL: manifest missing at $MANIFEST" >&2; exit 3; }

mkdir -p "$ROOT"
echo "[p21b] building $LIMIT fixtures into $ROOT (timeout ${PKG_TIMEOUT}s each)"

# slug<TAB>pkg for the first LIMIT entries.
node -e '
const fs=require("fs");
const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
for (const e of d.slice(0, Number(process.argv[2]))) console.log(e.slug+"\t"+e.pkg);
' "$MANIFEST" "$LIMIT" > /tmp/p21b-list.tsv

OK=0; FAIL=0; SKIP=0
while IFS=$'\t' read -r slug pkg; do
  [ -z "$slug" ] && continue
  dir="$ROOT/$slug"
  if [ -d "$dir/node_modules/$pkg" ]; then SKIP=$((SKIP+1)); continue; fi
  mkdir -p "$dir"
  (
    cd "$dir"
    [ -f package.json ] || npm init -y >/dev/null 2>&1
    timeout "$PKG_TIMEOUT" npm install "$pkg" \
      --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null 2>&1
  )
  if [ -d "$dir/node_modules/$pkg" ]; then OK=$((OK+1)); else FAIL=$((FAIL+1)); fi
  # Progress every 25 so a stall is visible without flooding the log.
  total=$((OK+FAIL+SKIP))
  [ $((total % 25)) -eq 0 ] && echo "[p21b] $total/$LIMIT — ok=$OK fail=$FAIL skip=$SKIP"
done < /tmp/p21b-list.tsv

echo "[p21b] DONE ok=$OK fail=$FAIL preexisting=$SKIP root=$ROOT"
# A partly-built corpus is usable — the matrix skips what is absent — but say so
# rather than letting a thin corpus read as a clean sweep.
[ "$FAIL" -gt 0 ] && echo "[p21b] NOTE: $FAIL package(s) did not install; those entries will still skip." >&2
echo "[p21b] ALLDONE"
