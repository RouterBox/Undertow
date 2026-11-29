#!/bin/sh
# Installs the push guard in this clone: copies scripts/pre-push-guard.sh to
# <git dir>/hooks/pre-push. Run it again after the guard script changes.
# See docs/PUSH_GUARD.md.
set -e

cd "$(dirname "$0")/.."
hooks=$(git rev-parse --git-common-dir)/hooks
src=scripts/pre-push-guard.sh
dst=$hooks/pre-push

mkdir -p "$hooks"
if [ -f "$dst" ] && ! grep -q '^# undertow-pre-push-guard$' "$dst"; then
  mv "$dst" "$dst.before-guard"
  echo "install-hooks: an existing pre-push hook was moved to $dst.before-guard (git no longer runs it)"
fi
cp "$src" "$dst"
chmod +x "$dst"
echo "install-hooks: push guard installed at $dst"

if [ -n "$(git config --get core.hooksPath || true)" ]; then
  echo "install-hooks: WARNING: core.hooksPath is set, so git does not run hooks from $hooks" >&2
fi
