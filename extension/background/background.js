/* Background: hosts the engine, routes messages from pages/popup, the right-click menu, the keyboard shortcut and
 * the toolbar badge.
 *
 * Two hosts, one engine (engine/engine.js):
 *  - Safari (and Firefox) run this as a background *page* (manifest background.scripts + preferred_environment
 *    "document"); the engine then runs in a dedicated Worker (engine/worker.js) so translating never blocks this page.
 *  - Chromium (used for the headless tests) only has a service worker, which can't start Workers; the engine runs
 *    inside the service worker itself (it is already off the page's main thread).
 */
"use strict";

const IS_SW = typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope;
if (IS_SW) {
  importScripts("../shared/common.js");
  importScripts(...ENGINE_SCRIPTS.map((s) => "../" + s));
}

/* ---------- engine host ---------- */
// The engine runs on this device only: page text never leaves it (no cloud engine, by design).
// call(method, args, onProgress, meta): meta = { tab, priority } for the engine's scheduler (engine.js).

const engineHost = (() => {
  let inline = null;
  const makeInline = () => (inline ||= new TranslatorEngine({
    vendorUrl: api.runtime.getURL("engine/vendor/"),
    log: (...a) => console.log("[engine]", ...a),
  }));
  if (IS_SW || typeof Worker === "undefined") {
    return {
      call: (method, args, onProgress, meta) => makeInline()[method](args || {}, onProgress, meta || {}),
      reset() { inline = null; }, // drop the engine and its memory (as when the background is unloaded)
    };
  }
  // Background page: a Worker, or — if Safari won't start one here — the same engine in this page.
  let worker = null, ready = false, broken = false, seq = 0, loaded = null;
  const pending = new Map();
  const loadScripts = () => (loaded ||= ENGINE_SCRIPTS.reduce((prev, src) => prev.then(() => new Promise((res, rej) => {
    const el = document.createElement("script");
    el.src = api.runtime.getURL(src);
    el.onload = res;
    el.onerror = () => rej(new Error(`can't load ${src}`));
    document.head.append(el);
  })), Promise.resolve()));
  const callInline = async (method, args, onProgress, meta) => { await loadScripts(); return makeInline()[method](args || {}, onProgress, meta || {}); };
  const giveUp = (why) => {
    console.warn(`[engine] worker failed (${why}); running the engine in the background page`);
    broken = true;
    const list = [...pending.values()];
    pending.clear();
    if (worker) worker.terminate();
    worker = null;
    for (const p of list) callInline(p.method, p.args, p.onProgress, p.meta).then(p.resolve, p.reject);
  };
  const start = () => {
    ready = false;
    worker = new Worker(api.runtime.getURL("engine/worker.js"));
    const w = worker;
    setTimeout(() => { if (w === worker && !ready) giveUp("no answer in 8 s"); }, 8000);
    worker.onmessage = ({ data }) => {
      if (data.ready) { ready = true; return; }
      if (data.log) { console.log("[engine]", data.log); return; }
      const p = pending.get(data.id);
      if (!p) return;
      if (data.progress) { if (p.onProgress) p.onProgress(data.progress); return; }
      pending.delete(data.id);
      if (data.error) p.reject(new Error(data.error)); else p.resolve(data.result);
    };
    worker.onerror = (e) => {
      if (!ready) { giveUp(e.message || "error"); return; }
      console.error("[engine] worker error", e.message);
      for (const p of pending.values()) p.reject(new Error(`The translation engine stopped (${e.message || "error"}).`));
      pending.clear();
      worker.terminate();
      worker = null;
    };
  };
  try { navigator.storage.persist().catch(() => {}); } catch { /* not offered */ }
  return {
    reset() {
      if (worker) worker.terminate();
      worker = null;
      inline = null;
      for (const p of pending.values()) p.reject(new Error("The translation engine was restarted."));
      pending.clear();
    },
    call(method, args, onProgress, meta) {
      if (broken) return callInline(method, args, onProgress, meta);
      if (!worker) start();
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, onProgress, method, args, meta });
        worker.postMessage({ id, method, args, meta });
      });
    },
  };
})();

const METHODS = new Set(ENGINE_METHODS);
const PAGE_METHODS = new Set(["languages", "route", "detect", "prepare", "translate"]); // content scripts may call these

/** Who sent a message: an extension page (popup, Languages page; also when opened in a tab) or a content script. */
function fromExtensionPage(sender) {
  return !!sender && typeof sender.url === "string" && sender.url.startsWith(api.runtime.getURL(""));
}

