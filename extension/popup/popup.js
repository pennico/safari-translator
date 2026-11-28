/* Toolbar popup: from → to, Translate / Show original, "Always translate this site", link to Languages. */
"use strict";
const $ = (id) => document.getElementById(id);
const ui = { from: $("from"), to: $("to"), note: $("note"), main: $("main"), always: $("always"),
  alwaysLabel: $("alwaysLabel"), progress: $("progress"), languages: $("languages") };
let tab = null, status = null, langs = null, settings = null, pollTimer = 0, userFrom = null;
let progress = null; // the last download progress message, with the time it came (kept across re-renders)
let lastFailure = ""; // why the last Translate click failed, when the page itself doesn't say

/** Language codes come partly from the page (<html lang>, detection): anything that isn't a plain BCP 47-ish code is
 *  dropped, and names never throw, so one bad code can't leave the lists empty. */
const okCode = (c) => typeof c === "string" && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(c);
function nameOf(c) {
  try { const n = langNames(c); return typeof n === "string" && n ? n : String(c); } catch { return String(c); }
}
const hasSite = (host) => !!host && !!settings && Object.hasOwn(settings.always, host);

function setNote(text, cls = "muted") {
  ui.note.className = `note small ${cls}`;
  ui.note.textContent = text;
}

function options(select, codes, value, extra) {
  const list = [...codes].filter(okCode).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  select.replaceChildren(...list.map((c) => {
    const o = document.createElement("option");
    o.value = c;
    o.textContent = nameOf(c) + (extra && Object.hasOwn(extra, c) ? extra[c] : "");
    return o;
  }));
  if (value) select.value = value;
}

/* The route for From → To: the background's own answer (engine method "route": the pairs, via, bytes to download,
   with the installed-version rule of the engine) when it has one; this local guess from the model list otherwise. */
const routes = new Map(); // "da-it" -> { route, via, need } | null (= no model)
let routeCall = true; // false once the background says it has no "route" method

function routeAnswer(from, to) {
  const key = `${from}-${to}`;
  if (routes.has(key)) return routes.get(key);
  const local = routeFor(from, to);
  const guess = local && { route: local, via: local.length > 1 ? langs.pivot : null,
    need: local.filter((p) => !p.installed).reduce((s, p) => s + (p.downloadSize || 0), 0) };
  if (routeCall && from !== to) {
    routes.set(key, guess); // until the answer comes
    engineCall("route", { from, to }).then((r) => {
      routes.set(key, r && Array.isArray(r.route) ? { route: r.route, via: r.via || null, need: Number(r.need) || 0 } : null);
      if (ui.from.value === from && ui.to.value === to) render();
    }, (e) => {
      if (/unknown engine method/i.test(e.message)) routeCall = false; // an older background: keep the guess
      else routes.delete(key);
    });
  }
  return guess;
}

function routeFor(from, to) {
  if (!langs || langs.error || from === to) return null;
  const pairs = new Map(langs.pairs.filter((p) => !p.orphan).map((p) => [`${p.from}-${p.to}`, p]));
  if (pairs.has(`${from}-${to}`)) return [pairs.get(`${from}-${to}`)];
  const P = langs.pivot;
  if (from !== P && to !== P && pairs.has(`${from}-${P}`) && pairs.has(`${P}-${to}`)) return [pairs.get(`${from}-${P}`), pairs.get(`${P}-${to}`)];
  return null;
}

async function tabStatus() {
  try { return await bg({ type: "tabStatus", tabId: tab.id }); } catch (e) { return { error: e.message }; }
}

