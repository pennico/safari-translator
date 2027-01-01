# Development

How the code is laid out, how to test it, and how to update the bundled engine. What it does and why: README.md.
Building the Safari app: BUILD.md.

## Layout

```
extension/            the Web Extension (load unpacked in Chromium; Apple's converter wraps it for Safari)
  manifest.json       MV3; background: Safari uses "scripts" (a background page), Chromium the service worker
  background/         engine host, messages, right-click menu, ⇧⌘Y, toolbar badge
  content/content.js  page walking, applying, Show original, MutationObserver, status note, selection bubble
  engine/             engine.js (models, Bergamot, fastText), signature.js (content signature of the model list),
                      worker.js, vendor/ (pinned third-party files)
  popup/ options/ ui/ shared/ icons/
tools/                mac-build.sh, fetch-engine.mjs (re-download + check vendor files), make-icons.mjs, *.svg
jstest/               headless tests: all.mjs runs unit, test-signature, test, test-page, test-engine, test-popup,
                      webkit-engine;
                      speed.mjs, shots.mjs
scripts/              scan-private.sh, scan-commits.sh (CI: no private details in the tree, commits or tags)
```

No build step: the files in `extension/` are what Safari loads. JavaScript without a bundler or framework.

## Tests

The extension also loads unpacked in Chromium, so most of it is tested in headless Chromium with Playwright.

```sh
node tools/fetch-engine.mjs --check   # vendored engine files match their pinned SHA-256
cd jstest && ./setup.sh               # once: Playwright, Chromium and WebKit (Linux without root: libraries into .libs)
./run.sh all.mjs [--no-webkit]        # everything below in one go; exit 0 = all passed
node unit.mjs                         # engine-output parser and model-list rules, no browser
./run.sh test.mjs                     # acceptance checks in headless Chromium
./run.sh test-page.mjs                # page: restore, live text, inline markup, errors, note, bubble (some engine answers stubbed)
./run.sh test-engine.mjs [--no-webkit] # engine + background: memory, scheduling, offline models, messages (Chromium + WebKit)
./run.sh test-popup.mjs               # popup and Languages page
./run.sh webkit-engine.mjs            # the engine in WebKit (Safari's engine) next to Chromium (see below)
./run.sh speed.mjs [--url https://…]  # speed on the test article or a live page
./run.sh shots.mjs                    # screenshots of popup, page, bubble, Languages page → out/
```

Things to know:

- Each test run uses a **fresh** Chromium profile: Chrome keeps an unpacked extension's old service-worker script
  in a reused profile, so edits silently wouldn't load.
- Mozilla's attachment CDN answers **HTTP 406 to Chrome user agents** (Safari's and Node's get 200). The tests
  therefore route the CDN through `jstest/.models`, filled by Node's `fetch` the first time. Don't spoof the
  browser's user agent instead. In Safari this doesn't arise.
- The content script's isolated world is reached through the DevTools protocol (`contentEval` in `lib.mjs`). The
  bubble and the note live in a closed shadow root; `__stTranslatorDebug` exists only in that world.
- `webkit-engine.mjs` and the WebKit part of `test-engine.mjs` run the engine in Playwright's WebKit
  (`launchWebKit` in `lib.mjs`). On a **Mac** and on Linux with the libraries installed (root: setup.sh runs
  `playwright install-deps`; CI: `playwright install --with-deps webkit`) that is Playwright's own launcher. On
  **Linux without root** setup.sh unpacks the WPE MiniBrowser's ~200 Debian packages (gstreamer, gtk4, Mesa EGL,
  glib-networking …, about 500 MB) into `jstest/.libs`, and `webkit-run.sh` starts it with software EGL and only the
  GIO TLS module; it stops with an error naming what is missing. `./setup.sh --no-webkit` skips WebKit; then run the
  tests with `--no-webkit`.
- Test pages are in `jstest/fixtures/` (Danish text written for the tests; `cjk-ja`, `cjk-zh`, `cjk-ko`, `rtl-ar`,
  `rtl-he` in those languages, also written for the tests). `test-page.mjs` runs the five with stubbed engine answers
  (batch sizes, links and bold kept, an emptied bold refilled, restore exact); `test-engine.mjs` translates each with
  the real model (about 180 MB of models in `.models` the first time).
- Memory in WebKit: `engine.html` and `engine-rotate.html` start `fixtures/heap-worker.js` (served as
  `/ext/engine/test-heap-worker.js`: worker.js plus a `heap` method), so `webkit-engine.mjs` reports
  `HEAP8.buffer.byteLength` after each call and checks the 4-model rotation at ≤ 400 MB and ≤ 2 models per WASM instance, in WebKit
  and Chromium. The extension never loads that file.
