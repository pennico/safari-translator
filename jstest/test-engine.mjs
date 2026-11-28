// Engine and background checks: memory and model rotation, scheduling, offline model list and versions, language
// codes, message senders, automatic downloads.
// usage: ./run.sh test-engine.mjs [--no-webkit]   Exit code 0 = all passed. Results also in out/test-engine-results.json.
// Chromium runs the engine in the extension's service worker; WebKit (Safari's engine family) runs engine/worker.js
// as Safari's background page does, with models from Mozilla's CDN.
import { launch, launchWebKit, serveFixtures, tabIdOf, translate, waitState, status, contentEval, check, OUT, HERE } from "./lib.mjs";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RECORDS = "https://firefox.settings.services.mozilla.com/**";
const CDN = "https://firefox-settings-attachments.cdn.mozilla.net/**";

/* ---------- sec-2: normLang / langNames without a browser ---------- */
{
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(await readFile(join(HERE, "..", "extension", "shared", "common.js"), "utf8"), ctx);
  const cases = [["da-DK", "da"], ["nb-NO", "nb"], ["no", "nb"], ["zh-TW", "zh-Hant"], ["zh-CN", "zh-Hans"], ["iw", "he"], ["en_US", "en"],
    ["{{ lang }}", null], ["1", null], ["constructor", null], ["__proto__", null], ["", null], [null, null], ["x-klingon", null]];
  const bad = cases.filter(([i, o]) => ctx.normLang(i) !== o).map(([i, o]) => `${i}→${ctx.normLang(i)} (want ${o})`);
  check(results, "sec-2: normLang accepts only well-formed tags", !bad.length, bad.join(", ") || `${cases.length} cases`);
  let thrown = null;
  const names = [];
  try { for (const c of ["{{ lang }}", "1", "constructor", "__proto__", "toString", undefined, 5, "zh-Hans"]) names.push(ctx.langNames(c)); } catch (e) { thrown = e.message; }
  check(results, "sec-2: langNames is total (strings, never throws)", !thrown && names.every((n) => typeof n === "string") && names[7] === "Chinese (Simplified)", thrown || names.join(" | "));
}

/* ---------- Chromium: the extension ---------- */
const srv = await serveFixtures();
const b = await launch();
const sw = (fn, arg) => b.sw.evaluate(fn, arg);
const localUrl = srv.url.replace("127.0.0.1", "localhost");
const T = { da: "Regeringen vil sænke skatten på arbejde, siger statsministeren i dag.", de: "Die Regierung will die Steuern auf Arbeit senken.",
  sv: "Regeringen vill sänka skatten på arbete.", en: "The government wants to cut taxes on work, the prime minister says." };

