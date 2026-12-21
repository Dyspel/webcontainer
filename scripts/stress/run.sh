#!/bin/bash
# Stress harnesses for the package as a consumer installs it.
#
#   scripts/stress/run.sh pack                        build and pack this checkout -> $WC_STRESS_PKG
#   scripts/stress/run.sh browser <vite|next> <minutes> <port>
#       A fresh Vite host page boots a container, installs a Vite (React) or
#       Next.js app, starts its dev server and opens it in an iframe; then
#       parallel request bursts (CONC=50,100,200) and an edit loop that waits
#       for each edit to show in the open preview through HMR (no reloads),
#       with bursts mixed in. SNAP=1 also snapshots every 20 edits and restores
#       one every 60, checking the preview follows. Result: $WC_STRESS_DIR/browser-<fw>.json
#   scripts/stress/run.sh node <tools|mcp|many|heap> [args]
#       tools.mjs <ops>                 mixed tool calls checked against a model of the files
#       mcp.mjs <requests>              webcontainer-mcp over stdio: ids, cancellation, errors
#       many-containers.mjs <n> <cycles> containers side by side: files, ports, fs.watch, memory
#       heap-per-op.mjs <kind> <n>      heap kept per operation after GC (exec, spawn, write, ...)
#
# Needs playwright (a repo devDependency) for the browser harness. Results and
# the installed consumer projects go to $WC_STRESS_DIR (default /tmp/wc-stress).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
DIR="${WC_STRESS_DIR:-/tmp/wc-stress}"; mkdir -p "$DIR"
PKG="${WC_STRESS_PKG:-$DIR/webcontainer.tgz}"
install_pkg() {   # $1: directory to make into a fresh consumer project
  rm -rf "$1"; mkdir -p "$1"; cp -r "$2"/. "$1"/
  (cd "$1" && node -e 'const f="package.json",fs=require("fs"),j=fs.existsSync(f)?JSON.parse(fs.readFileSync(f)):{name:"wc-stress",private:true,type:"module"};j.dependencies={...j.dependencies,"@dyspel/webcontainer":"file:"+process.argv[1]};fs.writeFileSync(f,JSON.stringify(j,null,1))' "$PKG" \
    && npm install --no-audit --no-fund >/dev/null)
}
case "${1:-}" in
  pack)
    (cd "$ROOT/packages/webcontainer" && npm run build >/dev/null && npm pack --pack-destination "$DIR" >/dev/null 2>&1)
    mv -f "$DIR"/dyspel-webcontainer-*.tgz "$PKG"; echo "$PKG" ;;
  browser)
    FW="$2"; MIN="$3"; PORT="$4"; A="$DIR/browser-$FW"
    [ -f "$PKG" ] || { echo "no package at $PKG: run '$0 pack' first"; exit 2; }
    # Vite may listen on IPv6 only, so ask by binding the way it will.
    node -e 'const s=require("net").createServer().once("error",()=>process.exit(1)).listen(+process.argv[1],"localhost",()=>s.close())' "$PORT" \
      || { echo "port $PORT busy"; exit 3; }
    install_pkg "$A" "$HERE/browser"
    (cd "$A" && npm install --no-audit --no-fund -D vite@^5.4.0 >/dev/null)
    mkdir -p "$A/public"; cp "$A/node_modules/@dyspel/webcontainer/dist/sw/service-worker.js" "$A/public/service-worker.js"
    (cd "$A" && exec ./node_modules/.bin/vite --port "$PORT" --strictPort > "$DIR/browser-$FW-host.log" 2>&1) & HOST=$!
    trap 'kill $HOST 2>/dev/null || true' EXIT
    sleep 4; kill -0 $HOST || { echo "host page server died"; tail -5 "$DIR/browser-$FW-host.log"; exit 4; }
    node "$HERE/browser/drive.mjs" \
      "http://localhost:$PORT/?fw=$FW&minutes=$MIN&conc=${CONC:-50,100,200}&snap=${SNAP:-0}" "$DIR/browser-$FW.json" "$MIN" ;;
  node)
    T="$2"; shift 2
    case "$T" in tools) F=tools.mjs ;; mcp) F=mcp.mjs ;; many) F=many-containers.mjs ;; heap) F=heap-per-op.mjs ;; *) echo "unknown: $T"; exit 2 ;; esac
    [ -f "$PKG" ] || { echo "no package at $PKG: run '$0 pack' first"; exit 2; }
    A="$DIR/node"
    # Reinstall only when the tarball is newer than the last install.
    if [ ! -f "$A/.pkg" ] || [ "$PKG" -nt "$A/.pkg" ]; then install_pkg "$A" "$(mktemp -d)"; touch "$A/.pkg"; fi
    cp "$HERE/$F" "$A/"; cd "$A" && exec node --expose-gc "$F" "$@" ;;
  *) sed -n 2,22p "$0"; exit 2 ;;
esac
