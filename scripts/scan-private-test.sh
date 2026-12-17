#!/usr/bin/env bash
# Self-test of scan-private.sh and scan-commits.sh (CI runs it before the real scans): planted fake values must be
# caught without being printed, allow-listed ones must pass, and a broken extra pattern must fail the scan (exit 2).
# The planted values are split in this file so the tree scan does not see them. usage: scripts/scan-private-test.sh
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2
S="$PWD/scripts/scan-private.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fails=0

# expect <name> <wanted exit> <text that must not be printed or ""> <dir> [env assignments…]
expect() {
  local name="$1" want="$2" secret="$3" dir="$4" rc=0 out
  shift 4
  out=$(env -u PRIVATE_PATTERNS "$@" "$S" "$dir" 2>&1) || rc=$?
  if [ "$rc" != "$want" ]; then
    echo "FAIL  $name: exit $rc, wanted $want"; fails=$((fails + 1))
  elif [ -n "$secret" ] && printf '%s' "$out" | grep -qF -- "$secret"; then
    echo "FAIL  $name: printed the matching text"; fails=$((fails + 1))
  else
    echo "PASS  $name (exit $rc)"
  fi
}
plant() { # plant <dir> <text>: two files, the text in the first
  rm -rf "$1"; mkdir -p "$1"; printf 'line one\n%s\n' "$2" > "$1/a.txt"; printf 'clean\n' > "$1/b.txt"
}

IP="192.16""8.7.7"; MAIL="some.one""@example.org"; HOME_L="/ho""me/someone/x"; TAILNET="box.tail0000.ts"".net"
SRV="/op""t/someapp/x"; HAND="x/_hand""off/x/"; WORD="zqx""fakeword"
NOREPLY_GH="123+someone""@users.noreply.github.com"; NOREPLY_A="noreply""@anthropic.com"; WEB_USER="/ho""me/web_user/x"
DEPENDABOT="support""@github.com"; NEAR1="x.support""@github.com"; NEAR2="support""@github.com.example.org"

plant "$T/clean" "nothing to see"
expect "clean directory" 0 "" "$T/clean"
plant "$T/ip" "server at $IP today"
expect "built-in: home-network address" 1 "$IP" "$T/ip"
for v in "$MAIL" "$HOME_L" "$TAILNET" "$SRV" "$HAND" "$NEAR1" "$NEAR2"; do
  plant "$T/gen" "see $v here"
  expect "generic: ${v:0:3}… caught" 1 "$v" "$T/gen"
done
for v in "$NOREPLY_GH" "$NOREPLY_A" "$WEB_USER" "$DEPENDABOT"; do
  plant "$T/ok" "Co-Authored-By: x <$v>"
  expect "allow-list: ${v:0:5}… passes" 0 "" "$T/ok"
done
mkdir -p "$T/one"; printf 'a %s b\n' "$WORD" > "$T/one/only.txt"
expect "extra pattern, single file: caught, text not printed" 1 "$WORD" "$T/one" "PRIVATE_PATTERNS=$WORD"
expect "malformed extra pattern '(unclosed' fails the scan" 2 "" "$T/clean" "PRIVATE_PATTERNS=(unclosed"
expect "malformed extra pattern 'foo[' fails the scan" 2 "" "$T/ip" "PRIVATE_PATTERNS=foo["
expect "missing directory fails the scan" 2 "" "$T/does-not-exist"

# scan-commits.sh: a commit message and an annotated tag in a scratch repository
R="$T/repo"
mkdir -p "$R/scripts"; cp scripts/scan-private.sh scripts/scan-commits.sh "$R/scripts/"
git -C "$R" init -q
git -C "$R" -c user.name=t -c user.email="$NOREPLY_GH" add -A
git -C "$R" -c user.name=t -c user.email="$NOREPLY_GH" commit -qm "clean message" -m "Co-Authored-By: x <$NOREPLY_A>"
git -C "$R" -c user.name=t -c user.email="$NOREPLY_GH" tag -a v1 -m "release"
commits() { local want="$1" name="$2" rc=0; shift 2; env -u PRIVATE_PATTERNS "$R/scripts/scan-commits.sh" "$@" >/dev/null 2>&1 || rc=$?
  if [ "$rc" = "$want" ]; then echo "PASS  $name (exit $rc)"; else echo "FAIL  $name: exit $rc, wanted $want"; fails=$((fails + 1)); fi; }
commits 0 "commits: clean history and tag" HEAD --tag v1
git -C "$R" -c user.name=t -c user.email="$NOREPLY_GH" commit -q --allow-empty -m "notes in $SRV"
commits 1 "commits: path in a commit message caught" HEAD~1..HEAD
git -C "$R" -c user.name=t -c user.email="$NOREPLY_GH" tag -a v2 -m "built on $TAILNET"
commits 1 "commits: tag message caught" HEAD~1..HEAD~1 --tag v2
git -C "$R" -c user.name=t -c user.email="$MAIL" commit -q --allow-empty -m "fine"
commits 1 "commits: author e-mail caught" HEAD~1..HEAD

echo
[ "$fails" -eq 0 ] && { echo "scan self-test: all passed"; exit 0; }
echo "scan self-test: $fails failed"; exit 1