function render() {
  const can = status && !status.error;
  const host = can ? status.host : "";
  ui.alwaysLabel.textContent = host ? `Always translate ${host}` : "Always translate this site";
  ui.always.disabled = !host;
  ui.always.checked = hasSite(host);
  if (langs && !langs.error) {
    try {
      const froms = new Set([langs.pivot]), tos = new Set([langs.pivot]);
      for (const p of langs.pairs) if (!p.orphan) { froms.add(p.from); tos.add(p.to); }
      const detected = can && status.detected && okCode(status.detected.lang) ? status.detected.lang : null;
      const site = hasSite(host) ? settings.always[host] : null;
      const from = [userFrom, can && status.from, site && site.from !== "auto" && site.from, detected].find(okCode) || "en";
      if (detected) froms.add(detected); // the note line says "Detected …"
      if (!froms.has(from)) froms.add(from);
      options(ui.from, froms, from);
      options(ui.to, tos, (can && okCode(status.to) && status.state !== "idle" && status.state !== "error") ? status.to : settings.target);
    } catch (e) { // never leave the popup on "Checking the page…" with empty lists
      console.error("[popup] language lists", e);
      if (!ui.from.options.length) options(ui.from, [langs.pivot], langs.pivot);
      if (!ui.to.options.length) options(ui.to, [settings.target, langs.pivot], settings.target);
    }
  } else {
    ui.from.replaceChildren(); ui.to.replaceChildren();
  }
  const dl = downloading();
  ui.progress.hidden = !(can && dl);
  if (!can) {
    ui.main.disabled = true;
    ui.main.textContent = "Translate";
    setNote(status && status.error && /Cannot access|cannot be scripted|not allowed|permission|Missing host/i.test(status.error)
      ? "This page can't be translated (browser page, or the site isn't allowed in Safari › Settings › Extensions)."
      : "This page can't be translated.", "muted");
    return;
  }
  if (langs && langs.error) { ui.main.disabled = true; setNote(langs.error, "err"); return; }
  const from = ui.from.value, to = ui.to.value;
  const busy = status.state === "translating", done = status.state === "translated";
  if (busy || done) {
    lastFailure = "";
    ui.main.disabled = false;
    ui.main.textContent = busy ? "Stop" : "Show original";
    ui.main.className = "wide";
    const st = status.stats;
    const secs = (a, b) => (b && a != null ? `${((b - a) / 1000).toFixed(1)} s` : null);
    const timing = done && st ? [secs(st.startedAt, st.firstScreenAt) && `screen ${secs(st.startedAt, st.firstScreenAt)}`,
      secs(st.startedAt, st.doneAt) && `page ${secs(st.startedAt, st.doneAt)}`].filter(Boolean).join(", ") : "";
    if (dl) showProgress(dl);
    else setNote(done ? `Translated from ${nameOf(status.from)}${timing ? ` (${timing})` : ""}.` : "Translating…");
    return;
  }
  ui.main.className = "primary wide";
  ui.main.textContent = "Translate";
  const answer = routeAnswer(from, to);
  const route = answer && answer.route;
  if (from === to) {
    ui.main.disabled = true;
    ui.main.textContent = `Already in ${nameOf(to)}`;
    setNote(`Pick another “From” language if the page isn't in ${nameOf(to)}.`);
  } else if (!route) {
    ui.main.disabled = true;
    setNote(`No model for ${nameOf(from)} → ${nameOf(to)} yet.`);
  } else {
    ui.main.disabled = false;
    const need = answer.need;
    const via = answer.via ? ` via ${nameOf(answer.via)}` : "";
    const d = status.detected;
    const what = d && d.lang === from ? `Detected ${nameOf(from)}${d.how === "html lang" ? " (page setting)" : ""}` : nameOf(from);
    const reason = (typeof status.lastError === "string" && status.lastError) || lastFailure;
    if (status.state === "error" || lastFailure) {
      setNote(reason ? `${reason.trim().replace(/[^.!?]$/, "$&.")} Try again.` : "The last try failed. Try again.", "err");
    }
    else setNote(`${what}${via}.${need ? ` Downloads ${fmtMB(need)} the first time.` : ""}`);
  }
}

function poll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    status = await tabStatus();
    render();
    if (status && status.state === "translating") poll();
  }, 400);
}

/** Run a handler; on failure show its reason in the note (instead of an unhandled rejection) and re-render. */
async function guarded(fn) {
  try { await fn(); } catch (e) {
    lastFailure = (e && e.message) || String(e);
    status = await tabStatus();
    render();
    setNote(lastFailure, "err");
  }
}

ui.main.addEventListener("click", () => guarded(async () => {
  ui.main.disabled = true;
  const running = status.state === "translating" || status.state === "translated";
  lastFailure = "";
  if (!running) progress = null;
  try {
    if (running) await bg({ type: "restoreTab", tabId: tab.id }); // "Stop" and "Show original" both put the page back
    else await bg({ type: "translateTab", tabId: tab.id, from: ui.from.value, to: ui.to.value });
  } catch (e) { lastFailure = e.message; }
  routes.clear(); // what is on disk may have changed
  status = await tabStatus();
  render();
  if (status.state === "translating") poll();
}));

