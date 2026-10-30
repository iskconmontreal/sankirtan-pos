#!/bin/sh
# Deploy the POS to Cloudflare Pages from the last commit only, so the local
# .claude/ folder and uncommitted edits never reach the public site.
set -e
cd "$(dirname "$0")"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Note: uncommitted changes are NOT deployed — only the last commit is."
fi

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
git archive HEAD | tar -x -C "$out"
echo "Deploying $(git log --oneline -1)"
npx wrangler pages deploy "$out" --project-name sankirtan --branch main
