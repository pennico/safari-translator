# Security policy

## Reporting a vulnerability

Please report security issues **privately** through GitHub's private
vulnerability reporting:
[Security tab → "Report a vulnerability"](https://github.com/pennico/safari-translator/security/advisories/new).
Only the maintainer can see the report.

Please don't open a public issue with security details. If the form is
unavailable, open an issue that only asks for a private channel. You can
expect an acknowledgement within a week. Fixes go to `main` and into a new
tagged release; there are no maintained release branches, so only the latest
release is supported.

## Security model

The extension runs on every website (so that "Always translate" and
right-click work everywhere) and reads page text, so it is built to keep that
text on the Mac and to give pages nothing they could use against it.

**Page text stays on the Mac.** Only the content script and the engine (in the
extension's background) see it. The only network use is Mozilla's model list
(`firefox.settings.services.mozilla.com`) and model files
(`firefox-settings-attachments.cdn.mozilla.net`); neither request contains page
content. There are no accounts, analytics or settings sync.

**What a page can reach.** Web pages cannot message the extension: there is no
`externally_connectable`, and its UI on the page (the selection bubble, the
note) sits in a closed shadow root. A selection made inside the bubble is
still visible to the page's scripts, as any selection is; the bubble copies
only through the clipboard API. The engine's output is treated as text: a
small parser reads it, and it is never inserted as HTML, so a crafted
translation can change words but cannot run script in the page.

**Messages are checked by sender.** The background tells its own pages (popup,
Languages page) from content scripts by the sender's URL. A content script
acts only on its own tab (a tab id it sends is ignored), only the top frame
can start or report a translation, and reading a tab's status or downloading
and deleting models are allowed from the extension's pages only. This is
defence in depth: web pages cannot send messages at all.

**Models.** Models are downloaded on first use and checked against the SHA-256
in Mozilla's model list, packed and unpacked; corrupt or truncated files are
refused. The list itself is used only after its content signature verifies,
the check Firefox makes on Remote Settings collections
(`extension/engine/signature.js`): the canonical JSON of the whole list and
its timestamp, ECDSA P-384 with SHA-384, and the signature's certificate chain
walked to Mozilla's content-signing root, pinned by the SHA-256 of its DER
(validity dates, issuer names and signatures, CA and key-usage limits, the
end-entity name `remote-settings.content-signature.mozilla.org`; unknown
critical extensions are refused). The signature response's own `public_key`
is never used. A list is saved only after it verifies, a verified list older
than the saved one is refused, and lists saved by versions before this check
are not used. So someone who can rewrite Mozilla's responses cannot make the
extension install a different model; at worst they can stop list updates
(the saved list and installed models keep working). The engine's output
still stays text.

**Downloads a page can cause.** A page cannot make the extension download by
itself, except on a site you set to "Always translate": there only the
language pair shown when you ticked the box downloads automatically. A page in
another language gets a note asking first, so a page's `lang` cannot pull in
other models.

**Bundled code.** The engine is Mozilla's `bergamot-translator` WebAssembly
build with Firefox's glue, pinned by hash in `tools/fetch-engine.mjs`; the
extension loads no code from the network.

**No secrets** are in this repository; CI scans the tree for private patterns.

## In scope

- page text, or anything that identifies the pages you visit, leaving the Mac;
- a web page running script in the extension, reaching its background, or
  making it act on another tab;
- script injection through translated text, page attributes or the page's
  title;
- a page reading or changing the extension's UI, settings or stored models;
- a model file that passes the checks but is not the one the list names, or
  a crafted model that does more than change the translated text.

Weaknesses that depend only on a compromised Safari renderer, or on a page
changing its own text, are welcome but rated lower.
