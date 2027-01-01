# Changelog

## 0.4.0 — 2027-01-01
Mozilla's model list is now verified the way Firefox verifies it, and Chinese, Japanese, Korean, Arabic and Hebrew
pages translate into English with their formatting kept.

Security
- Mozilla's model list is checked against its content signature before it is saved or used, as Firefox does: ECDSA
  P-384 over the whole list, with the certificate chain walked to Mozilla's content-signing root (pinned by SHA-256).
  A list that does not verify (changed, older than the saved one, signed by another chain) is refused; the saved list
  stays in use and the Languages page says "Mozilla's model list could not be verified; using the saved list". A list
  saved by an earlier version is fetched and verified again before it is used. Before, a rewritten list could make
  the extension install other models (for example Swedish files for Danish).
- New website access for one host, `content-signature-2.cdn.mozilla.net`, where Mozilla publishes the certificate
  chain (it sends no CORS header). The list itself now comes from the list and collection addresses on
  `firefox.settings.services.mozilla.com` (as before), not from any new host.

Page
- Chinese, Japanese, Korean, Arabic and Hebrew pages (Mozilla now has models from these into English) are tested.
  - Text without spaces (Chinese, Japanese) is counted in words by the browser's word segmenter (about two
    characters per word where it has none). Before, a whole paragraph counted as one word: the first screen could go
    to the engine as the whole page in one call (slow first screen), and the word counts were far too low.
  - Bold, links and other formatting between Chinese or Japanese characters, or before a Korean particle
    ("<b>서울시</b>는"), keep their formatting. Before, an element with a letter on both sides was taken as part of
    one word and its formatting was emptied.
  - When the engine empties a bold or similar element, the words moved back into it are word segments in Chinese
    or Japanese text (nothing moves where the browser has no segmenter); text is never dropped or doubled.
  - Blocks translated out of a right-to-left page (Arabic, Hebrew → English) get `dir="auto"`, so the English reads
    left to right with its full stop at the end; Show original removes it.
- No space is put back between a link and the punctuation after it ("events , and", also full-width 、。).

Tests
- The WebKit engine test reports the WASM heap after each call and runs the 4-model rotation with the same bound
  as Chromium (at most 2 models and 400 MB per WASM instance; measured 289 MB).

## 0.3.0 — 2026-11-28
A review of 0.2.0 found bugs in memory use, restoring pages and messages, and gaps in the tests; this release fixes them.

Engine and background
- Memory: at most one language pair and its pivot through English (about 150 MB, up to about 300 MB) are loaded at a
  time; switching to other languages starts a fresh engine (0.2–0.5 s) and an idle engine is freed after 5 minutes.
  Before, every model stayed loaded and after a few language changes the engine could fail with "memory access out of
  bounds".
- One engine job at a time; first-screen and selection work goes first, and tabs take turns.
- Models: the installed version is used until you update it on the Languages page, also when Mozilla lists a newer one
  or the network is down. The model list is answered from the saved copy at once and refreshed in the background
  (8 s timeout, one hour back-off after a failure).
- "Always translate" downloads by itself only the language pair it was ticked for; any other language shows a
  "Translate from …? Downloads N MB from Mozilla" note with a Download button.
- Messages are checked by sender: a page's content script can act on its own tab only and cannot delete or download
  models. Odd language codes in a page (`<html lang="constructor">`) no longer break anything.
- Error messages say what went wrong in plain words ("Couldn't download the Danish → English model …").
- Text with control characters (NUL and others) no longer stops the engine; a failing sentence is left as it is and
  the rest of the page is translated.
- Frames without their own address (about:blank, srcdoc) are translated with the page.

Page
- Show original keeps what the page changed meanwhile: added nodes stay, moved nodes are not pulled back.
- Live text (counters, updates) is translated every time; a page that keeps putting its own text back is left alone
  after 5 rounds instead of looping.
- No attribute translation inside editable areas and code; attributes the page changes later are translated.
- Emptied bold/italic/span get their words back; a word starting with a drop cap stays whole.
- `<html lang>` is the target language while translated (`dir="auto"` on translated blocks for right-to-left targets),
  restored by Show original.
- When the background goes away, the translated text is kept and the note says so; Translate starts over.
- The status note and the selection bubble work with the keyboard and screen readers; the bubble copies through the
  clipboard API only.

Popup and Languages page
- The button reads "Stop" while translating; the download bar no longer flickers; errors show their reason.
- Download failures show in their row on the Languages page; keyboard focus stays on the pair; buttons and bars are
  named for screen readers; better contrast; the shortcut hint shows the key actually assigned.

Licences, tests, CI
- `LICENSE-bergamot-third-party.txt` lists the licences of the code compiled into the engine (Marian, SentencePiece,
  Abseil, protobuf-lite, intgemm, CLI11 and others); `LICENSE-lid176.txt` credits the language-detection model
  (CC BY-SA 3.0). Both are pinned in `tools/fetch-engine.mjs`.
- Tests: `jstest/all.mjs` runs the whole suite; new page, engine/background and popup checks; the WebKit checks run on
  macOS with Playwright's WebKit and on Linux without root (`setup.sh` installs WebKit too); checks that could not fail
  now assert real output.
- CI: the private-pattern list is a secret; the scan fails on a broken pattern, has generic built-in patterns, never
  prints a match, and also scans commit authors, messages and tags; actions pinned by SHA on Node 24; model cache;
  shellcheck; WebKit checks. The scan scripts also run with macOS's bash 3.2 (they fail closed there too).

## 0.2.0 — 2026-11-17
First public release.
- Renamed to **Translator for Safari** (app and extension). The bundle id stays `dk.pennico.safari-translator`, so an
  installed 0.1.0 keeps its settings and models; `tools/mac-build.sh` removes the old `Translator.app`.
- `tools/mac-build.sh`: `--unsigned` for builds without a certificate, `BUNDLE_ID=…` for your own id, stops unless
  the build succeeded and both bundle ids are right (Xcode 27's converter names the app after the app name).
- Licence: MPL-2.0. Public docs: README, BUILD.md, DEVELOPMENT.md; CI runs the unit and headless Chromium tests and
  a scan for private details.
- `jstest/setup.sh` works on macOS and on Linux with or without root.

## 0.1.0 — 2026-11-17
First version, built and used privately.
- Mozilla's offline engine (bergamot-translator 4.0 WASM + Firefox's glue) in the background (Safari: Worker of the
  background page; Chromium: service worker); fastText lid.176 language detection.
- Models from Mozilla's Remote Settings on first use, SHA-256 checked, unpacked, kept in IndexedDB; pivot through
  English for pairs without a direct model.
- Page translation: visible screen first, inline markup kept, in-place updates, exact restore, MutationObserver for
  new text, attributes and the title; skip code/pre/forms/editable/translate=no.
- Popup (from/to, Translate/Show original, Always translate this site, timings), ⇧⌘Y, right-click Translate
  Selection bubble with Copy, Languages page (settings, models on disk, downloads, speed check), status note.
- Tests: acceptance checks in headless Chromium, unit checks, speed (fixture and live page), engine in WebKit.
- Mac: tools/mac-build.sh (converter + xcodebuild, Apple Development signing).
