#!/usr/bin/env node
// Downloads the third-party engine files into extension/engine/vendor/ and checks each against a pinned SHA-256.
// The files are committed, so this only runs to re-create or update them (then update the pins and THIRD-PARTY.md).
// Sources: Mozilla's Remote Settings CDN (the same files Firefox downloads), the Firefox source tree, npm (fzstd),
// mozilla/translations and the submodules it pins (licence notices of the code compiled into the WASM).
// usage: node tools/fetch-engine.mjs [--check] [--only <file>]   (--check: only verify the committed files)
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "extension/engine/vendor");
const CDN = "https://firefox-settings-attachments.cdn.mozilla.net/";
// Firefox main on 2026-11-17 (bergamot-translator.js v0.6.0+eea6e5a8, the glue for translations-wasm-v2 4.0).
const FX = "https://raw.githubusercontent.com/mozilla-firefox/firefox/77bdc2893ade1d2e9029d11fc4fe261fc310fe54/";
// Last Firefox revision that still had the fastText glue (removed in bug 1861516 when Firefox moved to CLD2).
const FX_FT = "https://raw.githubusercontent.com/mozilla-firefox/firefox/b89f381c448ced3c6aec7995ecde2df5f341ec79~1/";
// mozilla/translations at the revision the WASM was built from, and the submodule commits that revision pins.
const MT_REV = "1de4a085d3a7afb625c51a60aabb5ad298e4059f";
const MT = `https://raw.githubusercontent.com/mozilla/translations/${MT_REV}/inference/`;
const MF = MT + "marian-fork/src/3rd_party/";
const SP_REV = "ae41b7740d7006596bb9257e83340b2620db9d00";
const SP = `https://raw.githubusercontent.com/browsermt/sentencepiece/${SP_REV}/`;
const lic = (name, licence, url, sha256) => ({ name, licence, url, sha256 });
// Components found in bergamot-translator.wasm (strings of their source paths), in that build's own tree.
const WASM_NOTICES = [
  lic("Marian (marian-fork)", "MIT", MT + "marian-fork/LICENSE.md", "fb3e48be2f3c9c85f3acf32d4ff115a803208e51ecab694000415c8bf1dd712b"),
  lic("yaml-cpp", "MIT", MF + "yaml-cpp/LICENSE", "aa6fcc27be034e41e21dd832f9175bfe694a48491d9e14ff0fa278e19ad14f1b"),
  lic("spdlog", "MIT", MF + "spdlog/LICENSE", "9eb46fbd9cbdb0793e496ab744aa2e290b4e39825a2da5cba3ba6fa36bb25683"),
  lic("CLI11", "BSD-3-Clause", MF + "CLI/LICENSE", "82b1de8bd2cbd894dc9ef05854e9d8c010d0ae9f6f2dc41370bac498f9bebc7d"),
  lic("cnpy", "MIT", MF + "cnpy/LICENSE", "1ff6fa94ad29d941ceb3bdd5ebfb260ddba4c3e962c50fb7a66c899e769de1ff"),
  lic("phf", "MIT", MF + "phf/LICENSE", "3f9e948dcc51aab1299dc37a53f9218bf0414c7ea24ee38e310269f74e2eef72"),
  lic("Pathie", "BSD-2-Clause", MF + "pathie-cpp/LICENSE", "8515fc938185ff3edb2c38b60b3a2f4a92b93644502de2b73fc32d54077e2a61"),
  lic("intgemm", "MIT", "https://raw.githubusercontent.com/kpu/intgemm/f7401513da71758dacce52fed1c7855549abee59/LICENSE",
    "887bd367b44f548d743864cb4322d0895a36b1794c6ad5b5e3a0fac53ccd117b"),
  lic("ONNX.js (WASM sgemm)", "MIT", "https://raw.githubusercontent.com/browsermt/onnxjs/924924b08e9596b41aeebada4a172f026be95f5a/LICENSE",
    "122382d4c97c158662034441cd2bd8ef8d0b7bd28c059bb4d716d54fcd4d7e3e"),
  lic("SentencePiece (browsermt fork)", "Apache-2.0", SP + "LICENSE", "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"),
  lic("Abseil (as bundled with SentencePiece)", "Apache-2.0", SP + "third_party/absl/LICENSE", "d3e2f59e1d71176dfdb555ece6a41f7a5aa0f52ff21211010ace314f57695f6b"),
  lic("darts-clone (as bundled with SentencePiece)", "BSD-2-Clause", SP + "third_party/darts_clone/LICENSE", "155f59997298ee336602c49f9c1110f268ac394ca2197eb02647a3555935ad52"),
  lic("protobuf-lite (as bundled with SentencePiece)", "BSD-3-Clause", SP + "third_party/protobuf-lite/LICENSE", "6e5e117324afd944dcf67f36cf329843bc1a92229a8cd9bb573d7a83130fea7d"),
  lic("ssplit-cpp", "Apache-2.0", "https://raw.githubusercontent.com/browsermt/ssplit-cpp/a311f9865ade34db1e8e080e6cc146f55dafb067/LICENSE.md",
    "4ced746a9cab1b6b6762bd6c1999c6d65e2d45de0bab19a3902514147bbff16a"),
];
const WASM_NOTICES_HEAD = `Third-party notices for bergamot-translator.wasm

bergamot-translator.wasm is Mozilla's translation engine (MPL-2.0, see LICENSE-bergamot.txt), built from
mozilla/translations inference/ at revision ${MT_REV}.
It contains code from the components below. Their licence texts follow as published (trailing blank lines
removed), each taken from that revision or from the submodule commit it pins; the source URL is given with each.
Assembled by tools/fetch-engine.mjs.
`;