try {
  await sw(() => engineHost.call("prepare", { from: "da", to: "en" }));

  /* sec-7: an "Always" site with from "auto" downloads only the pair stored when the box was ticked. */
  await sw((always) => chrome.storage.local.set({ always, target: "en" }), {
    "127.0.0.1": { from: "auto", pair: { from: "da", to: "en" } },
    localhost: { from: "auto", pair: { from: "sv", to: "en" } },
  });
  const pg = await b.context.newPage();
  await pg.goto(srv.url + "svensk.html");
  await sleep(6000);
  const svTab = await tabIdOf(b.sw, pg);
  const stBlocked = await status(b.sw, svTab);
  const instAfter = await sw(async () => (await engineHost.call("languages", {})).pairs.filter((p) => p.installedSize > 0).map((p) => `${p.from}-${p.to}`));
  check(results, "sec-7: Always 'auto' site does not download another pair", stBlocked.state === "idle" && !instAfter.includes("sv-en"),
    `state ${stBlocked.state}, on disk: ${instAfter.join(", ")}`);
  const note = await contentEval(pg, "__stTranslatorDebug.chipText && __stTranslatorDebug.chipText()").catch((e) => e.message);
  check(results, "sec-7: the page offers the download instead (A's note)", /Translate from Swedish\?.*Downloads 14\.\d MB/.test(note || ""), String(note));
  const answer = await contentEval(pg, `bg({ type: "translateTab", from: "sv", to: "en", manual: false })`);
  check(results, "sec-7: automatic run answers needsDownload (contract for the chip)", answer && answer.needsDownload
    && answer.needsDownload.from === "sv" && answer.needsDownload.size > 1e6, JSON.stringify(answer));
  const pgDa = await b.context.newPage();
  await pgDa.goto(srv.url + "lang-artikel.html");
  const daTab = await tabIdOf(b.sw, pgDa);
  const stDa = await waitState(b.sw, daTab, "translated", 60000).catch((e) => ({ state: e.message }));
  check(results, "sec-7: Always site with an installed pair still translates by itself", stDa.state === "translated", stDa.state);
  const pgSv = await b.context.newPage();
  await pgSv.goto(localUrl + "svensk.html");
  const svTab2 = await tabIdOf(b.sw, pgSv);
  const stSv = await waitState(b.sw, svTab2, "translated", 120000).catch((e) => ({ state: e.message }));
  check(results, "sec-7: the stored pair downloads and translates automatically", stSv.state === "translated",
    `${stSv.state}: ${await pgSv.$eval("#h", (e) => e.textContent).catch(() => "")}`);
  await sw(() => chrome.storage.local.set({ always: {} }));

  /* corr-7: about:blank and srcdoc frames are translated with the page. */
  const pgF = await b.context.newPage();
  await pgF.goto(srv.url + "frames.html");
  const fTab = await tabIdOf(b.sw, pgF);
  await translate(b.sw, fTab, "da", "en");
  await waitState(b.sw, fTab, "translated", 60000).catch(() => {});
  await sleep(2000);
  const frameText = async (sel, id) => (await pgF.$(sel).then((h) => h.contentFrame())).$eval(id, (e) => e.textContent).catch((e) => e.message);
  const fs = await frameText("#src", "#s"), fb = await frameText("#blank", "#b");
  check(results, "corr-7: srcdoc and about:blank frames are translated", /bus/i.test(fs) && !/kommer/.test(fs) && /region/i.test(fb) && !/landsbyerne/.test(fb), `${fs} · ${fb}`);
  await pgF.close();

  /* sec-5: a content script can't reach other tabs or the model store. */
  const refused = async (expr) => contentEval(pgSv, `${expr}.then((r) => "allowed " + JSON.stringify(r).slice(0, 60), (e) => "refused: " + e.message)`);
  const r1 = await refused(`bg({ type: "tabStatus", tabId: ${daTab} })`);
  const r2 = await refused(`engineCall("remove", { from: "da", to: "en" })`);
  const r3 = await refused(`engineCall("download", { from: "de", to: "en" })`);
  await contentEval(pgSv, `bg({ type: "state", state: "error", from: "x", to: "y", tabId: ${daTab} })`);
  const daState = await sw((t) => getTabState(t), daTab);
  check(results, "sec-5: content script tabStatus with a foreign tabId refused", r1.startsWith("refused"), r1);
  check(results, "sec-5: content script remove/download refused", r2.startsWith("refused") && r3.startsWith("refused"), `${r2} · ${r3}`);
  check(results, "sec-5: msg.tabId from a content script is ignored", daState.state === "translated", `other tab: ${daState.state}`);
  const ext = await b.context.newPage();
  await ext.goto(`chrome-extension://${b.id}/popup/popup.html?tab=${daTab}`);
  const fromPopup = await ext.evaluate((t) => bg({ type: "tabStatus", tabId: t }).then((r) => r.state, (e) => "refused: " + e.message), daTab);
  check(results, "sec-5: the popup (extension page) still reads tabStatus", fromPopup === "translated", fromPopup);
  await ext.close();
  for (const p of [pg, pgDa, pgSv]) await p.close();

  /* perf-1 / perf-3: 4-model rotation, 40 calls, no errors, heap bounded. */
  for (const [f, t] of [["de", "en"], ["en", "it"]]) await sw(([a, c]) => engineHost.call("download", { from: a, to: c }), [f, t]);
  await sw(() => engineHost.reset());
  const rot = await sw(async (T) => {
    const jobs = [["da", "en"], ["de", "en"], ["sv", "en"], ["en", "it"]];
    const errors = [], heaps = [];
    for (let i = 0; i < 40; i++) {
      const [f, t] = jobs[i % 4];
      try {
        await engineHost.call("translate", { from: f, to: t, items: [{ text: T[f], html: false }] });
        heaps.push((await engineHost.call("initBergamot")).HEAP8.buffer.byteLength);
      } catch (e) { errors.push(`${i}:${f}-${t} ${e.message}`); }
    }
    return { errors, maxHeapMB: Math.round(Math.max(...heaps) / 1048576) };
  }, T);
  check(results, "perf-1: 4-model rotation, 40 calls, 0 errors (Chromium SW)", rot.errors.length === 0, rot.errors.slice(0, 3).join(" | ") || "0 errors");
  check(results, "perf-3: heap per instance bounded (≤ 2 models)", rot.maxHeapMB <= 400, `max ${rot.maxHeapMB} MB (was 498-598 MB with 4 models)`);

  /* perf-2: a pivot translation while other models load: no "deleted object" binding errors. */
  const race = await sw(async (T) => {
    const errors = [];
    for (let i = 0; i < 3; i++) {
      engineHost.reset();
      await engineHost.call("prepare", { from: "da", to: "en" });
      const r = await Promise.allSettled([
        engineHost.call("translate", { from: "da", to: "it", items: [{ text: T.da, html: false }] }, null, { tab: 1 }),
        engineHost.call("prepare", { from: "de", to: "en" }, null, { tab: 2 }),
        engineHost.call("prepare", { from: "sv", to: "en" }, null, { tab: 3 }),
        engineHost.call("translate", { from: "sv", to: "en", items: [{ text: T.sv, html: false }] }, null, { tab: 3 }),
        engineHost.call("remove", { from: "xx", to: "yy" }, null, { tab: "ext" }),
        engineHost.call("translate", { from: "da", to: "it", items: [{ text: T.da, html: true }] }, null, { tab: 1 }),
      ]);
      errors.push(...r.filter((v) => v.status === "rejected").map((v) => v.reason.message));
    }
    return errors;
  }, T);
  check(results, "perf-2: concurrent pivot + model loads, no binding error", race.length === 0, race.slice(0, 3).join(" | ") || "3 rounds, 0 errors");

  /* perf-4: first-screen work of a second tab jumps ahead; tabs take turns. */
  const order = await sw(async () => {
    await engineHost.call("prepare", { from: "da", to: "en" });
    const big = Array.from({ length: 40 }, (_, i) => ({ text: `Regionen vil bruge ${i + 1} milliarder kroner over de næste otte år på hyppigere afgange, nye elbusser og bedre forbindelser mellem landsbyerne.`, html: false }));
    const run = (jobs) => {
      const done = [];
      return Promise.all(jobs.map(([name, tab, priority]) => engineHost.call("translate", { from: "da", to: "en", items: priority ? big.slice(0, 2) : big, priority },
        null, { tab, priority }).then(() => done.push(name)))).then(() => done.join(" "));
    };
    const prio = await run([["A1", 1], ["A2", 1], ["A3", 1], ["B-first", 2, "high"]]);
    const rr = await run([["A1", 1], ["A2", 1], ["A3", 1], ["B1", 2], ["B2", 2]]);
    return { prio, rr };
  });
  check(results, "perf-4: a high-priority job waits for at most the running one", order.prio.split(" ").indexOf("B-first") <= 1, order.prio);
  check(results, "perf-4: tabs are served round-robin", order.rr === "A1 B1 A2 B2 A3", order.rr);

  /* priv-1: a list older than 24 h and a records URL that never answers: translate from the saved list, fast. */
  const saved = await sw(() => new Promise((res, rej) => {
    const q = indexedDB.open("translator", 1);
    q.onsuccess = () => { const g = q.result.transaction("kv").objectStore("kv").get("records"); g.onsuccess = () => res(g.result); g.onerror = () => rej(g.error); };
    q.onerror = () => rej(q.error);
  }));
  const putRecords = (rec) => sw((r) => new Promise((res, rej) => {
    const q = indexedDB.open("translator", 1);
    q.onsuccess = () => { const tx = q.result.transaction("kv", "readwrite"); tx.objectStore("kv").put(r, "records"); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); };
  }), rec);
  let recordHits = 0;
  const hang = (route) => { recordHits++; /* never answer */ void route; };
  await b.context.route(RECORDS, hang);
  await putRecords({ ...saved, fetchedAt: Date.now() - 3 * 24 * 3600 * 1000 });
  await sw(() => engineHost.reset());
  const pg2 = await b.context.newPage();
  await pg2.goto(srv.url + "lang-artikel.html");
  const tab2 = await tabIdOf(b.sw, pg2);
  await translate(b.sw, tab2, "da", "en");
  // The engine gives up on the records URL after 8 s. First screen while that request still hangs = it did not
  // wait for the network (also on a slow, loaded machine, where < 3 s may not hold).
  let recordsFailedAt = null;
  const onFail = (req) => { if (req.url().startsWith("https://firefox.settings.services.mozilla.com/")) recordsFailedAt ??= Date.now(); };
  b.context.on("requestfailed", onFail);
  const st2 = await waitState(b.sw, tab2, "translated", 30000).catch((e) => ({ state: e.message }));
  b.context.off("requestfailed", onFail);
  const origin = await pg2.evaluate(() => performance.timeOrigin); // the content script's clock is the page's
  const first = st2.stats && st2.stats.firstScreenAt ? st2.stats.firstScreenAt - st2.stats.startedAt : null;
  const hanging = first != null && (recordsFailedAt === null || origin + st2.stats.firstScreenAt < recordsFailedAt);
  check(results, "priv-1: stale list + hanging records URL → first screen from the saved list, without waiting",
    st2.state === "translated" && first != null && recordHits > 0 && (first < 3000 || hanging),
    `${st2.state}, first screen ${first != null ? Math.round(first) : "?"} ms, records requests ${recordHits}, request still hanging at first screen: ${hanging}`);
  await pg2.close();
  await b.context.unroute(RECORDS, hang);

  /* priv-2: Mozilla lists a newer da-en, the network is down: the installed version translates, nothing downloads. */
  const newer = structuredClone(saved);
  const daen = newer.list.filter((r) => r.sourceLanguage === "da" && r.targetLanguage === "en" && parseInt(r.version, 10) === 3);
  const top = daen.map((r) => r.version).sort().pop();
  for (const r of daen.filter((x) => x.version === top)) {
    newer.list.push({ ...r, id: `${r.id}-newer`, version: "3.99", attachment: { ...r.attachment, hash: "0".repeat(64), location: "main-workspace/translations-models-v2/does-not-exist.zst" } });
  }
  newer.fetchedAt = Date.now();
  let cdnHits = 0;
  const offline = (route) => { cdnHits++; route.abort("internetdisconnected"); };
  await b.context.route(CDN, offline);
  await putRecords(newer);
  await sw(() => engineHost.reset());
  const pg3 = await b.context.newPage();
  await pg3.goto(srv.url + "lang-artikel.html");
  const tab3 = await tabIdOf(b.sw, pg3);
  await translate(b.sw, tab3, "da", "en");
  const st3 = await waitState(b.sw, tab3, "translated", 30000).catch((e) => ({ state: e.message }));
  const l3 = await sw(async () => (await engineHost.call("languages", {})).pairs.find((p) => p.from === "da" && p.to === "en"));
  const r3b = await sw(() => engineHost.call("route", { from: "da", to: "en" }));
  check(results, "priv-2: newer listed version offline → installed version translates", st3.state === "translated" && cdnHits === 0,
    `${st3.state}, CDN requests ${cdnHits}`);
  check(results, "priv-2: Languages shows the update, route uses the installed one", l3.installed && l3.outdated && l3.version === "3.99"
    && l3.installedVersion === top && r3b.route[0].installed && r3b.route[0].version === top && r3b.need === 0,
    `listed ${l3.version}, installed ${l3.installedVersion}, outdated ${l3.outdated}; route ${JSON.stringify(r3b.route)}`);
  const upd = await sw(() => engineHost.call("download", { from: "da", to: "en" }).then(() => "ok", (e) => e.message));
  check(results, "ux-5: a failed download says so in words", /Couldn't download the Danish → English model \(.+\) from Mozilla/.test(upd), upd);
  await pg3.close();
  await b.context.unroute(CDN, offline);
  await putRecords(saved);

  /* sec-4 (engine part): NUL and other C0 controls inside HTML text don't abort the engine. */
  const nul = await sw(() => engineHost.call("translate", { from: "da", to: "en", items: [
    { text: "Det regner\u0000 i <b data-t=\"0\">Aarhus</b>\u0007 i dag.", html: true }, { text: "God morgen.", html: false }] })
    .then((r) => r.texts.join(" | "), (e) => "ERR " + e.message));
  check(results, "sec-4: C0 controls stripped before the engine", !nul.startsWith("ERR") && /Aarhus/.test(nul), nul);
} catch (e) {
  check(results, "test run", false, e.stack);
} finally {
  await b.close();
}

/* ---------- WebKit: engine/worker.js as Safari's background page runs it ---------- */
if (!process.argv.includes("--no-webkit")) {
  let browser;
  try {
    browser = await launchWebKit();
    const page = await (await browser.newContext()).newPage();
    await page.goto(srv.url + "engine-rotate.html");
    await page.evaluate(() => window.download());
    const rot = await page.evaluate(() => window.runRotate());
    check(results, "perf-1: 4-model rotation, 40 calls, 0 errors (WebKit, Worker host)", rot.errors.length === 0, rot.errors.slice(0, 3).join(" | ") || rot.samples.join(" · "));
    const race = await page.evaluate(() => window.runRace());
    check(results, "perf-2: concurrent pivot + model loads (WebKit)", race.errors.length === 0, race.errors.slice(0, 3).join(" | ") || "0 errors");
  } catch (e) {
    check(results, "WebKit run", false, e.message);
  } finally {
    if (browser) await browser.close();
  }
}
srv.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, "test-engine-results.json"), JSON.stringify({ when: new Date().toISOString(), results }, null, 2));
process.exit(failed.length ? 1 : 0);
