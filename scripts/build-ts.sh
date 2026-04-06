#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
PKG_DIR="$ROOT_DIR/packages/webcontainer"

echo "[build-ts] Building TypeScript package..."

cd "$PKG_DIR"

# Type check
npx tsc --noEmit

# Build
npx tsc

echo "[build-ts] Output written to $PKG_DIR/dist/"
