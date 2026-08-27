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
# Sweep: `./repro.sh --sweep` moves the same checkout through nine parents
# whose names grow by one character, probing 90s at nine consecutive absolute
# path lengths. The outcome is path-length dependent (see the README), so a
# sweep shows both behaviors on one clone regardless of where you cloned.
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

# The measurement is only valid against the pristine tree. A pruned or
# otherwise modified checkout can converge and look like the bug is gone
# (smaller dependency graphs converge; see the README's reduction notes).
# biome.json and bun.lock are exempt: this script replaces the former, and
# its own `bun install` may rewrite the latter.
# Note: command substitution, not `grep -q` - with `set -o pipefail`, grep -q
# exiting early can SIGPIPE git and flip the condition.
dirty=$(git -C "$TARGET" status --porcelain | grep -vE '^.. (biome\.json|bun\.lock)$' || true)
if [ -n "$dirty" ]; then
  echo "ERROR: $TARGET/ has local modifications beyond biome.json/bun.lock:" >&2
  echo "$dirty" | head -5 >&2
  echo "Restore it first:  git -C $TARGET checkout -- . && (cd $TARGET && bun install --ignore-scripts)" >&2
  exit 1
fi

if [ ! -x node_modules/.bin/biome ]; then
  echo "Installing @biomejs/biome 2.5.10 for the harness..."
  npm install --no-fund --no-audit
fi

if [ "${1:-}" = "--sweep" ]; then
  # Probe the same tree at nine consecutive absolute root path lengths by
  # moving it through parents whose names grow by one character. The tree is
  # always moved back, even on Ctrl-C.
  cp biome.bug.json "$TARGET/biome.json"
  HERE="$(pwd)"
  CUR=""
  restore_target() {
    if [ -n "$CUR" ] && [ -d "$HERE/$CUR/$TARGET" ]; then
      mv "$HERE/$CUR/$TARGET" "$HERE/$TARGET"
    fi
    rm -rf "$HERE"/sweep-p*/
  }
  trap restore_target EXIT
  pad="p"
  results=""
  for i in 1 2 3 4 5 6 7 8 9; do
    par="sweep-$pad"
    pad="${pad}p"
    mkdir -p "$HERE/$par"
    CUR="$par"
    mv "$HERE/$TARGET" "$HERE/$par/$TARGET"
    root="$HERE/$par/$TARGET"
    echo ""
    echo "=== sweep $i/9: root length ${#root} ==="
    rc=0
    REPRO_ROOT="$root" \
    REPRO_MATCH="$HERE/node_modules" \
    REPRO_BIN="$HERE/node_modules/.bin/biome" \
    node scripts/repro-daemon.mjs 90 || rc=$?
    case "$rc" in
      1) results="$results
  length ${#root}: LOCK (not converged)" ;;
      0) results="$results
  length ${#root}: converge" ;;
      *) results="$results
  length ${#root}: inconclusive (rc=$rc)" ;;
    esac
    mv "$HERE/$par/$TARGET" "$HERE/$TARGET"
    CUR=""
    rmdir "$HERE/$par"
  done
  trap - EXIT
  echo ""
  echo "=== sweep summary ===$results"
  exit 0
elif [ "${1:-}" = "--control" ]; then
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