async function retranslate() {
  if (status && (status.state === "translated" || status.state === "translating")) {
    await bg({ type: "translateTab", tabId: tab.id, from: ui.from.value, to: ui.to.value });
    status = await tabStatus();
    poll();
  }
}

ui.from.addEventListener("change", () => guarded(async () => {
  userFrom = ui.from.value;
  await retranslate();
  await saveAlwaysFrom();
  render();
}));

ui.to.addEventListener("change", () => guarded(async () => {
  settings.target = ui.to.value;
  await setSettings({ target: settings.target });
  await retranslate();
  render();
}));

async function saveAlwaysFrom() {
  const host = status && status.host;
  if (!hasSite(host)) return;
  const detected = status.detected && status.detected.lang;
  const pair = settings.always[host].pair; // the pair seen when the box was ticked: the only one that may download by itself
  settings.always[host] = { from: ui.from.value === detected ? "auto" : ui.from.value, ...(pair ? { pair } : {}) };
  await setSettings({ always: settings.always });
}

ui.always.addEventListener("change", () => guarded(async () => {
  const host = status && status.host;
  if (!host) return;
  if (ui.always.checked) {
    settings.always[host] = { from: "auto", pair: { from: ui.from.value, to: ui.to.value } };
    await saveAlwaysFrom();
  } else delete settings.always[host];
  await setSettings({ always: settings.always });
  if (ui.always.checked && status.state === "idle" && !ui.main.disabled) ui.main.click();
}));

ui.languages.addEventListener("click", () => { api.runtime.openOptionsPage(); window.close(); });

/* Download progress (ux-1): the last message is kept, so the 400 ms status poll doesn't switch the note and the bar
   back to "Translating…" between two progress messages. It counts as current for 3 s after it came. */
function downloading() {
  return progress && Date.now() - progress.at < 3000 && !(progress.total && progress.loaded >= progress.total) ? progress : null;
}

function showProgress(p) {
  const pct = p.total ? Math.min(100, Math.round((p.loaded / p.total) * 100)) : 0;
  ui.progress.hidden = false;
  ui.progress.firstElementChild.style.width = `${pct}%`;
  ui.progress.setAttribute("aria-valuenow", String(pct));
  ui.progress.setAttribute("aria-label", `Downloading ${nameOf(p.from)} → ${nameOf(p.to)}`);
  setNote(`Downloading ${nameOf(p.from)} → ${nameOf(p.to)} · ${fmtMB(p.loaded)} of ${fmtMB(p.total)}`);
}

api.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== "progress") return;
  routes.clear();
  progress = { from: msg.from, to: msg.to, loaded: Number(msg.loaded) || 0, total: Number(msg.total) || 0, at: Date.now() };
  if (status && !status.error && (status.state === "translating" || status.state === "idle")) showProgress(progress);
});

/* The shortcut hint: Safari may assign another key (or none) than the suggested ⇧⌘Y. */
async function shortcutHint() {
  const el = document.getElementById("shortcut");
  if (!el || !api.commands || !api.commands.getAll) return;
  try {
    const cmd = (await api.commands.getAll()).find((c) => c.name === "translate-page");
    if (!cmd) return;
    if (!cmd.shortcut) { el.parentElement.hidden = true; return; }
    el.textContent = /\+/.test(cmd.shortcut)
      ? cmd.shortcut.split("+").map((k) => ({ Command: "⌘", MacCtrl: "⌃", Ctrl: "⌃", Shift: "⇧", Alt: "⌥", Option: "⌥" })[k] || k).join("")
      : cmd.shortcut;
  } catch { /* keep the default hint */ }
}

(async () => {
  settings = await getSettings();
  const forced = Number(new URLSearchParams(location.search).get("tab")); // tests open the popup as a page
  [tab] = forced ? [{ id: forced }] : await api.tabs.query({ active: true, currentWindow: true });
  const langsP = engineCall("languages", {}).catch((e) => ({ error: e.message }));
  status = tab ? await tabStatus() : { error: "no tab" };
  langs = await langsP;
  render();
  shortcutHint();
  if (status && status.state === "translating") poll();
})();