export const FILES = [
  { out: "bergamot-translator.wasm", zstd: true,
    url: CDN + "main-workspace/translations-wasm-v2/a76f9efe-b185-4a7f-9c3b-5f5d216d12e6.zst",
    sha256: "327fcfc7b7e9d95f6fa0844ebf899cfc05469872ef02d3aef5783182839a6255",
    outSha256: "f38ef807636a7c994afedaab7ff8ffe0d590d21897f05139f747b80fd7bbe926" },
  { out: "bergamot-translator.js", url: FX + "toolkit/components/translations/bergamot-translator/bergamot-translator.js",
    sha256: "faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d" },
  { out: "LICENSE-bergamot.txt", url: FX + "toolkit/components/translations/bergamot-translator/LICENSE", sha256: "1f256ecad192880510e84ad60474eab7589218784b9a50bc7ceee34c2b91f1d5" },
  { out: "fasttext.wasm", url: CDN + "main-workspace/translations-wasm/5ee35b78-d0d4-43b0-8bee-e40fe57726b3.wasm",
    sha256: "ef84129d43648c3f0bded0e7cc3cb03b8855f22c7a1ab9d5515474b62ff3110e" },
  { out: "fasttext_wasm.js", url: FX_FT + "toolkit/components/translations/fasttext/fasttext_wasm.js",
    sha256: "34dd65d4ac93ec22e0b639441f9aae467fc5faf9e09d17b3e287f32b53182ead" },
  { out: "fasttext.js", url: FX_FT + "toolkit/components/translations/fasttext/fasttext.js",
    sha256: "da7bc3363fcb5fee454bf10260ba18abf90c37e71e5d75f7dd9faa7f505fdd4f" },
  { out: "LICENSE-fasttext.txt", url: FX_FT + "toolkit/components/translations/fasttext/LICENSE", sha256: "d9cfdfdf548c48712f05c67eb76c79e7c9f45cba78db50794b780e3564b85ef7" },
  { out: "lid.176.ftz",
    url: CDN + "main-workspace/translations-identification-models/fc2a4381-bc9e-47ad-8cff-a31163538e27.ftz",
    sha256: "8f3472cfe8738a7b6099e8e999c3cbfae0dcd15696aac7d7738a8039db603e83" },
  { out: "LICENSE-bergamot-third-party.txt", parts: WASM_NOTICES, head: WASM_NOTICES_HEAD,
    sha256: "d83af1481564479830a49462623480ef52d7e9ee0f8833b74b03e020d6edd0ea" },
  // Written in this repository (attribution for lid.176.ftz, CC BY-SA 3.0): only checked, never downloaded.
  { out: "LICENSE-lid176.txt", local: true, sha256: "9bf329ed99f4154593117d47198a71213d0376d14a8aa2feb7704e2ada49c25b" },
  { out: "fzstd.js", url: "https://unpkg.com/fzstd@0.1.1/umd/index.js",
    sha256: "fbea1c25c4413b620ca3f59e6037d9f6c675c5c7f690e4d660143188f686461d" },
  { out: "LICENSE-fzstd.txt", url: "https://unpkg.com/fzstd@0.1.1/LICENSE", sha256: "62249119bb7df6e54300f37a37145c26a6d4420410aac8881a119c5b427cf751" },
];

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  const checkOnly = process.argv.includes("--check");
  mkdirSync(OUT, { recursive: true });
  let bad = 0;
  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
  for (const f of FILES.filter((x) => !only || x.out === only)) {
    const path = join(OUT, f.out);
    const want = f.zstd ? f.outSha256 : f.sha256;
    if (checkOnly) {
      if (!existsSync(path)) { console.log(`MISSING ${f.out}`); bad++; continue; }
      const got = sha(readFileSync(path));
      if (want && got !== want) { console.log(`BAD     ${f.out} ${got}`); bad++; } else console.log(`ok      ${f.out}`);
      continue;
    }
    if (f.local) { console.log(`${f.out}  (written here; ${sha(readFileSync(path)) === f.sha256 ? "matches its pin" : "DOES NOT match its pin"})`); continue; }
    let buf;
    if (f.parts) {
      // A notices file: a header, then each licence text (each pinned) under a heading naming its source.
      const texts = [f.head];
      for (const p of f.parts) {
        const t = await get(p.url);
        if (sha(t) !== p.sha256) throw new Error(`${p.name} licence: sha256 ${sha(t)}, expected ${p.sha256}`);
        texts.push(`${"=".repeat(100)}\n${p.name} (${p.licence})\n${p.url}\n${"=".repeat(100)}\n\n${t.toString("utf8").replace(/\s+$/, "")}\n`);
      }
      buf = Buffer.from(texts.join("\n"));
    } else buf = await get(f.url);
    const got = sha(buf);
    if (f.sha256 && got !== f.sha256) throw new Error(`${f.out}: sha256 ${got}, expected ${f.sha256}`);
    if (f.zstd) {
      const fzstd = createRequire(import.meta.url)(join(OUT, "fzstd.js"));
      buf = Buffer.from(fzstd.decompress(new Uint8Array(buf)));
      const out = sha(buf);
      if (out !== f.outSha256) throw new Error(`${f.out}: decompressed sha256 ${out}, expected ${f.outSha256}`);
    }
    writeFileSync(path, buf);
    console.log(`${f.out}  ${buf.length} bytes  sha256 ${sha(buf)}${f.sha256 ? "" : "  (not pinned)"}`);
  }
  if (bad) process.exit(1);
}

// fzstd is needed to unpack the engine, so fetch it first.
FILES.sort((a, b) => (a.out === "fzstd.js" ? -1 : b.out === "fzstd.js" ? 1 : 0));
main().catch((e) => { console.error(e.message); process.exit(1); });
