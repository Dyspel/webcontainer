#!/usr/bin/env bash
# Refresh a Dyspel-integrated webcontainer after touching this repo.
#
# What it does, in order:
#   1. Build the TypeScript dist so any source changes under
#      packages/webcontainer/{src,worker,sw} land in dist/.
#   2. Copy the freshly built service worker to Dyspel's public/
#      dir so the frontend serves it from the root (required for
#      the SW to claim scope "/"). The path assumes the checkout
#      at /data2/code/Dyspel/cwd/frontend; override with DYSPEL_FRONTEND.
#   3. Optionally rebuild the Rust WASM kernel when --wasm is passed
#      (slow; only needed if crates/ changed).
#
# After running: unregister the SW in the browser and hard-reload the
# Dyspel tab TWICE — the first load installs, the second has the SW
# as controller.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
WEBCONTAINER_DIR="${REPO_ROOT}/packages/webcontainer"
DYSPEL_FRONTEND="${DYSPEL_FRONTEND:-/data2/code/Dyspel/cwd/frontend}"

rebuild_wasm=false
for arg in "$@"; do
  case "$arg" in
    --wasm|-w) rebuild_wasm=true ;;
    --help|-h)
      sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'
      exit 0 ;;
  esac
done

if $rebuild_wasm; then
  echo "[refresh] rebuilding Rust kernel..."
  bash "${REPO_ROOT}/scripts/build-wasm.sh" release
fi

echo "[refresh] building TypeScript dist..."
(cd "${WEBCONTAINER_DIR}" && npm run --silent build)

if [ ! -d "${DYSPEL_FRONTEND}/public" ]; then
  echo "[refresh] warning: ${DYSPEL_FRONTEND}/public not found — skipping SW copy"
  echo "[refresh] set DYSPEL_FRONTEND=/path/to/frontend if you run from elsewhere"
  exit 0
fi

echo "[refresh] copying wc-sw.js to ${DYSPEL_FRONTEND}/public/"
cp "${WEBCONTAINER_DIR}/dist/sw/service-worker.js" "${DYSPEL_FRONTEND}/public/wc-sw.js"

echo "[refresh] done."
echo "[refresh] next steps: "
echo "  1. In the Dyspel tab: DevTools → Application → Service Workers → Unregister"
echo "  2. Hard-reload twice (first installs, second controls)"
echo "  3. Re-upload / re-run your project"
