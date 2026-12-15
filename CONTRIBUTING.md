# Contributing

Thanks for your interest in Translator for Safari. Issues and pull requests are welcome.

## Ground rules

- **Page text never leaves the Mac.** The only network use is Mozilla's model list and model files; a change that
  sends page text, selections or URLs anywhere else will not be merged.
- **The engine stays Mozilla's.** The WASM build and Firefox's glue in `extension/engine/vendor/` are pinned by
  SHA-256 in `tools/fetch-engine.mjs`; update them only as DEVELOPMENT.md describes, and record the change in
  THIRD-PARTY.md.
- **No build step, no framework.** The files in `extension/` are what Safari loads.
- **No secrets or personal details** in the tree, in commit messages or in author names. CI runs
  `scripts/scan-private.sh` on the tree and `scripts/scan-commits.sh` on the new commits (author and committer must be
  GitHub noreply addresses).

## Development

[DEVELOPMENT.md](DEVELOPMENT.md) has the layout and the tests; [BUILD.md](BUILD.md) the Mac build. Before a pull
request:

```sh
node tools/fetch-engine.mjs --check   # vendored engine files match their pinned SHA-256
cd jstest && ./setup.sh               # once: Playwright, Chromium and WebKit
./run.sh all.mjs                      # every headless check; exit 0 = all passed
cd .. && scripts/scan-private.sh && scripts/scan-commits.sh origin/main..HEAD
```

Look at `jstest/run.sh shots.mjs` after a UI change, and try the change in Safari itself when it touches something
Safari-specific (DEVELOPMENT.md, "Safari specifics").

## CI

- The private-detail scans, shellcheck and the headless tests (Chromium and WebKit) must be green.
- GitHub Actions are pinned by commit SHA (the tag in a comment). Dependabot proposes their updates once a month in
  one pull request (`.github/dependabot.yml`); check the new SHA belongs to the tag it names before merging.
- The test tools come from `jstest/package-lock.json` (`npm ci`).

## Pull requests

1. Fork, create a branch, and make your change with a minimal diff.
2. Add or update tests in `jstest/` for the behaviour you changed.
3. Open a pull request against `main` describing what changed and how you tested it (Chromium only, or Safari too).

Security issues go through private reporting, not issues or pull requests: see [SECURITY.md](SECURITY.md).

By contributing you agree that your contribution is licensed under the [Mozilla Public License 2.0](LICENSE).