/** Engine call on behalf of a sender, with its scheduler tag (round-robin per tab) and the checks per sender. */
function engineFor(sender, method, args, onProgress) {
  if (!METHODS.has(method)) throw new Error(`unknown engine method ${method}`);
  const page = fromExtensionPage(sender);
  if (!page && !PAGE_METHODS.has(method)) throw new Error(`engine method ${method} is for extension pages only`);
  const meta = { tab: page ? "ext" : sender.tab ? sender.tab.id : "", priority: args && args.priority === "high" ? "high" : "normal" };
  return engineHost.call(method, args, onProgress, meta);
}

/* ---------- tab state (badge, frames that load later) ---------- */
const tabState = new Map(); // tabId -> { state, from, to }
const session = api.storage && api.storage.session;

async function getTabState(tabId) {
  if (tabState.has(tabId)) return tabState.get(tabId);
  if (session) {
    const k = `tab:${tabId}`;
    const v = (await session.get(k))[k];
    if (v) { tabState.set(tabId, v); return v; }
  }
  return { state: "idle" };
}

async function setTabState(tabId, st) {
  tabState.set(tabId, st);
  if (session) session.set({ [`tab:${tabId}`]: st }).catch(() => {});
  const text = st.state === "translated" ? (st.to || "").slice(0, 2).toUpperCase()
    : st.state === "translating" ? "…" : st.state === "error" ? "!" : "";
  try {
    await api.action.setBadgeText({ tabId, text });
    if (text) await api.action.setBadgeBackgroundColor({ tabId, color: st.state === "error" ? "#c2412d" : "#2f6f5b" });
  } catch { /* tab gone */ }
}

api.tabs.onRemoved.addListener((tabId) => {
  tabState.delete(tabId);
  if (session) session.remove(`tab:${tabId}`).catch(() => {});
});

/* ---------- talking to tabs ---------- */
async function sendToTab(tabId, msg, frameId) {
  const opts = frameId == null ? undefined : { frameId };
  try {
    return await api.tabs.sendMessage(tabId, msg, opts);
  } catch (e) {
    // No content script there yet (page opened before install, or the site isn't allowed yet but the user just
    // clicked our button: activeTab). Inject and try once more. scripting.executeScript with allFrames also reaches
    // about:blank and srcdoc frames (it matches them by their parent's origin, like match_origin_as_fallback).
    const target = frameId == null ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
    await api.scripting.executeScript({ target, files: ["shared/common.js", "content/content.js"] });
    return await api.tabs.sendMessage(tabId, msg, opts);
  }
}

async function translateTab(tabId, from, to, manual = true) {
  await setTabState(tabId, { state: "translating", from, to });
  return sendToTab(tabId, { type: "translate", from, to, manual });
}

async function restoreTab(tabId) {
  await setTabState(tabId, { state: "idle" });
  return sendToTab(tabId, { type: "restore" });
}

/** Keyboard shortcut: translate with the detected language, or show the original. */
async function toggleTab(tabId) {
  const st = await sendToTab(tabId, { type: "status" }, 0);
  if (st && (st.state === "translated" || st.state === "translating")) return restoreTab(tabId);
  const { target } = await getSettings();
  const from = st && (st.from || (st.detected && st.detected.lang));
  if (!from) return sendToTab(tabId, { type: "notice", text: "Couldn't tell the page's language. Use the toolbar button." }, 0);
  if (from === target) return sendToTab(tabId, { type: "notice", text: `This page is already in ${langNames(target)}.` }, 0);
  return translateTab(tabId, from, target);
}

/* ---------- automatic runs (sec-7) ---------- */
/**
 * An automatic run ("Always translate" site) may download only the pair stored with the site when the box was ticked
 * (or, for an entry with a fixed language, that language into the current target). Anything else that still needs a
 * download is answered with { needsDownload } and the content script offers a Download button.
 */
async function autoCheck(host, from, to) {
  const settings = await getSettings();
  const site = host && Object.hasOwn(settings.always, host) ? settings.always[host] : null;
  let r;
  try { r = await engineHost.call("route", { from, to }, null, { tab: "", priority: "high" }); } catch { return null; }
  if (!r || !r.route || !r.need) return null; // nothing to download (or no model: the run reports it as before)
  const allowed = site && site.pair && typeof site.pair === "object" ? `${site.pair.from}-${site.pair.to}`
    : site && site.from && site.from !== "auto" ? `${site.from}-${settings.target}` : null;
  if (allowed === `${from}-${to}`) return null;
  return { needsDownload: { from, to, size: r.need, pairs: r.route.filter((p) => !p.installed).map((p) => [p.from, p.to]) } };
}

