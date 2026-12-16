#!/usr/bin/env bash
# Sync EGM content from the upstream clone into this package, then apply the
# scripted pi adaptations. Fails (set -e + pattern checks in adapt-pi.mjs) when
# upstream drifts from the patterns we substitute.
#
# The copy and adaptation run in a staging directory; the vendored skills/,
# agents/ and resources/ trees are only swapped in after adaptation succeeds,
# and the previous trees are restored if a swap step fails.
#
# Usage: EGM_UPSTREAM=/path/to/clone ./scripts/sync-upstream.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UPSTREAM="${EGM_UPSTREAM:-$(dirname "$ROOT")/elephant-goldfish-model}"

if [ ! -d "$UPSTREAM/skills" ] || [ ! -d "$UPSTREAM/agents" ] || [ ! -d "$UPSTREAM/resources" ]; then
  echo "error: upstream clone not found or incomplete at $UPSTREAM" >&2
  echo "       expected skills/, agents/ and resources/; clone it or set EGM_UPSTREAM=/path/to/elephant-goldfish-model" >&2
  exit 1
fi

echo "upstream: $UPSTREAM"

STAGE="$(mktemp -d "$ROOT/.sync-stage.XXXXXX")"
SWAPPED=0
cleanup() {
  if [ "$SWAPPED" -ne 1 ]; then
    # Interrupted or failed mid-swap: put back any previous tree we moved away.
    for dir in skills agents resources; do
      if [ -e "$STAGE/old-$dir" ]; then
        rm -rf "${ROOT:?}/$dir"
        mv "$STAGE/old-$dir" "$ROOT/$dir" || true
      fi
    done
  fi
  rm -rf "$STAGE"
}
trap cleanup EXIT

for dir in skills agents resources; do
  cp -R "$UPSTREAM/$dir" "$STAGE/$dir"
done

# Adapt in the staging tree (adapt-pi.mjs derives its ROOT from its own path).
mkdir -p "$STAGE/scripts"
cp "$ROOT/scripts/adapt-pi.mjs" "$STAGE/scripts/adapt-pi.mjs"
node "$STAGE/scripts/adapt-pi.mjs"

# Move the previous trees aside, then move the adapted trees into place.
for dir in skills agents resources; do
  if [ -e "$ROOT/$dir" ]; then
    mv "$ROOT/$dir" "$STAGE/old-$dir"
  fi
done
for dir in skills agents resources; do
  mv "$STAGE/$dir" "$ROOT/$dir"
done
SWAPPED=1

echo "vendored skills/, agents/, resources/"
