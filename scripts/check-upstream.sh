#!/usr/bin/env bash
# Preview committed refs only. Fetch separately so historical checks are repeatable.
set -euo pipefail
export LC_ALL=C

if (( $# > 2 )); then
  echo "Usage: bash scripts/check-upstream.sh [fork-ref [upstream-ref]]" >&2
  exit 2
fi

fork=$(git rev-parse --verify --end-of-options "${1:-HEAD}^{commit}") || exit 2
upstream=$(git rev-parse --verify --end-of-options "${2:-upstream/dev}^{commit}") || exit 2
base=$(git merge-base "$fork" "$upstream") || {
  echo "No merge base found. Check refs and fetch full history." >&2
  exit 2
}

printf 'Fork %s, upstream %s\n' "$fork" "$upstream"
printf 'Commits unique to fork and upstream, respectively: '
git rev-list --left-right --count "$fork...$upstream"

# Include clean auto-merges in review. Rename sources and targets both matter.
echo "Paths changed on both sides since $base:"
{
  git diff --no-renames --name-only "$base" "$fork"
  git diff --no-renames --name-only "$base" "$upstream"
} | sort | uniq -d

# Preserve Git's conflict diagnostics and exit status, including rename conflicts.
echo "Merge tree and any conflicts:"
git merge-tree --write-tree --name-only "$fork" "$upstream"
echo "Clean merge preview. Review shared paths and run tests before pushing."
