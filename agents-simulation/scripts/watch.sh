#!/usr/bin/env bash
# Watch-mode integration with the webcontainer dev flow.
#
# Re-runs the harness's fast health-check whenever the webcontainer's built
# dist changes (i.e. after a tsc rebuild). The cycle:
#
#   1. terminal A:  cd packages/webcontainer && npm run dev   (tsc --watch)
#   2. terminal B:  cd agents-simulation && pnpm run watch
#
# As you edit packages/webcontainer/src or worker/, tsc emits to dist/, this
# script notices, and within ~3 s you see whether the change broke express /
# fastify / lodash / dayjs / zod. Tighter loop than re-running the full
# vitest suite, broader than running one test by hand.
#
# Falls back to a 5-second poll loop if inotifywait isn't installed.
set -uo pipefail
cd "$(dirname "$0")/.."

DIST_DIR="../packages/webcontainer/dist"
WASM_DIR="../packages/webcontainer/wasm"

if [ ! -d "$DIST_DIR" ]; then
  echo "[agents-sim-watch] $DIST_DIR not built yet — run \`npm run build\` in packages/webcontainer first" >&2
  exit 1
fi

run_health() {
  echo "[agents-sim-watch] $(date +%H:%M:%S) — running health-check"
  ./node_modules/.bin/tsx src/cli.ts \
    --packages=10 --concurrency=2 \
    --personas=backend-api,ai-codegen \
    --scenarios=require-and-call,http-server,ai-codegen \
    --no-html --no-json
  echo "[agents-sim-watch] done — waiting for next dist change"
}

# Initial run on launch — confirms the baseline before any edits.
run_health

if command -v inotifywait >/dev/null 2>&1; then
  echo "[agents-sim-watch] using inotifywait (best — sub-second latency)"
  while inotifywait -qq -r -e modify,create,move "$DIST_DIR" "$WASM_DIR" 2>/dev/null; do
    # Coalesce bursts (tsc writes many files in quick succession).
    sleep 0.5
    while inotifywait -qq -r -e modify,create,move --timeout 1 "$DIST_DIR" "$WASM_DIR" 2>/dev/null; do :; done
    run_health
  done
else
  echo "[agents-sim-watch] no inotifywait — falling back to 5s mtime poll (install inotify-tools for snappier feedback)"
  LAST=$(find "$DIST_DIR" "$WASM_DIR" -type f -newer /tmp/.never_exists -printf '%T@\n' 2>/dev/null | sort -rn | head -1)
  while true; do
    sleep 5
    NOW=$(find "$DIST_DIR" "$WASM_DIR" -type f -printf '%T@\n' 2>/dev/null | sort -rn | head -1)
    if [ "$NOW" != "$LAST" ]; then
      LAST="$NOW"
      run_health
    fi
  done
fi
