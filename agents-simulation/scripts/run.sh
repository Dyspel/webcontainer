#!/usr/bin/env bash
# Single-process runner with sensible defaults. Forwards --flags through.
set -euo pipefail
cd "$(dirname "$0")/.."
exec npx --no-install tsx src/cli.ts "$@"
