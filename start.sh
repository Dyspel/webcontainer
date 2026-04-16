#!/bin/bash
# ┌──────────────────────────────────────────────────────────────┐
# │  WebContainer OSS — Start all services                       │
# │                                                              │
# │  Usage: ./start.sh [--build] [--ccwasm] [--bash] [--all]     │
# │                                                              │
# │  Services:                                                   │
# │    cc-wasm demo  → http://localhost:5200  (Claude Code CLI)  │
# │    bash demo     → http://localhost:5210  (Shell terminal)   │
# │                                                              │
# │  Flags:                                                      │
# │    --build    Rebuild the WebContainer package first          │
# │    --ccwasm   Start only the cc-wasm demo                    │
# │    --bash     Start only the bash demo                       │
# │    --all      Start both (default)                           │
# │    --sync     Sync OAuth credentials from ~/.claude/         │
# └──────────────────────────────────────────────────────────────┘

set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
WC_PKG="$ROOT/packages/webcontainer"
CCWASM_DIR="$ROOT/demo-ccwasm"
BASH_DIR="$ROOT/demo-bash"
CRED_DIR="$CCWASM_DIR/data/credentials"

# Colors
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
CYAN='\033[0;36m'
DIM='\033[0;90m'
NC='\033[0m'

DO_BUILD=false
DO_SYNC=false
START_CCWASM=false
START_BASH=false

# Parse args
if [ $# -eq 0 ]; then
  START_CCWASM=true
  START_BASH=true
fi
for arg in "$@"; do
  case "$arg" in
    --build)   DO_BUILD=true ;;
    --sync)    DO_SYNC=true ;;
    --ccwasm)  START_CCWASM=true ;;
    --bash)    START_BASH=true ;;
    --all)     START_CCWASM=true; START_BASH=true ;;
    --help|-h)
      head -17 "$0" | tail -15
      exit 0
      ;;
    *)
      echo "Unknown flag: $arg"
      exit 1
      ;;
  esac
done

# ── Sync credentials ──────────────────────────────────────────
if $DO_SYNC || { $START_CCWASM && [ ! -f "$CRED_DIR/default.json" ]; }; then
  echo -e "${CYAN}Syncing credentials...${NC}"
  if [ -f ~/.claude/.credentials.json ]; then
    mkdir -p "$CRED_DIR"
    cp ~/.claude/.credentials.json "$CRED_DIR/default.json"
    chmod 600 "$CRED_DIR/default.json"
    echo -e "${GREEN}✓${NC} Credentials synced from ~/.claude/.credentials.json"
  else
    echo -e "${YELLOW}⚠${NC} No credentials found. Run 'claude' and /login first, or use API key mode."
  fi
fi

# ── Build ─────────────────────────────────────────────────────
if $DO_BUILD; then
  echo -e "${CYAN}Building WebContainer package...${NC}"
  cd "$WC_PKG"
  npm run build 2>&1 | tail -1
  echo -e "${GREEN}✓${NC} Build complete"
fi

# ── Kill existing servers ─────────────────────────────────────
kill_port() {
  local pids=$(lsof -t -i:"$1" 2>/dev/null)
  if [ -n "$pids" ]; then
    echo "$pids" | xargs kill -9 2>/dev/null || true
    sleep 1
  fi
}

# ── Start cc-wasm demo ────────────────────────────────────────
if $START_CCWASM; then
  kill_port 5200
  echo -e "${CYAN}Starting cc-wasm demo...${NC}"
  cd "$CCWASM_DIR"
  npx vite --port 5200 > /tmp/ccwasm-server.log 2>&1 &
  CCWASM_PID=$!
  sleep 2
  if kill -0 $CCWASM_PID 2>/dev/null; then
    echo -e "${GREEN}✓${NC} Claude Code CLI  → ${GREEN}http://localhost:5200/${NC}"
  else
    echo -e "${YELLOW}⚠${NC} cc-wasm demo failed to start. Check /tmp/ccwasm-server.log"
  fi
fi

# ── Start bash demo ───────────────────────────────────────────
if $START_BASH; then
  kill_port 5210
  echo -e "${CYAN}Starting bash demo...${NC}"
  cd "$BASH_DIR"
  npx vite --port 5210 > /tmp/bash-server.log 2>&1 &
  BASH_PID=$!
  sleep 2
  if kill -0 $BASH_PID 2>/dev/null; then
    echo -e "${GREEN}✓${NC} Bash Terminal    → ${GREEN}http://localhost:5210/${NC}"
  else
    echo -e "${YELLOW}⚠${NC} bash demo failed to start. Check /tmp/bash-server.log"
  fi
fi

# ── Summary ───────────────────────────────────────────────────
echo ""
echo -e "${DIM}────────────────────────────────────────────${NC}"
$START_CCWASM && echo -e "  Claude Code CLI   ${GREEN}http://localhost:5200/${NC}  ${DIM}(select Credential Pool → Launch)${NC}"
$START_BASH   && echo -e "  Bash Terminal     ${GREEN}http://localhost:5210/${NC}  ${DIM}(type commands directly)${NC}"
echo -e "${DIM}────────────────────────────────────────────${NC}"
echo ""
echo -e "${DIM}Tests:  node test-agentic.js   (35 tests)${NC}"
echo -e "${DIM}        node test-tools.mjs    (24 tests)${NC}"
echo ""
echo -e "${DIM}Logs:   /tmp/ccwasm-server.log${NC}"
echo -e "${DIM}        /tmp/bash-server.log${NC}"
echo ""
echo -e "${DIM}Stop:   kill \$(lsof -t -i:5200 -i:5210)${NC}"