/* ---------- messages ---------- */
async function handle(msg, sender) {
  const page = fromExtensionPage(sender);
  // A content script acts only on its own tab; extension pages (popup) name the tab.
  const tabId = page ? (msg.tabId != null ? msg.tabId : sender.tab ? sender.tab.id : null) : sender.tab ? sender.tab.id : null;
  const top = !page && sender.frameId === 0;
  switch (msg.type) {
    case "engine": {
      const onProgress = (p) => {
        const m = { type: "progress", ...p };
        if (sender.tab) api.tabs.sendMessage(sender.tab.id, m, { frameId: 0 }).catch(() => {});
        Promise.resolve(api.runtime.sendMessage(m)).catch(() => {}); // popup / Languages page, if open
      };
      return engineFor(sender, msg.method, msg.args, onProgress);
    }
    case "hello": { // a content script started: should it translate right away?
      if (page || tabId == null) return { auto: null };
      const settings = await getSettings();
      let host = "";
      try { host = new URL(sender.url).hostname; } catch { /* no url */ } // sender.url: the frame's own URL (tab.url needs "tabs")
      const st = await getTabState(tabId);
      if (sender.frameId === 0) {
        if (st.state !== "idle") await setTabState(tabId, { state: "idle" }); // a new page in this tab
        const site = host && Object.hasOwn(settings.always, host) ? settings.always[host] : null;
        return { auto: site ? { from: site.from, to: settings.target } : null, chip: settings.chip };
      }
      // A sub-frame: follow the tab.
      return { auto: st.state === "translated" || st.state === "translating" ? { from: st.from, to: st.to } : null };
    }
    case "state": // from the top frame
      if (top && tabId != null) await setTabState(tabId, { state: msg.state, from: msg.from, to: msg.to });
      return {};
    case "translateTab": { // from the popup, or from the top frame (automatic run, or the chip's Download button)
      if (tabId == null || (!page && !top)) throw new Error("not allowed from this frame");
      const { from, to } = msg;
      const manual = msg.manual !== false;
      if (!page && !manual) {
        let host = "";
        try { host = new URL(sender.url).hostname; } catch { /* no url */ }
        const blocked = await autoCheck(host, from, to);
        if (blocked) return blocked;
      }
      return translateTab(tabId, from, to, manual);
    }
    case "restoreTab":
      if (tabId == null) throw new Error("no tab");
      return restoreTab(tabId);
    case "tabStatus": // popup
      if (!page) throw new Error("tabStatus is for extension pages only");
      return sendToTab(msg.tabId, { type: "status" }, 0);
    default:
      throw new Error(`unknown message ${msg.type}`);
  }
}

api.runtime.onConnect.addListener((port) => {
  if (port.name !== "engine") return;
  port.onMessage.addListener(async ({ method, args }) => {
    let alive = true;
    port.onDisconnect.addListener(() => { alive = false; });
    const post = (m) => { if (alive) try { port.postMessage(m); } catch { alive = false; } };
    const beat = setInterval(() => post({ heartbeat: true }), 10_000);
    try {
      let last = 0;
      const result = await engineFor(port.sender, method, args, (p) => {
        const now = Date.now();
        if (now - last > 150 || p.loaded === p.total) {
          last = now;
          post({ progress: p });
          Promise.resolve(api.runtime.sendMessage({ type: "progress", ...p })).catch(() => {}); // popup, Languages page
        }
      });
      post({ result });
    } catch (e) {
      post({ error: String(e && e.message || e) });
    } finally {
      clearInterval(beat);
    }
  });
});

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || msg.type === "progress") return false;
  handle(msg, sender).then((r) => sendResponse(r === undefined ? {} : r), (e) => sendResponse({ error: String(e && e.message || e) }));
  return true;
});

/* ---------- right-click menu, shortcut ---------- */
const menus = api.contextMenus || api.menus;
async function setupMenus() {
  try { await menus.removeAll(); } catch { /* none */ }
  menus.create({ id: "translate-selection", title: "Translate Selection", contexts: ["selection"] });
}
setupMenus(); // every start: Safari keeps menu items only in memory

menus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "translate-selection" || !tab) return;
  sendToTab(tab.id, { type: "translateSelection", text: info.selectionText || "" }, info.frameId || 0)
    .catch((e) => console.warn("translate selection:", e.message));
});

api.commands.onCommand.addListener(async (name, tab) => {
  if (name !== "translate-page") return;
  if (!tab) [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) toggleTab(tab.id).catch((e) => console.warn("toggle:", e.message));
});
