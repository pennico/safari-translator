# Third-party files

Bundled in `extension/engine/vendor/` (pinned by SHA-256 in `tools/fetch-engine.mjs`):

| File | What | Source | Licence |
|---|---|---|---|
| `bergamot-translator.wasm` | Mozilla's translation engine (Bergamot/Marian), v0.6.0, record 4.0 | Mozilla Remote Settings `translations-wasm-v2` (zstd, unpacked here), built from mozilla/translations `inference/` rev 1de4a085 | MPL-2.0 (`LICENSE-bergamot.txt`); contains the components listed below (`LICENSE-bergamot-third-party.txt`) |
| `bergamot-translator.js` | its Emscripten glue, v0.6.0+eea6e5a8 | Firefox tree `toolkit/components/translations/bergamot-translator/` at 77bdc289 (2026-11-17) | MPL-2.0 |
| `fasttext.wasm` | fastText v0.9.2 compiled to WASM | Mozilla Remote Settings `translations-wasm` (record 1.0) | MIT (`LICENSE-fasttext.txt`) |
| `fasttext_wasm.js`, `fasttext.js` | its glue and wrapper | Firefox tree `toolkit/components/translations/fasttext/` before its removal (rev b89f381c~1) | MIT |
| `lid.176.ftz` | fastText language identification model (176 languages) | Mozilla Remote Settings `translations-identification-models`, byte-identical to fastText's own file | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (Facebook, now Meta; [fasttext.cc](https://fasttext.cc/docs/en/language-identification.html)), unchanged (`LICENSE-lid176.txt`) |
| `fzstd.js` | zstd decompression in JavaScript, v0.1.1 | npm `fzstd` (umd build) | MIT (`LICENSE-fzstd.txt`) |

Compiled into `bergamot-translator.wasm` (found by the source paths left in the binary; licence texts in
`LICENSE-bergamot-third-party.txt`, taken from mozilla/translations rev 1de4a085 and the submodule commits it pins):

| Component | Licence |
|---|---|
| Marian (marian-fork) | MIT |
| yaml-cpp, spdlog, cnpy, phf | MIT |
| intgemm | MIT |
| ONNX.js WASM sgemm (browsermt/onnxjs) | MIT |
| CLI11 | BSD-3-Clause |
| Pathie | BSD-2-Clause |
| SentencePiece (browsermt fork) with its bundled Abseil (Apache-2.0), darts-clone (BSD-2-Clause) and protobuf-lite (BSD-3-Clause) | Apache-2.0 |
| ssplit-cpp | Apache-2.0 (its LGPL-2.1 prefix files are read at run time, not compiled in, and are not bundled) |

Downloaded at runtime, not bundled: Mozilla's translation models (Remote Settings `translations-models-v2`),
MPL-2.0 ("The model files are distributed under the MPL 2.0 license", mozilla/translations README).

This project's own code is MPL-2.0 too (`LICENSE`).
