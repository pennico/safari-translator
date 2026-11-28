#!/bin/sh
# Linux only, for a host without root where setup.sh unpacked WebKit's libraries into jstest/.libs: starts
# Playwright's WebKit (WPE MiniBrowser, headless) with them. Its own wrapper replaces LD_LIBRARY_PATH, so this one adds
# jstest/.libs after the bundled ones. lib.mjs (launchWebKit) uses it only then; macOS and Linux hosts with the
# libraries installed use Playwright's WebKit directly.
set -eu
H="$(cd "$(dirname "$0")" && pwd)"
fail() { echo "webkit-run.sh: $*" >&2; exit 1; }
[ "$(uname)" = Linux ] || fail "Linux only; on macOS the tests use Playwright's WebKit directly"
D="$(ls -d "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"/webkit-*/minibrowser-wpe 2>/dev/null | tail -1)" || true
[ -n "$D" ] || fail "Playwright's WebKit is not installed: run jstest/setup.sh"
[ -f "$H/.libs/.webkit-ready" ] || [ -d "$H/.libs/gio-tls" ] || fail "no WebKit libraries in jstest/.libs: run jstest/setup.sh"
export WEBKIT_EXEC_PATH="$D/bin" WEBKIT_INJECTED_BUNDLE_PATH="$D/lib" WEBKIT_INSPECTOR_RESOURCES_PATH="$D/share"
export LD_LIBRARY_PATH="$D/lib:$D/sys/lib:$H/.libs/usr/lib/x86_64-linux-gnu:$H/.libs/lib/x86_64-linux-gnu"
MISSING="$(ldd "$D/bin/MiniBrowser" 2>/dev/null | sed -n 's/^[[:space:]]*\([^ ]*\) => not found.*/\1/p' | tr '\n' ' ')"
[ -z "$MISSING" ] || fail "libraries still missing: $MISSING(run jstest/setup.sh again)"
export WEBKIT_FORCE_COMPLEX_TEXT=1
# Software EGL (Mesa llvmpipe) from .libs, for a headless host without a GPU.
export __EGL_VENDOR_LIBRARY_DIRS="$H/.libs/usr/share/glvnd/egl_vendor.d" LIBGL_DRIVERS_PATH="$H/.libs/usr/lib/x86_64-linux-gnu/dri"
export EGL_PLATFORM=surfaceless LIBGL_ALWAYS_SOFTWARE=1
export GIO_EXTRA_MODULES="$H/.libs/gio-tls" # TLS only (glib-networking); its proxy/dconf modules break the network process
exec "$D/bin/MiniBrowser" "$@"
