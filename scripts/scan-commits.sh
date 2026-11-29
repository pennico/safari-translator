#!/usr/bin/env bash
# Scans what a push makes public besides the tree: author and committer of each commit, its message, and the tagger
# and message of annotated tags. Writes them to a temporary directory (one file per object, never fewer than two)
# and runs scan-private.sh on it, which prints file:line only.
# usage: scripts/scan-commits.sh [<rev-range>] [--tag <name>]…
#        default range: origin/main..HEAD; a single revision means its whole history
# Exit codes as scan-private.sh (0 clean, 1 hit, 2 the scan failed).
set -euo pipefail
cd "$(dirname "$0")/.."
RANGE=""
TAGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) [ $# -ge 2 ] || { echo "scan-commits: --tag needs a name" >&2; exit 2; }; TAGS+=("$2"); shift 2 ;;
    *) RANGE="$1"; shift ;;
  esac
done
[ -n "$RANGE" ] || [ "${#TAGS[@]}" -gt 0 ] || RANGE="origin/main..HEAD"

D="$(mktemp -d)"
trap 'rm -rf "$D"' EXIT  # the exit code is set explicitly below (bash 3.2 would report the trap's)
n=0
if [ -n "$RANGE" ]; then
  revs=$(git rev-list "$RANGE") || { echo "scan-commits: bad range $RANGE" >&2; exit 2; }
  for c in $revs; do
    git log -1 --format='%an%n%ae%n%cn%n%ce%n%B' "$c" > "$D/commit-$c.txt"
    n=$((n + 1))
  done
fi
for t in ${TAGS[@]+"${TAGS[@]}"}; do  # empty array + set -u: bash 3.2 (macOS) errors
  [ "$(git cat-file -t "refs/tags/$t" 2>/dev/null)" = tag ] || { echo "scan-commits: no annotated tag $t (lightweight tags have no message)" >&2; continue; }
  git cat-file tag "refs/tags/$t" | sed '/^-----BEGIN PGP SIGNATURE-----$/,$d' > "$D/tag-$n.txt"
  n=$((n + 1))
done
# At least two files, so no grep run ever sees a single file (older greps then print the match).
printf 'scan-commits placeholder\n' > "$D/zz-placeholder-1.txt"
printf 'scan-commits placeholder\n' > "$D/zz-placeholder-2.txt"
echo "scan-commits: $n object(s)"
rc=0; scripts/scan-private.sh "$D" || rc=$?
exit "$rc"
