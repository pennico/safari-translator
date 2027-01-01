/* Shared by the content script, popup, Languages page and background. Classic script: defines globals. */
"use strict";

// Safari and Firefox have `browser` (promises); Chromium has `chrome` (promises in MV3 for the calls used here).
var api = (globalThis.browser && globalThis.browser.runtime) ? globalThis.browser : globalThis.chrome;

// The engine's message methods and the scripts that make up the engine, in load order (paths from the extension
// root). Used by the background (both hosts) and engine/worker.js.
var ENGINE_METHODS = ["languages", "route", "detect", "prepare", "translate", "remove", "download"];
var ENGINE_SCRIPTS = ["engine/vendor/fzstd.js", "engine/vendor/bergamot-translator.js", "engine/vendor/fasttext_wasm.js",
  "engine/vendor/fasttext.js", "engine/signature.js", "engine/engine.js"];

var DEFAULT_SETTINGS = {
  target: "en", // translate into
  always: {}, // hostname -> { from: "da" | "auto", pair: { from, to } }: translate automatically on that site;
  //            pair = what was shown when the box was ticked, the only pair an automatic run may download
  chip: true, // show the small "Translated from …" note after translating a page
};

async function getSettings() {
  const s = await api.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return Object.assign({}, DEFAULT_SETTINGS, s);
}

async function setSettings(patch) {
  await api.storage.local.set(patch);
}

var langNames = (() => {
  let dn = null;
  try { dn = new Intl.DisplayNames(["en"], { type: "language" }); } catch { /* old engines */ }
  const extra = { "zh-Hans": "Chinese (Simplified)", "zh-Hant": "Chinese (Traditional)", nb: "Norwegian Bokmål", nn: "Norwegian Nynorsk" };
  // Total: any input (a page's lang attribute, "constructor", a number) gives a string and never throws.
  return (code) => {
    const c = code == null ? "" : String(code);
    if (Object.hasOwn(extra, c)) return extra[c];
    let name = null;
    try { if (dn && c) name = dn.of(c); } catch { /* not a well-formed tag */ }
    return typeof name === "string" && name ? name : c;
  };
})();

/** "da-DK" -> "da", "no"/"nb-NO" -> "nb", "zh-TW" -> "zh-Hant", "zh-CN" -> "zh-Hans"; "", "{{ lang }}", "1" -> null */
function normLang(tag) {
  if (tag == null) return null;
  let t = String(tag).trim().replace(/_/g, "-");
  if (!t || t.length > 64) return null;
  try { t = Intl.getCanonicalLocales(t)[0]; } catch { return null; } // not a well-formed BCP 47 tag
  if (!t) return null;
  t = t.toLowerCase();
  const base = t.split("-")[0];
  if (!/^[a-z]{2,3}$/.test(base)) return null;
  if (base === "zh") return /-(hant|tw|hk|mo)\b/.test(t) ? "zh-Hant" : "zh-Hans";
  if (base === "no") return "nb";
  if (base === "iw") return "he";
  if (base === "in") return "id";
  return base;
}

function fmtMB(bytes) {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(bytes >= 1e8 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`;
}

/** runtime.sendMessage with an error when the background answers { error }. */
async function bg(msg) {
  const res = await api.runtime.sendMessage(msg);
  if (res && res.error) throw new Error(res.error);
  return res;
}

function engineCall(method, args) {
  return bg({ type: "engine", method, args });
}

/**
 * Engine calls that may take long (prepare = download + load, download) go through a port: Safari keeps the
 * background alive while it posts on an open port (progress, heartbeat), but not while a sendMessage reply is
 * pending (WebKit unloads an idle background after 30 s).
 */
function engineLong(method, args, onProgress) {
  return new Promise((resolve, reject) => {
    const port = api.runtime.connect({ name: "engine" });
    let settled = false;
    port.onMessage.addListener((m) => {
      if (m.progress) { if (onProgress) onProgress(m.progress); return; }
      if (m.heartbeat) return;
      settled = true;
      port.disconnect();
      if (m.error) reject(new Error(m.error)); else resolve(m.result);
    });
    port.onDisconnect.addListener(() => {
      if (!settled) { settled = true; reject(new Error("The translator's background stopped. Try again.")); }
    });
    port.postMessage({ method, args });
  });
}
