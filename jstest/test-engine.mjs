// Engine and background checks: memory and model rotation, scheduling, offline model list and versions, language
// codes, message senders, automatic downloads.
// usage: ./run.sh test-engine.mjs [--no-webkit]   Exit code 0 = all passed. Results also in out/test-engine-results.json.
// Chromium runs the engine in the extension's service worker; WebKit (Safari's engine family) runs engine/worker.js
// as Safari's background page does, with models from Mozilla's CDN.
import { launch, launchWebKit, serveFixtures, tabIdOf, translate, waitState, status, contentEval, routeChain, CHAIN_HOST, check, OUT, HERE } from "./lib.mjs";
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

  /* priv-3: the model list is used only when Mozilla's content signature verifies. Live list and metadata, fetched by
   * Node and served through a route, changed per case; the chain comes live through the extension's host permission.
   * The crypto cases (chains, dates, names, canonical JSON) are in test-signature.mjs; here: refused lists are never
   * saved, the saved list stays in use with one clear line, the CDN-skew retry, rollback, first run, old saved lists. */
  {
    const COLL = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2";
    const liveRes = await fetch(`${COLL}/records`);
    const live = { etag: liveRes.headers.get("etag"), records: (await liveRes.json()).data, coll: await (await fetch(COLL)).json() };
    const liveTs = Number(String(live.etag).replace(/\D/g, ""));
    let serveFn = null;
    const settings = async (route) => {
      const u = new URL(route.request().url());
      const got = serveFn(u);
      const isRecords = u.pathname.endsWith("/records");
      const body = isRecords ? { data: got.records } : got.coll;
      await route.fulfill({ status: 200, body: JSON.stringify(body), headers: { "content-type": "application/json", etag: got.etag,
        "access-control-allow-origin": "*", "access-control-expose-headers": "ETag, Next-Page", ...(isRecords && got.next ? { "next-page": got.next } : {}) } });
    };
    await b.context.route(RECORDS, settings);
    const unchanged = () => ({ records: live.records, etag: live.etag, coll: live.coll });
    const getSaved = () => sw(() => new Promise((res, rej) => {
      const q = indexedDB.open("translator", 1);
      q.onsuccess = () => { const g = q.result.transaction("kv").objectStore("kv").get("records"); g.onsuccess = () => res(g.result || null); g.onerror = () => rej(g.error); };
      q.onerror = () => rej(q.error);
    }));
    const delSaved = () => sw(() => new Promise((res, rej) => {
      const q = indexedDB.open("translator", 1);
      q.onsuccess = () => { const tx = q.result.transaction("kv", "readwrite"); tx.objectStore("kv").delete("records"); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); };
    }));
    const refresh = () => sw(() => engineHost.call("languages", { refresh: true })
      .then((r) => ({ notice: r.notice, reason: r.noticeReason, daen: (r.pairs.find((p) => p.from === "da" && p.to === "en") || {}).downloadSize }), (e) => ({ error: e.message })));
    const daenHashes = (list) => list.filter((r) => r.sourceLanguage === "da" && r.targetLanguage === "en").map((r) => r.attachment.hash).sort().join(",");
    const realDaen = daenHashes(live.records);
    const NOTICE = "Mozilla's model list could not be verified; using the saved list.";

    serveFn = unchanged;
    await sw(() => engineHost.reset());
    const base = await refresh();
    const good = await getSaved();
    check(results, "priv-3: the live list verifies and is saved as verified, with its timestamp",
      !base.error && base.notice === null && good && good.verified === true && good.timestamp === liveTs && daenHashes(good.list) === realDaen,
      base.error || `timestamp ${good && good.timestamp}, ${good && good.list.length} records`);

    // Tampered lists: each refused, the saved list (same fetchedAt, same da→en files) kept, one clear line.
    const swap = structuredClone(live.records); // the gate's case: da→en pointing at sv→en's files
    for (const r of swap.filter((x) => x.sourceLanguage === "da" && x.targetLanguage === "en")) {
      const sv = live.records.find((x) => x.sourceLanguage === "sv" && x.targetLanguage === "en" && x.fileType === r.fileType && x.version === r.version)
        || live.records.find((x) => x.sourceLanguage === "sv" && x.targetLanguage === "en" && x.fileType === r.fileType);
      if (sv) { r.attachment = structuredClone(sv.attachment); r.decompressedHash = sv.decompressedHash; r.decompressedSize = sv.decompressedSize; }
    }
    const everySig = (edit) => { const c = structuredClone(live.coll); for (const x of [c.data.signature, ...(c.data.signatures || [])]) if (x) edit(x); return c; };
    const badSig = everySig((x) => { x.signature = (x.signature[0] === "A" ? "B" : "A") + x.signature.slice(1); });
    const otherHost = everySig((x) => { x.x5u = "https://example.com/chain.pem"; });
    const half = Math.floor(live.records.length / 2);
    const cases = [
      ["the gate's da→en → sv→en swap", () => ({ ...unchanged(), records: swap }), "signature"],
      ["a record removed", () => ({ ...unchanged(), records: live.records.slice(1) }), "signature"],
      ["a record added", () => ({ ...unchanged(), records: [...live.records, { ...live.records[0], id: "00000000-0000-0000-0000-000000000000" }] }), "signature"],
      ["a record changed", () => ({ ...unchanged(), records: live.records.map((r, i) => (i === 3 ? { ...r, version: "3.99" } : r)) }), "signature"],
      ["an unsigned record marked deleted", () => ({ ...unchanged(), records: [...live.records, { ...swap.find((r) => r.sourceLanguage === "da"), id: "ffffffff-0000-4000-8000-000000000000", deleted: true }] }), "input"],
      ["the timestamp changed", () => ({ ...unchanged(), etag: `"${liveTs + 1}"` }), "signature"],
      ["every signature swapped", () => ({ ...unchanged(), coll: badSig }), "signature"],
      ["the chain on another host", () => ({ ...unchanged(), coll: otherHost }), "x5u"],
      ["paging to another collection", (u) => (u.search.includes("_token=") ? unchanged() : { ...unchanged(), records: live.records.slice(0, half),
        next: "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/other/records?_token=x" }), "paging"],
    ];
    for (const [name, fn, reason] of cases) {
      let hits = 0;
      serveFn = (u) => { hits++; return fn(u); };
      const r = await refresh();
      const after = await getSaved();
      check(results, `priv-3: refused: ${name} (${reason}); the saved list is kept`,
        r.notice === NOTICE && r.reason === reason && after && after.fetchedAt === good.fetchedAt && daenHashes(after.list) === realDaen && r.daen === base.daen,
        `${r.error || r.notice} (${r.reason}); requests ${hits}; saved ${after && after.fetchedAt === good.fetchedAt ? "unchanged" : "CHANGED"}`);
    }

    // Accepted shapes: a list on two pages (Next-Page), the stale entry of `signatures` first, only `signature`.
    const stale = structuredClone(live.coll);
    if (Array.isArray(stale.data.signatures)) stale.data.signatures.reverse();
    const single = structuredClone(live.coll);
    delete single.data.signatures;
    for (const [name, fn] of [
      ["the list on two pages", (u) => (u.search.includes("_token=p2") ? { ...unchanged(), records: live.records.slice(half) }
        : { ...unchanged(), records: live.records.slice(0, half), next: `${COLL}/records?_token=p2` })],
      ["`signatures` with the entry that does not match first", () => ({ ...unchanged(), coll: stale })],
      ["only `signature`, no `signatures`", () => ({ ...unchanged(), coll: single })],
    ]) {
      serveFn = fn;
      const before = (await getSaved()).fetchedAt;
      const r = await refresh();
      const after = await getSaved();
      check(results, `priv-3: accepted: ${name}`, r.notice === null && after.fetchedAt > before && after.list.length === live.records.length && daenHashes(after.list) === realDaen,
        `${r.error || r.notice || "ok"}; ${after.list.length} records`);
    }

    // The chain can't be read (in Safari: no website access to its host): a message that names the host.
    serveFn = unchanged;
    const chainDown = (route) => route.abort("accessdenied");
    await b.context.route(CHAIN_HOST, chainDown);
    await sw(() => engineHost.reset()); // the engine keeps the chain it read in memory
    const cd = await refresh();
    await b.context.unroute(CHAIN_HOST, chainDown);
    check(results, "priv-3: chain not readable → a message naming its host, the saved list kept",
      cd.reason === "chain-fetch" && /certificate chain from content-signature-2\.cdn\.mozilla\.net.*using the saved list.*Allow the extension on that website/.test(cd.notice || ""),
      `${cd.error || cd.notice} (${cd.reason})`);

    // Mozilla's CDN can serve the list and the metadata from different moments: one retry past the cache.
    const urls = [];
    const beforeRetry = (await getSaved()).fetchedAt;
    serveFn = (u) => { urls.push(u.pathname.split("/").pop() + u.search); return u.search.includes("_expected=") ? unchanged() : { ...unchanged(), records: swap }; };
    const retry = await refresh();
    check(results, "priv-3: a list that does not match its signature is asked for once more past the cache, then accepted",
      retry.notice === null && (await getSaved()).fetchedAt > beforeRetry && urls.some((x) => x.includes("_expected=")), urls.join(" "));

    // Rollback: a verified list older than the saved one is refused.
    serveFn = unchanged;
    const cur = await getSaved();
    await putRecords({ ...cur, timestamp: liveTs + 1000 });
    await sw(() => engineHost.reset());
    const rb = await refresh();
    check(results, "priv-3: a list older than the saved one is refused (rollback)", rb.notice === NOTICE && (await getSaved()).timestamp === liveTs + 1000, rb.error || rb.notice);

    // A list saved by 0.3.0 (no signature check) is not used: the engine fetches and verifies a new one.
    await putRecords({ fetchedAt: Date.now(), list: swap });
    await sw(() => engineHost.reset());
    const rt = await sw(() => engineHost.call("route", { from: "sv", to: "en" }).then((r) => r.need, (e) => e.message));
    const upg = await getSaved();
    check(results, "priv-3: a saved list from before the check is replaced by a verified one",
      upg.verified === true && daenHashes(upg.list) === realDaen && typeof rt === "number", `route need ${rt}, verified ${upg.verified}`);

    // First run and the list does not verify: no list is saved, a clear error, installed languages still translate.
    await delSaved();
    serveFn = () => ({ ...unchanged(), records: swap });
    await sw(() => engineHost.reset());
    const firstL = await sw(() => engineHost.call("languages", {}).then((r) => ({ notice: r.notice, listed: r.listed,
      installed: r.pairs.filter((p) => p.installed).map((p) => `${p.from}-${p.to}${p.orphan ? "" : "?"}`) }), (e) => ({ notice: "threw " + e.message })));
    const first = firstL.notice || "";
    const none = await getSaved();
    const inst = await sw(() => engineHost.call("translate", { from: "da", to: "en", items: [{ text: "God morgen.", html: false }] }).then((r) => r.texts[0], (e) => "ERR " + e.message));
    const newPair = await sw(() => engineHost.call("route", { from: "fi", to: "en" }).then((r) => JSON.stringify(r), (e) => e.message));
    check(results, "priv-3: first run with a list that does not verify → nothing saved, a clear error, installed languages still listed",
      /^Mozilla's model list could not be verified, so no language models can be downloaded now/.test(first) && none === null
      && firstL.listed === false && firstL.installed.includes("da-en"), `${first}; listed ${firstL.listed}; installed ${firstL.installed}; saved ${JSON.stringify(none)}`);
    check(results, "priv-3: … and the installed da→en still translates, a new pair says why it can't", !inst.startsWith("ERR") && /could not be verified/.test(newPair), `${inst} | ${newPair}`);

    await b.context.unroute(RECORDS, settings);
    await putRecords(saved);
    await sw(() => engineHost.reset());
  }

  /* sec-4 (engine part): NUL and other C0 controls inside HTML text don't abort the engine. */
  const nul = await sw(() => engineHost.call("translate", { from: "da", to: "en", items: [
    { text: "Det regner\u0000 i <b data-t=\"0\">Aarhus</b>\u0007 i dag.", html: true }, { text: "God morgen.", html: false }] })
    .then((r) => r.texts.join(" | "), (e) => "ERR " + e.message));
  check(results, "sec-4: C0 controls stripped before the engine", !nul.startsWith("ERR") && /Aarhus/.test(nul), nul);

  /* C965: one real engine run per unspaced or right-to-left source script, the whole page into English (Mozilla's
     desktop v3 models: ja, zh-Hans and ko "base" ~45 MB each, ar ~25 MB, he ~15 MB, through the test cache). */
  const SCRIPTS = [["cjk-ja.html", "ja", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu], ["cjk-zh.html", "zh-Hans", /\p{Script=Han}/gu],
    ["cjk-ko.html", "ko", /\p{Script=Hangul}/gu], ["rtl-ar.html", "ar", /\p{Script=Arabic}/gu], ["rtl-he.html", "he", /\p{Script=Hebrew}/gu]];
  for (const [file, from, re] of SCRIPTS) {
    const has = new RegExp(re.source, "u"); // .test without the g flag's lastIndex
    const got = await sw((f) => engineHost.call("download", { from: f, to: "en" }).then(() => "ok", (e) => e.message), from);
    const pgX = await b.context.newPage();
    await pgX.goto(srv.url + file);
    const tX = await tabIdOf(b.sw, pgX);
    const before = await pgX.evaluate(() => document.body.textContent);
    await translate(b.sw, tX, from, "en");
    const stX = await waitState(b.sw, tX, "translated", 180000).catch((e) => ({ state: e.message, stats: {} }));
    const r = await pgX.evaluate(() => ({ h: document.getElementById("h").textContent, a: document.getElementById("mixa").textContent, b: document.getElementById("mixb").textContent,
      body: document.body.textContent, bIn: document.getElementById("mixb").parentNode.id, mix: document.getElementById("mix").textContent }));
    const left = (r.body.match(re) || []).length, had = (before.match(re) || []).length;
    check(results, `${from}→en: real engine: page translated, link and bold keep English text, < 3% of the source letters left`,
      got === "ok" && stX.state === "translated" && /[a-z]{3}/i.test(r.h) && !has.test(r.h) && /[a-z]/i.test(r.a) && /[a-z]/i.test(r.b) && r.bIn === "mix" && left / had < 0.03,
      `${got}; ${stX.state}; ${stX.stats.batches} batches, ${stX.stats.fallbacks} fallbacks; ${left}/${had} left; h "${r.h.trim()}" | mix "${r.mix.trim().slice(0, 160)}" [a "${r.a}", b "${r.b}"]`);
    await pgX.close();
  }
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
    const wctx = await browser.newContext();
    await routeChain(wctx); // a plain page has no host permission for the chain host (see lib.mjs)
    const page = await wctx.newPage();
    await page.goto(srv.url + "engine-rotate.html");
    await page.evaluate(() => window.download());
    // The 4-model rotation with heap numbers (perf-1/perf-3) in WebKit is in webkit-engine.mjs.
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
