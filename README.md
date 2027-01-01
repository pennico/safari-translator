# Translator for Safari

Full-page translation in Safari, including languages Apple's translation doesn't support. Offline, on-device, using
Mozilla's translation engine.

It is a Safari Web Extension for macOS that runs the engine Firefox uses for its built-in translations
(Bergamot/Marian models in WebAssembly) inside Safari. Danish was the first reason for it. It is free, has no
limits, works offline once a language is downloaded, and page text never leaves the Mac.

![A Danish test page translated to English; the note at the bottom right offers Show original](docs/screenshots/page-translated.png)

| Popup | Translate a selection | Languages page |
|---|---|---|
| ![Popup with From Danish, To English, Translate and Show original](docs/screenshots/popup.png) | ![Bubble with the translation of a selected sentence](docs/screenshots/bubble.png) | ![Languages page with the models on this Mac and the ones available](docs/screenshots/languages.png) |

## What it does

- **Toolbar button**: a popup with From (detected, changeable) → To (English by default, remembered), Translate
  (Stop while it runs, Show original after), "Always translate <site>" and Languages…. **⇧⌘Y** (or the key Safari
  assigned, which the popup shows) does the same as the button: translate with the detected language, press again for
  the original.
- **Page translation**: the visible part first, then the rest. Links, bold and other inline markup stay where they
  are, and the page's own elements are kept, so its buttons and links still work. Text added or changed later
  (infinite scroll, single-page apps, live counters) is translated as it appears; so are `title`, `alt`,
  `placeholder` and `aria-label`, also when the page changes them. Code, `<pre>`, form fields, editable areas,
  `translate="no"` and `.notranslate` are left alone. The page's `lang` becomes the target language while it is
  translated, so VoiceOver reads it in the right voice.
- **Show original** puts back exactly what was there: the same text nodes, attributes, title and `lang`.
- **Right-click › Translate Selection**: a bubble next to the selection with the translation, changeable
  languages and Copy.
- **Languages page**: target language, sites set to "always", the models on this Mac (size, delete), all
  available models (download ahead for offline use) and a speed check.
- A page already in the target language is left alone: the shortcut says so, and the popup's button reads
  "Already in English".

## Languages

Mozilla's model list (Firefox's Remote Settings collection `translations-models-v2`) had, in November 2026:

- 59 languages → English and 57 English → languages, Danish both ways among them.
- Every model goes to or from English. Any other pair goes **through English**: Danish → Italian is
  Danish → English → Italian, with both models downloaded on first use.
- Chinese, Japanese and Korean into English (Mozilla's "base" models, about 45 MB each) and Arabic and Hebrew into
  English are tested with whole pages. Chinese and Japanese text has no spaces, so words are counted with the
  browser's word segmenter (batch sizes, the stats in the popup); pages in Arabic or Hebrew keep their layout and
  the translated blocks get `dir="auto"`, so English in them reads left to right.
- Some languages have Mozilla's smallest ("tiny") models, Danish among them: fast and understandable, but rougher
  than a big cloud service. When Mozilla ships a newer model, the Languages page offers it as an Update; until you
  take it, the model on the Mac keeps being used, also offline.

Models are downloaded from Mozilla the first time a language is used, checked against Mozilla's SHA-256 (packed and
unpacked), unpacked (zstd) and kept in the extension's storage. A language pair takes 14–45 MB per direction.
The SHA-256 values and file addresses come from Mozilla's model list, and the extension uses that list only after
checking Mozilla's content signature on it, as Firefox does: ECDSA P-384 over the whole list, with a certificate
chain that must end in Mozilla's root (pinned by its SHA-256, the value in Firefox's source). A list that does not
verify is never saved; the Languages page says "Mozilla's model list could not be verified; using the saved list",
and installed languages keep working. So a rewritten list (on the network or at a CDN) cannot swap in other models.

## Install

There is no App Store or notarised download: you build the app yourself on your Mac, which takes a few minutes.
You need **macOS with Safari 26 or newer** and **Xcode** (free, from the App Store).

```sh
git clone https://github.com/pennico/safari-translator.git
cd safari-translator
tools/mac-build.sh            # signs with your Apple Development certificate (a free Apple ID is enough)
tools/mac-build.sh --unsigned # or: no certificate; Safari then needs "Allow unsigned extensions"
```

Then in Safari › Settings › Extensions, tick **Translator for Safari** and allow it on websites.
[BUILD.md](BUILD.md) has the details: signing with a free Apple ID, unsigned builds, trying it without building,
updating and uninstalling.

## Privacy

- Page text is read only by the extension's content script and the engine, both inside Safari on your Mac. Nothing
  is sent anywhere.
- The only network use is Mozilla's: the model list and its signature (`firefox.settings.services.mozilla.com`),
  the certificate chain for that signature (`content-signature-2.cdn.mozilla.net`, a public file) and the model files
  (`firefox-settings-attachments.cdn.mozilla.net`). None of these requests contains page content.
- The chain's host sends no CORS header, so the extension asks for website access to that one host
  (`host_permissions`); it reads nothing there but the chain file. Safari grants it with "Always Allow on Every
  Website". If you allow the extension only on some sites, Safari may not let it read the chain, and the model list
  cannot be verified: the Languages page names the host to allow, installed languages keep working, and new ones
  can't be downloaded until you allow it.
