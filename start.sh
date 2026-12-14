#!/bin/bash
# ┌──────────────────────────────────────────────────────────────┐
# │  WebContainer OSS — start the bash terminal demo             │
# │                                                              │
# │  Usage: ./start.sh [--build]                                 │
# │                                                              │
# │    bash demo  → http://localhost:5210  (shell terminal)      │
# │                                                              │
# │  Flags:                                                      │
# │    --build    Rebuild the WebContainer package first         │
# └──────────────────────────────────────────────────────────────┘

set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
WC_PKG="$ROOT/packages/webcontainer"
BASH_DIR="$ROOT/demo/bash"

# Colors
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
CYAN='\033[0;36m'
DIM='\033[0;90m'
NC='\033[0m'

DO_BUILD=false

for arg in "$@"; do
  case "$arg" in
    --build)   DO_BUILD=true ;;
    --help|-h)
      head -11 "$0" | tail -9
      exit 0
      ;;
    *)
      echo "Unknown flag: $arg"
      exit 1
      ;;
  esac
done

# ── Build ─────────────────────────────────────────────────────
if $DO_BUILD; then
  echo -e "${CYAN}Building WebContainer package...${NC}"
  cd "$WC_PKG"
  npm run build 2>&1 | tail -1
  echo -e "${GREEN}✓${NC} Build complete"
fi

# ── Kill an existing server on the port ───────────────────────
kill_port() {
  local pids=$(lsof -t -i:"$1" 2>/dev/null)
  if [ -n "$pids" ]; then
    echo "$pids" | xargs kill -9 2>/dev/null || true
    sleep 1
  fi
}

# ── Start bash demo ───────────────────────────────────────────
kill_port 5210
echo -e "${CYAN}Starting bash demo...${NC}"
cd "$BASH_DIR"
npx vite --port 5210 > /tmp/bash-server.log 2>&1 &
BASH_PID=$!
sleep 2
if kill -0 $BASH_PID 2>/dev/null; then
  echo -e "${GREEN}✓${NC} Bash Terminal    → ${GREEN}http://localhost:5210/${NC}  ${DIM}(type commands directly)${NC}"
else
  echo -e "${YELLOW}⚠${NC} bash demo failed to start. Check /tmp/bash-server.log"
fi

echo ""
echo -e "${DIM}Tests:  node test-agentic.js   (35 tests)${NC}"
echo -e "${DIM}        node test-tools.mjs    (24 tests)${NC}"
echo ""
echo -e "${DIM}Logs:   /tmp/bash-server.log${NC}"
echo ""
echo -e "${DIM}Stop:   kill \$(lsof -t -i:5210)${NC}"
