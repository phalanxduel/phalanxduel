#!/usr/bin/env bash
set -euo pipefail

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  echo "Usage: scripts/release/release-tag.sh"
  echo ""
  echo "Tags the current commit with the new version and pushes."
  exit 0
fi

NEW_VER=$(grep '"version":' shared/package.json | head -n 1 | awk -F '"' '{print $4}')

echo "🏷️  Tagging and pushing v$NEW_VER..."

# Only commit if there are changes
if ! git diff --quiet || ! git diff --cached --quiet || [ -n "$(git ls-files --others --exclude-standard)" ]; then
    # We shouldn't use `git add .` safely, but for now we'll add tracked modifications and doc artifacts
    git add shared/package.json engine/package.json server/package.json client/package.json admin/package.json package.json pnpm-lock.yaml CHANGELOG.md shared/src/schema.ts docs/
    git commit -m "chore: release v$NEW_VER"
else
    echo "⚠️ No changes to commit"
fi

if grep -q "v$NEW_VER" < <(git tag -l "v$NEW_VER"); then
    echo "⚠️ Tag v$NEW_VER already exists locally. Deleting and recreating..."
    git tag -d "v$NEW_VER"
fi

git tag -a "v$NEW_VER" -m "Release v$NEW_VER"

echo "🚀 Pushing code and tags to origin..."
git push origin HEAD && git push origin --tags

echo "✅ Tagging complete. Next: pnpm deploy:production"
