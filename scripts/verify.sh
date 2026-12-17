#!/usr/bin/env bash
# Verify the checked-out commit: everything CI checks, plus every opt-in
# browser file (the ones gated on WC_RUN_BROWSER_BOOT), one at a time.
#
#   scripts/verify.sh OUT_DIR [BASE]
#
# Writes OUT_DIR/summary (one line per step, last line `VERDICT GREEN` or
# `VERDICT RED`), a log per step, and OUT_DIR/browser/<file>.log per browser
# file, so a failure can be read after the fact without re-running it.
#
# BASE is a commit. The Rust steps (fmt, clippy, cargo test, kernel rebuild)
# run only when Rust sources changed since BASE; without BASE they always run.
# The committed kernel and runtime bundle must match a rebuild: any change to
# a tracked file after the build steps is reported as drift and fails the run.
#
# Needs: node/npm, cargo with the wasm32 target, wasm-bindgen, and the
# Playwright browsers the browser files use. Exit status 0 iff GREEN.
set -uo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 OUT_DIR [BASE]" >&2
  exit 2
fi
OUT=$(realpath -m "$1")
BASE=${2:-}
ROOT=$(git rev-parse --show-toplevel)
PKG=packages/webcontainer
mkdir -p "$OUT/browser"
SUM="$OUT/summary"
: > "$SUM"
red=0

note() { echo "$*" >> "$SUM"; }
strip() { sed 's/\x1b\[[0-9;]*m//g' "$1"; }
# step NAME DIR CMD... : run CMD in DIR, log to OUT/NAME.log, record rc + time.
step() {
  local name=$1 dir=$2
  shift 2
  local t0=$SECONDS
  (cd "$ROOT/$dir" && "$@") > "$OUT/$name.log" 2>&1
  local rc=$?
  note "$(printf '%-16s rc=%-3s %6ss' "$name" "$rc" $((SECONDS - t0)))"
  [ "$rc" -eq 0 ] || red=1
  return "$rc"
}

note "commit  $(git -C "$ROOT" log -1 --format='%H %s')"
note "started $(date -Is)"

# Dependencies: reinstall only when a lockfile changed since the last install.
for d in "$PKG" demo/reference; do
  stamp="$ROOT/$d/node_modules/.verify-lock-hash"
  h=$(sha256sum "$ROOT/$d/package-lock.json" | cut -c1-64)
  if [ "$(cat "$stamp" 2>/dev/null)" != "$h" ]; then
    step "install-$(basename "$d")" "$d" npm ci --no-audit --no-fund && echo "$h" > "$stamp"
  fi
done

rust=1
if [ -n "$BASE" ] && git -C "$ROOT" cat-file -e "$BASE^{commit}" 2>/dev/null \
  && git -C "$ROOT" diff --quiet "$BASE" HEAD -- crates Cargo.toml Cargo.lock \
       rust-toolchain.toml scripts/build-wasm.sh; then
  rust=0
  note "rust             skipped: no Rust change since ${BASE:0:12}"
fi
if [ "$rust" = 1 ]; then
  step fmt . cargo fmt --all -- --check
  step clippy . cargo clippy --workspace -- -D warnings
  step cargo-test . cargo test --workspace
  step kernel . bash scripts/build-wasm.sh release
fi

step tsc "$PKG" npx tsc --noEmit
step build "$PKG" npm run build
step runtime-bundle "$PKG" npm run build:runtime

drift=$(git -C "$ROOT" status --porcelain --untracked-files=no)
if [ -n "$drift" ]; then
  note "drift            RED: a rebuild changed tracked files: $(echo "$drift" | tr '\n' ' ')"
  red=1
else
  note "drift            none: committed kernel and runtime bundle match a rebuild"
fi

step suite "$PKG" npx vitest run
note "                 $(strip "$OUT/suite.log" | grep -E '^ +Tests ' | tr -s ' ')"

for f in $(cd "$ROOT/$PKG" && grep -l WC_RUN_BROWSER_BOOT tests/*.test.ts); do
  n=$(basename "$f" .test.ts)
  t0=$SECONDS
  (cd "$ROOT/$PKG" && WC_RUN_BROWSER_BOOT=1 timeout 1500 npx vitest run "$f") \
    > "$OUT/browser/$n.log" 2>&1
  rc=$?
  [ "$rc" -eq 0 ] || red=1
  note "$(printf 'browser %-42s rc=%-3s %6ss %s' "$n" "$rc" $((SECONDS - t0)) \
    "$(strip "$OUT/browser/$n.log" | grep -E '^ +Tests ' | tr -s ' ')")"
done

note "ended   $(date -Is)"
if [ "$red" = 0 ]; then
  note "VERDICT GREEN"
else
  note "VERDICT RED"
fi
exit "$red"
