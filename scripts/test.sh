#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"

echo "=== Running Tests ==="
echo ""

# Step 1: Rust unit tests (native target)
echo "[test] Running Rust unit tests..."
cd "$ROOT_DIR"
cargo test --workspace
echo ""

# Step 2: TypeScript type check
echo "[test] Type-checking TypeScript..."
cd "$ROOT_DIR/packages/webcontainer"
npx tsc --noEmit
echo ""

# Step 3: TypeScript unit tests
echo "[test] Running TypeScript unit tests..."
npx vitest run
echo ""

echo "=== All tests passed ==="