- The model list's content signature: `test-signature.mjs` (Node, no browser) checks `engine/signature.js` against
  Mozilla's real list, signature and chain captured in `jstest/fixtures/signature/` (verified at the capture time,
  since the end-entity certificate expires after a few weeks), and against chains it builds at run time with fresh
  keys (wrong name, expired, not a CA, other root …). `test-engine.mjs` (priv-3) checks in the extension that a
  refused list is never saved, with Mozilla's live list changed per case through a route.
- The chain host (`content-signature-2.cdn.mozilla.net`) sends no CORS header. The extension reads it through its
  host permission; the plain-page harnesses (`engine.html`, `engine-rotate.html`) have none, so those runs get the file
  through `routeChain` in `lib.mjs` (fetched by Node, CORS header added, content unchanged).

## Bundled engine files (extension/engine/vendor/)

- Pinned by SHA-256 in `tools/fetch-engine.mjs`. `node tools/fetch-engine.mjs` downloads them again from their
  sources; `--check` only verifies.
- `bergamot-translator.js` must match `bergamot-translator.wasm`. Firefox ships the glue in its source tree and the
  WASM through Remote Settings (`translations-wasm-v2`). Update both together: take the glue from the Firefox revision
  whose `TranslationsParent.BERGAMOT_MAJOR_VERSION` matches the new WASM record, keep the model major version
  (`ENGINE_CONST.MODEL_MAJOR` in engine.js) in step with Firefox's `LANGUAGE_MODEL_MAJOR_VERSION`, run all tests and
  record the change in THIRD-PARTY.md.
- The WASM must not need relaxed SIMD while Safari versions before 27.3 are supported (Mozilla builds with
  `-msimd128`).

## Safari specifics

- `background` lists both `service_worker` (Chromium) and `scripts` with `preferred_environment: ["document",
  "service_worker"]`: Safari 18+ then uses a background page, which can start a Worker for the engine. If Safari
  refuses the Worker, the background page loads the engine itself (the background console says `[engine] worker
  failed …; running the engine in the background page`).
- Safari unloads an idle background after 30 seconds, even with a `sendMessage` reply pending. Long calls use a port
  (`engineLong` in shared/common.js) with progress messages, which keeps it alive.
- `wasm-unsafe-eval` in the extension CSP works from Safari 26, hence the minimum version.
- Context-menu items live in memory only: they are created again at every background start.
- `storage.local` is capped without `unlimitedStorage`; models live in IndexedDB.
- Model list signature, why this route: Remote Settings' `/changeset` (list + signature in one response) and the
  chain host send no CORS header; `/records` and the collection metadata do. So the list comes from `/records` (its
  ETag is the timestamp Mozilla signs) plus the collection's `signature`, and only the chain needs a host permission:
  one host, `https://content-signature-2.cdn.mozilla.net/*`. In WebKit a background page's fetch skips CORS only for
  *granted* patterns (`WebExtensionContext::corsDisablingPatterns`), and `<all_urls>` from the content scripts is
  already requested, so users who chose "Always Allow on Every Website" need nothing new. Safari does not list host
  permissions in its install prompt. If the chain can't be read, the list is not verified and not used: there is
  no fallback that skips the chain (the Languages page then names the host to allow). Like Firefox, every entry of
  the metadata's `signatures` (up to 4; `signature` when there is none) is tried and the first that verifies counts:
  around key rotations Mozilla lists more than one, and not all of them match the current list. A root change at
  Mozilla would stop list updates until the pinned hash (`ROOT_SHA256` in signature.js) is updated.

## When something fails in Safari

- **Background console**: Safari › Develop › Web Extension Background Content › Translator for Safari. Lines
  `[engine] …`.
- **Page side**: the page's Web Inspector, lines `[translator] …`; the popup shows the timings.
- **Models**: the Languages page (sizes, "incomplete", delete and re-download); IndexedDB `translator` in the
  background's inspector (stores `fileInfo`, `fileData`, `kv`).
- **Odd output in one paragraph**: the engine moved or dropped a tag, so that unit fell back to text-node translation
  (`stats.fallbacks`). Look at `parseOut`/`applyUnit` in content.js and add the case to `jstest/unit.mjs`.

## Releasing

1. Bump `version` in `extension/manifest.json`; add a CHANGELOG entry.
2. `node tools/fetch-engine.mjs --check` and `jstest/run.sh all.mjs` green (`speed.mjs` if the engine or the page
   code changed: README's speed table); look at the shots.
3. `scripts/scan-private.sh` on the tree and `scripts/scan-commits.sh` on the commits to push (CI runs both, and on a
   pushed `v*` tag scans the tag's message too).
4. Tag `vX.Y.Z`; the release notes are the CHANGELOG entry.
