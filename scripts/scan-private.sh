#!/usr/bin/env bash
# Fails if a file contains a private pattern. Prints file:line (or the file name) only, never the matching text.
#   built-in, always:  home-network addresses, key- and token-shaped strings, Mac home folders;
#   built-in, generic: e-mail addresses, Linux home folders, tailnet names, server and handoff paths (with a short
#                      allow-list: GitHub/Anthropic noreply addresses, the support address of GitHub in Dependabot's
#                      sign-off line, Emscripten's /home/web_user, /opt/homebrew);
#   extra:             PRIVATE_PATTERNS (CI: the repository secret; locally: one regex per line in
#                      private/patterns.txt, which git ignores).
# Exit: 0 clean, 1 private pattern found, 2 the scan itself failed (bad extra pattern, unreadable file): fail closed.
# usage: scripts/scan-private.sh          the tracked and untracked (not ignored) files of this checkout
#        scripts/scan-private.sh <dir>    every file under <dir>, e.g. an unpacked `git archive` or scan-commits.sh output
set -euo pipefail
cd "$(dirname "$0")/.."
die() { echo "scan-private: $*" >&2; exit 2; }

PATTERNS='192\.168\.[0-9]|(^|[^0-9.])10\.[0-9]+\.[0-9]+\.[0-9]+([^0-9.]|$)|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+|AIza[A-Za-z0-9_-]{10}|gh[pousr]_[A-Za-z0-9]{20}|github_pat_[A-Za-z0-9_]{20}|sk-[A-Za-z0-9-]{20}|-----BEGIN [A-Z ]*PRIVATE KEY|/Users/[A-Za-z]'
GENERIC='[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|/home/[A-Za-z0-9_.-]+|[A-Za-z0-9-]+\.ts\.net|/(opt|srv|workspace)/[A-Za-z0-9._-]+|_handoffs?/'
ALLOW='^([0-9]+\+)?[A-Za-z0-9-]+@users\.noreply\.github\.com$|^noreply@(anthropic|github)\.com$|^support@github\.com$|^/home/web_user$|^/opt/homebrew$'

EXTRA="${PRIVATE_PATTERNS:-}"
if [ -z "$EXTRA" ] && [ -f private/patterns.txt ]; then
  EXTRA=$(grep -v '^\s*\(#\|$\)' private/patterns.txt | paste -sd'|' - || true)
fi
# A malformed extra pattern must stop the scan, not switch it off (grep exits 2 on a bad regex).
if [ -n "$EXTRA" ]; then
  rc=0; grep -qE -e "$EXTRA" /dev/null 2>/dev/null || rc=$?
  [ "$rc" -ge 2 ] && die "PRIVATE_PATTERNS / private/patterns.txt is not a valid extended regex"
  PATTERNS="${PATTERNS}|${EXTRA}"
fi

# No mapfile and no empty "${arr[@]}" under set -u: macOS still ships bash 3.2.
FILES=()
if [ $# -gt 0 ]; then
  BASE="$1"
  [ -d "$BASE" ] || die "no directory $BASE"
  while IFS= read -r f; do FILES+=("$f"); done < <(cd "$BASE" && find . -type f ! -path './.git/*' | sed 's|^\./||' \
    | { grep -v '^scripts/scan-private\.sh$' || true; } | sort)
else
  BASE=.
  while IFS= read -r f; do [ -f "$f" ] && FILES+=("$f"); done < <(git ls-files --cached --others --exclude-standard \
    | { grep -v '^scripts/scan-private\.sh$' || true; } | sort -u)
fi
[ "${#FILES[@]}" -eq 0 ] && { echo "no files to scan"; exit 0; }

# grep: 0 = match, 1 = none, 2 = error. -H always names the file, so a single file never prints its text.
scan() { # $1 = regex; prints file:line:match (kept in memory, never shown)
  local rc=0 out
  out=$(cd "$BASE" && grep -HnIiEo -e "$1" -- "${FILES[@]}") || rc=$?
  [ "$rc" -ge 2 ] && die "grep failed (rc $rc)"
  printf '%s' "$out"
}
names() { # file names that match $1
  local rc=0 out
  out=$(printf '%s\n' "${FILES[@]}" | grep -iE -e "$1") || rc=$?
  [ "$rc" -ge 2 ] && die "grep failed on file names (rc $rc)"
  printf '%s' "$out"
}

HITS=$(scan "$PATTERNS" | cut -d: -f1,2 | sort -u)
# Generic shapes: drop allow-listed matches, keep file:line of the rest (the match is what follows file:line:).
GEN=$(scan "$GENERIC" | ALLOW="$ALLOW" awk -F: '{ m = $0; sub(/^[^:]*:[^:]*:/, "", m); if (tolower(m) !~ tolower(ENVIRON["ALLOW"])) print $1 ":" $2 }' | sort -u)
NAMES=$( { names "$PATTERNS"; echo; names "$GENERIC"; } | sed '/^$/d' | sort -u)

if [ -n "$HITS$GEN$NAMES" ]; then
  echo "Private patterns found (file:line, or file name):" >&2
  printf '%s\n' "$HITS" "$GEN" "$NAMES" | sed '/^$/d' | sort -u >&2
  exit 1
fi
echo "No private patterns in ${#FILES[@]} files."
[ -n "$EXTRA" ] || echo "(only the built-in patterns: set PRIVATE_PATTERNS or private/patterns.txt for the rest)"
