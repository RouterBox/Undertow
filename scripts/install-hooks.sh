#!/bin/sh
# Installs the push guard in this clone: copies scripts/pre-push-guard.sh to
# <git dir>/hooks/pre-push. Run it again after the guard script changes.
# A pre-push hook that was already there (Git LFS installs one) is kept as
# pre-push.before-guard, and the guard runs it after its own checks pass.
# See docs/PUSH_GUARD.md.
set -e

cd "$(dirname "$0")/.."
hooks=$(git rev-parse --git-common-dir)/hooks
src=scripts/pre-push-guard.sh
dst=$hooks/pre-push

mkdir -p "$hooks"
if [ -f "$dst" ] && ! grep -q '^# undertow-pre-push-guard$' "$dst"; then
  if [ -e "$dst.before-guard" ]; then
    echo "install-hooks: $dst is not the guard, and $dst.before-guard already exists; merge the two by hand, then run this again" >&2
    exit 1
  fi
  mv "$dst" "$dst.before-guard"
  echo "install-hooks: the existing pre-push hook was moved to $dst.before-guard; the guard runs it after its own checks pass"
fi
cp "$src" "$dst"
chmod +x "$dst"
echo "install-hooks: push guard installed at $dst"

if [ -n "$(git config --get core.hooksPath || true)" ]; then
  echo "install-hooks: WARNING: core.hooksPath is set, so git does not run hooks from $hooks" >&2
fi
