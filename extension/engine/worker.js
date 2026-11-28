/* Dedicated worker that hosts the engine (used where the background is a page: Safari, Firefox).
 * Protocol: in { id, method, args, meta } → out { id, result } | { id, error } and, while it runs, { id, progress }.
 * meta = { tab, priority } for the engine's scheduler (engine.js runs Bergamot jobs one at a time, by priority and
 * round-robin per tab; downloads and IndexedDB reads overlap). */
"use strict";
importScripts("../shared/common.js");
importScripts(...ENGINE_SCRIPTS.map((s) => "../" + s));

const engine = new TranslatorEngine({
  vendorUrl: new URL("vendor/", self.location.href).href,
  log: (...a) => postMessage({ log: a.map(String).join(" ") }),
});
const METHODS = new Set(ENGINE_METHODS);

self.onmessage = async ({ data }) => {
  const { id, method, args, meta } = data;
  try {
    if (!METHODS.has(method)) throw new Error(`unknown method ${method}`);
    const result = await engine[method](args || {}, (progress) => postMessage({ id, progress }), meta || {});
    postMessage({ id, result });
  } catch (e) {
    postMessage({ id, error: String(e && e.message || e) });
  }
};

postMessage({ ready: true });
