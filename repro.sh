#!/usr/bin/env bash
# One-shot reproduction for biomejs/biome#11520.
#
# Clones a pinned commit of the midday monorepo (a public bun-workspaces
# TypeScript monorepo, ~2,000 source files), replaces its biome.json with a
# minimal config that enables a single `types`-domain rule, and drives the
# Biome 2.5.10 LSP daemon with a headless client while sampling its CPU.
#
# Expected result: the daemon's TypeAware project scan never converges and
# stays pinned at ~350-450% CPU until you kill it.
#
# Control: `./repro.sh --control` runs the same thing without the
# types-domain rule; the scan finishes in seconds and the daemon idles.
#
# Requirements: git, bun, node (>=18).
set -euo pipefail

cd "$(dirname "$0")"

MIDDAY_COMMIT="51587319f26a0ffaa9dfccab1920373cb65689b7"
TARGET="target-repo"

if [ ! -d "$TARGET" ]; then
  echo "Cloning midday at $MIDDAY_COMMIT..."
  git clone --filter=blob:none https://github.com/midday-ai/midday.git "$TARGET"
  git -C "$TARGET" checkout -q "$MIDDAY_COMMIT"
  echo "Installing its dependencies (bun, scripts disabled)..."
  (cd "$TARGET" && bun install --ignore-scripts)
fi

if [ ! -x node_modules/.bin/biome ]; then
  echo "Installing @biomejs/biome 2.5.10 for the harness..."
  npm install --no-fund --no-audit
fi

if [ "${1:-}" = "--control" ]; then
  echo "CONTROL RUN: no types-domain rule; expect the scan to converge."
  cp biome.control.json "$TARGET/biome.json"
else
  echo "BUG RUN: one types-domain rule enabled; expect a non-converging scan."
  cp biome.bug.json "$TARGET/biome.json"
fi

REPRO_ROOT="$(pwd)/$TARGET" \
REPRO_MATCH="$(pwd)/node_modules" \
REPRO_BIN="$(pwd)/node_modules/.bin/biome" \
node scripts/repro-daemon.mjs "${2:-120}"
