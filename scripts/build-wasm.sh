#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
OUT_DIR="$ROOT_DIR/packages/webcontainer/wasm"

cd "$ROOT_DIR"

PROFILE="${1:-release}"

echo "[build-wasm] Building kernel crate for wasm32 ($PROFILE)..."

if [ "$PROFILE" = "dev" ]; then
    cargo build --target wasm32-unknown-unknown -p webcontainer-kernel
    WASM_FILE="target/wasm32-unknown-unknown/debug/webcontainer_kernel.wasm"
else
    cargo build --target wasm32-unknown-unknown --release -p webcontainer-kernel
    WASM_FILE="target/wasm32-unknown-unknown/release/webcontainer_kernel.wasm"
fi

WASM_BINDGEN_VERSION="0.2.117"

echo "[build-wasm] Generating JS/TS bindings (wasm-bindgen $WASM_BINDGEN_VERSION)..."

# Verify wasm-bindgen-cli version matches Cargo.lock
if command -v wasm-bindgen &> /dev/null; then
    INSTALLED_VERSION=$(wasm-bindgen --version | grep -oP '\d+\.\d+\.\d+')
    if [ "$INSTALLED_VERSION" != "$WASM_BINDGEN_VERSION" ]; then
        echo "[build-wasm] ERROR: wasm-bindgen-cli $INSTALLED_VERSION != expected $WASM_BINDGEN_VERSION"
        echo "[build-wasm] Run: cargo install wasm-bindgen-cli@$WASM_BINDGEN_VERSION"
        exit 1
    fi
fi

wasm-bindgen "$WASM_FILE" \
    --out-dir "$OUT_DIR" \
    --out-name webcontainer_kernel \
    --target web

WASM_OUT="$OUT_DIR/webcontainer_kernel_bg.wasm"

# Run wasm-opt if available (install via: cargo install wasm-opt)
if command -v wasm-opt &> /dev/null && [ "$PROFILE" = "release" ]; then
    echo "[build-wasm] Running wasm-opt -O4..."
    BEFORE_SIZE=$(du -b "$WASM_OUT" | cut -f1)
    wasm-opt -O4 --strip-debug --strip-producers \
        --zero-filled-memory --enable-bulk-memory \
        "$WASM_OUT" -o "$WASM_OUT"
    AFTER_SIZE=$(du -b "$WASM_OUT" | cut -f1)
    SAVED=$((BEFORE_SIZE - AFTER_SIZE))
    echo "[build-wasm] wasm-opt saved $((SAVED / 1024))KB"
else
    if [ "$PROFILE" = "release" ]; then
        echo "[build-wasm] wasm-opt not found, skipping optimization (install: cargo install wasm-opt)"
    fi
fi

echo "[build-wasm] Output written to $OUT_DIR"
echo "[build-wasm] WASM size: $(du -h "$WASM_OUT" | cut -f1)"

# Size budget check
MAX_SIZE=$((2 * 1024 * 1024))  # 2MB budget
ACTUAL_SIZE=$(du -b "$WASM_OUT" | cut -f1)
if [ "$ACTUAL_SIZE" -gt "$MAX_SIZE" ]; then
    echo "[build-wasm] WARNING: WASM binary exceeds 2MB budget! ($ACTUAL_SIZE bytes)"
    exit 1
fi
echo "[build-wasm] Size budget: $(( ACTUAL_SIZE * 100 / MAX_SIZE ))% of 2MB limit"