- What Mozilla does learn from those requests: your IP address, which language pairs you download (each model file
  has its own address, so the pair is visible), and when the extension fetches the model list (at most once a day,
  and only when the extension is used). Download the languages you need on the Languages page ahead of time if you
  want no requests while you translate.
- No accounts, analytics or settings sync. Settings stay in Safari's extension storage.
- The extension runs on all websites so that "Always translate" and right-click work everywhere, but it does nothing
  on a page until you ask it to (or the site is set to "always"). On an "always" site it downloads by itself only the
  language pair shown when you ticked the box; a page in another language asks first ("Translate from Swedish?
  Downloads 14.6 MB from Mozilla.").

## How it works

```
page (content/content.js)  ── messages / port ──>  background (background/background.js)
  collect text units, visible first                   Safari: background page → Worker (engine/worker.js)
  apply in place, record for Show original            Chromium (tests): inside the service worker
  MutationObserver for new text                                │
                                                      engine/engine.js: Bergamot WASM (translate),
                                                      fastText lid.176 (detect), models in IndexedDB
```

- **Engine**: Mozilla's `bergamot-translator` 4.0 WebAssembly (v0.6.0, from Remote Settings `translations-wasm-v2`)
  with Firefox's matching JavaScript glue, configured as Firefox does. Outside Firefox it uses the WASM's built-in
  int8 matrix multiply. It needs plain WebAssembly SIMD only, not relaxed SIMD.
- **Language detection**: fastText `lid.176`, plus the page's `lang` attribute when the text sample is short or
  unclear. (Firefox's current detector, CLD2, needs `eval`, which extension pages may not use, and Safari has no
  `i18n.detectLanguage`.)
- **Text units**: a run of text and inline elements inside a block. Units with markup go to the engine in its HTML
  mode, with each inline element as a placeholder tag; the answer is read by a small parser, never inserted as HTML.
  If the elements come back in the same order only the text nodes change; in another order the same nodes are moved
  (never iframes, media, form fields or custom elements), and Show original moves them back only while the page
  hasn't rearranged them itself. If the engine empties a bold, italic or similar element, the words next to it are
  moved back in (in Chinese or Japanese text, by word segments); when that isn't possible the formatting stays empty and the word stands just outside it, so the
  sentence stays whole. Only an emptied link, button or label makes that unit go text node by text node.
- **Background lifetime**: Safari unloads an idle extension background after 30 seconds even while a reply is
  pending, so long calls (downloading and loading a model) use a port with progress messages.
- **Bundled vs downloaded**: the engine (5 MB), fastText (1 MB) and its language model (0.9 MB) are bundled, because
  they must match the bundled glue and detection has to work before any download. The translation models are not.

## Speed

From "Translate" to the visible screen and to the whole page, measured in headless Chromium on a 2018 Intel desktop
CPU (`jstest/speed.mjs`, medians):

| Page | Engine | Visible screen | Whole page |
|---|---|---|---|
| Test article, 1,265 words | already loaded | 0.6 s | 3.2 s |
| | loaded from disk | 1.2 s | 3.8 s |
| | first use (no network time) | 2.4 s | 5.1 s |
| Live Danish news article, 1,483 words | already loaded | 1.0 s | 4.6 s |
| | loaded from disk | 1.7 s | 5.2 s |

The engine is single-threaded, so one core's speed is what counts; Apple silicon cores are faster than that CPU. The
page itself is busy for only a few milliseconds. The popup shows the real numbers after each translation, and the
Languages page has a speed check.

## Limits

- Quality depends on Mozilla's model for the language; the small ones are understandable, not polished. Names and
  link boundaries sometimes shift.
- Text inside shadow DOM (web components), canvas and images is not translated, nor are `<select>` options.
- Each frame translates itself (`about:blank` and `srcdoc` frames too); frames from other sites follow the tab.
- A page that keeps putting its own text back over the translation is left alone after 5 rounds for the same block;
  new text the page writes is always translated.
- The engine holds at most one language pair plus the English pivot: about 150 MB for a direct pair, up to about
  300 MB through English. Switching to another pair restarts it (0.2–0.5 s), and it is freed after 5 minutes idle.
- A selection made inside the translation bubble can be seen by the page's own scripts (as any selection can);
  the page cannot read the bubble otherwise.
- macOS only for now (Apple's converter can add an iOS/iPadOS target later).

## Development

[DEVELOPMENT.md](DEVELOPMENT.md): the layout, the headless tests (Chromium, and the engine in WebKit), updating the
bundled engine files, and where to look when something fails in Safari.
Contributions: [CONTRIBUTING.md](CONTRIBUTING.md); security reports: [SECURITY.md](SECURITY.md).

## Licence

[Mozilla Public License 2.0](LICENSE), the licence of the engine and models it builds on. Bundled third-party files
and their licences: [THIRD-PARTY.md](THIRD-PARTY.md). Not affiliated with Mozilla or Apple; Safari is a trademark of
Apple Inc., Firefox of the Mozilla Foundation.
