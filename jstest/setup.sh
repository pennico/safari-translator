#!/usr/bin/env bash
# Once per machine: Playwright in jstest/node_modules, its Chromium and its WebKit. Run again any time; it only adds
# what's missing. usage: ./setup.sh [--no-webkit]
# macOS: nothing else is needed (WebKit is Playwright's own build of Safari's engine).
# Linux: the browsers' system libraries. Root gets `playwright install-deps`; without root the Debian packages are
# downloaded and unpacked into jstest/.libs (git-ignored): run.sh puts them on LD_LIBRARY_PATH for Chromium and
# webkit-run.sh for WebKit (WPE MiniBrowser, ~200 packages, about 500 MB). The WebKit part is optional: the tests that
# use it take --no-webkit.
set -euo pipefail
cd "$(dirname "$0")"
WEBKIT=1
[ "${1:-}" = --no-webkit ] && WEBKIT=0
BROWSERS=(chromium)
[ "$WEBKIT" = 1 ] && BROWSERS+=(webkit)
[ -d node_modules/playwright ] || npm ci --silent --no-audit --no-fund
# Linux without root: the libraries come next, so Playwright's warning about them is only noise here.
if [ "$(uname)" = Linux ] && [ "$(id -u)" != 0 ]; then export PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1; fi
npx playwright install "${BROWSERS[@]}"
[ "$(uname)" = Linux ] || { echo "jstest ready"; exit 0; }
if [ "$(id -u)" = 0 ]; then
  npx playwright install-deps "${BROWSERS[@]}"
  echo "jstest ready"; exit 0
fi

L="$PWD/.libs"
PW="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
# unpack <package>…: download Debian packages without root and unpack them into .libs
unpack() {
  local T O f
  T="$(mktemp -d)"
  O=(-o "Dir::State=$T/state" -o "Dir::Cache=$T/cache" -o Debug::NoLocking=1 -o Dir::State::status=/var/lib/dpkg/status)
  mkdir -p "$T/state/lists/partial" "$T/cache/archives/partial" "$L"
  apt-get "${O[@]}" update -qq
  apt-get "${O[@]}" install -d -y -qq "$@" >/dev/null
  for f in "$T"/cache/archives/*.deb; do [ -e "$f" ] && dpkg-deb -x "$f" "$L"; done
  rm -rf "$T"
}

CHROME="$(ls -d "$PW"/chromium-*/chrome-linux*/chrome 2>/dev/null | tail -1)" || true
if [ -f "$L/fonts.conf" ]; then
  echo "Chromium: libraries in $L"
elif [ -n "$CHROME" ] && ! ldd "$CHROME" | grep -q 'not found'; then
  echo "Chromium: the system has its libraries"
else
  unpack libx11-6 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libasound2 libatk1.0-0 libatk-bridge2.0-0 \
    libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libxcb1 libxkbcommon0 \
    fonts-liberation
  # system-ui resolves to Liberation Sans, so screenshots show a proportional font as on a real device
  cat > "$L/fonts.conf" <<XML
<?xml version="1.0"?><fontconfig><dir>$L/usr/share/fonts</dir>
<alias binding="same"><family>system-ui</family><prefer><family>Liberation Sans</family></prefer></alias>
<alias binding="same"><family>sans-serif</family><prefer><family>Liberation Sans</family></prefer></alias></fontconfig>
XML
  echo "Chromium: libraries in $L"
fi

[ "$WEBKIT" = 1 ] || { echo "jstest ready (Chromium only; run the WebKit checks with --no-webkit to skip them)"; exit 0; }
WPE="$(ls -d "$PW"/webkit-*/minibrowser-wpe 2>/dev/null | tail -1)" || true
[ -n "$WPE" ] || { echo "setup: Playwright's WebKit (WPE) is missing after install" >&2; exit 1; }
if [ -f "$L/.webkit-ready" ]; then
  echo "WebKit: libraries in $L"
elif ! LD_LIBRARY_PATH="$WPE/lib:$WPE/sys/lib" ldd "$WPE/bin/MiniBrowser" | grep -q 'not found'; then
  echo "WebKit: the system has its libraries"
else
  # The package list Playwright itself would install (its install-dependencies.sh), plus software EGL (Mesa) for a
  # host without a GPU and glib-networking for TLS.
  mapfile -t PKGS < <(sed -n 's/^REQUIREDPACKAGES="\(.*\)"$/\1/p' "$WPE/install-dependencies.sh" | tr ' ' '\n' | sed 's/:amd64$//' | sed '/^$/d')
  [ "${#PKGS[@]}" -gt 0 ] || { echo "setup: no package list in $WPE/install-dependencies.sh" >&2; exit 1; }
  unpack "${PKGS[@]}" libegl-mesa0 libgl1-mesa-dri glib-networking
  # Only the GIO TLS module: the proxy and dconf modules break WebKit's network process here.
  mkdir -p "$L/gio-tls"
  ln -sf ../usr/lib/x86_64-linux-gnu/gio/modules/libgiognutls.so "$L/gio-tls/libgiognutls.so"
  [ -e "$L/gio-tls/libgiognutls.so" ] || { echo "setup: glib-networking's TLS module was not unpacked" >&2; exit 1; }
  touch "$L/.webkit-ready"
  echo "WebKit: libraries in $L"
fi
echo "jstest ready"
