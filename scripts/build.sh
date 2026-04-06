#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== Building WebContainer OSS ==="
echo ""

# Step 1: Build WASM
"$SCRIPT_DIR/build-wasm.sh" "$@"
echo ""

# Step 2: Build TypeScript
"$SCRIPT_DIR/build-ts.sh"
echo ""

echo "=== Build complete ==="
