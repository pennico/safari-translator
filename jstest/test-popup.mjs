// Popup and Languages page checks. usage: ./run.sh test-popup.mjs   (exit code 0 = all passed)
// 1. a page with a bogus <html lang> still gets language lists in the popup (sec-2);
// 2. while a first-use download is held, the popup keeps the bar and "Downloading…" (ux-1) and the button reads "Stop" (Q13);
// 3. a failed download on the Languages page shows its reason in the row and keeps focus in that row (ux-6).
import { launch, serveFixtures, tabIdOf, check, OUT } from "./lib.mjs";
import { writeFile, mkdir } from "node:fs/promises";

const results = [];
const srv = await serveFixtures();
const b = await launch();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDN = "https://firefox-settings-attachments.cdn.mozilla.net/**";

async function openPopup(tabId) {
  const popup = await b.context.newPage();
  await popup.setViewportSize({ width: 300, height: 260 });
  await popup.goto(`chrome-extension://${b.id}/popup/popup.html?tab=${tabId}`);
  return popup;
}

try {
  /* ---------- 1. bad <html lang> ---------- */
  const bad = await b.context.newPage();
  await bad.goto(srv.url + "bad-lang.html");
  await bad.waitForTimeout(300);
  const badTab = await tabIdOf(b.sw, bad);
  const p1 = await openPopup(badTab);
  await p1.waitForFunction(() => document.getElementById("note").textContent !== "Checking the page…", null, { timeout: 15000 }).catch(() => {});
  const v1 = await p1.evaluate(() => ({ from: document.getElementById("from").options.length, to: document.getElementById("to").options.length,
    note: document.getElementById("note").textContent, values: [...document.getElementById("from").options].map((o) => o.value) }));
  check(results, "popup: bad <html lang> still lists languages", v1.from > 5 && v1.to > 5 && v1.note !== "Checking the page…"
    && !v1.values.includes("constructor"), `from ${v1.from}, to ${v1.to}, note "${v1.note}"`);
  await p1.close();
  await bad.close();

  /* ---------- 2. held first-use download ---------- */
  let release;
  const held = new Promise((r) => { release = r; });
  await b.context.route(CDN, async (route) => { await held; await route.fallback(); });
  const page = await b.context.newPage();
  await page.goto(srv.url + "nyhed.html");
  await page.waitForTimeout(300);
  const tabId = await tabIdOf(b.sw, page);
  const pop = await openPopup(tabId);
  await pop.waitForFunction(() => !document.getElementById("main").disabled, null, { timeout: 15000 });
  await pop.click("#main");
  await pop.waitForFunction(() => document.getElementById("main").textContent === "Stop", null, { timeout: 15000 }).catch(() => {});
  const btn = await pop.$eval("#main", (e) => e.textContent);
  check(results, "popup: button reads Stop while translating (Q13)", btn === "Stop", btn);
  // Progress messages come every 600 ms (slower than the popup's 400 ms status poll); sample the note every 50 ms.
  const total = 20e6;
  const send = (loaded) => b.sw.evaluate(([l, t]) => chrome.runtime.sendMessage({ type: "progress", from: "da", to: "en", loaded: l, total: t }).catch(() => {}), [loaded, total]);
  const samples = [];
  let loaded = 1e6;
  await send(loaded);
  const t0 = Date.now();
  let nextSend = t0 + 600;
  while (Date.now() - t0 < 3000) {
    if (Date.now() >= nextSend) { loaded += 1e6; await send(loaded); nextSend += 600; }
    samples.push(await pop.evaluate(() => ({ note: document.getElementById("note").textContent, bar: !document.getElementById("progress").hidden,
      now: document.getElementById("progress").getAttribute("aria-valuenow") })));
    await sleep(50);
  }
  let switches = 0;
  for (let i = 1; i < samples.length; i++) if (/^Downloading/.test(samples[i].note) !== /^Downloading/.test(samples[i - 1].note) || samples[i].bar !== samples[i - 1].bar) switches++;
  const allDl = samples.every((s) => /^Downloading/.test(s.note) && s.bar);
  check(results, "popup: progress stays visible during a held download (ux-1)", allDl && switches === 0,
    `${samples.length} samples, ${switches} switches, last "${samples.at(-1).note}" aria-valuenow ${samples.at(-1).now}`);
  release();
  await pop.waitForFunction(() => document.getElementById("main").textContent === "Show original", null, { timeout: 120000 });
  const after = await pop.evaluate(() => ({ note: document.getElementById("note").textContent, bar: !document.getElementById("progress").hidden }));
  check(results, "popup: after the download, Show original and no bar", !after.bar && /^Translated from/.test(after.note), JSON.stringify(after));
  await b.context.unroute(CDN);
  // "Always translate" stores the pair shown when it was ticked (the only one that may download by itself, sec-7).
  await pop.check("#always");
  await sleep(300);
  const al = await b.sw.evaluate(async () => (await chrome.storage.local.get("always")).always);
  check(results, "popup: 'Always' stores the pair shown (sec-7)", al && al["127.0.0.1"] && al["127.0.0.1"].pair
    && al["127.0.0.1"].pair.from === "da" && al["127.0.0.1"].pair.to === "en", JSON.stringify(al));
  await pop.uncheck("#always");
  await pop.close();

  /* ---------- 3. Languages: failed download shown in its row ---------- */
  await b.context.route(CDN, (route) => route.fulfill({ status: 500, body: "" }));
  const lp = await b.context.newPage();
  await lp.goto(`chrome-extension://${b.id}/options/languages.html`);
  await lp.waitForSelector('[data-focus="dl-sv-en"]', { timeout: 30000 });
  await lp.focus('[data-focus="dl-sv-en"]');
  await lp.keyboard.press("Enter");
  await lp.waitForFunction(() => { const c = document.querySelector('[data-focus="dl-sv-en"]'); return c && c.closest("td").querySelector(".rowmsg"); },
    null, { timeout: 60000 }).catch(() => {});
  const row = await lp.evaluate(() => {
    const c = document.querySelector('[data-focus="dl-sv-en"]');
    const msg = c && c.closest("td").querySelector(".rowmsg");
    return { msg: msg ? msg.textContent : null, focus: document.activeElement && document.activeElement.dataset.focus,
      label: c && c.getAttribute("aria-label") };
  });
  check(results, "Languages: download error shown in the row (ux-6)", row.msg && /failed/i.test(row.msg), row.msg || "no row message");
  check(results, "Languages: focus back on the same pair after re-render", row.focus === "dl-sv-en", String(row.focus));
  check(results, "Languages: download button named with pair and size (ux-7)", /^Download Swedish → English, [\d.]+ MB$/.test(row.label || ""), row.label);
  await b.context.unroute(CDN);

  /* ---------- 4. Languages: a model list that does not verify (priv-3) ---------- */
  const SETTINGS = "https://firefox.settings.services.mozilla.com/**";
  await b.context.route(SETTINGS, async (route) => {
    const res = await fetch(route.request().url());
    const headers = { "content-type": "application/json", etag: res.headers.get("etag") || "", "access-control-allow-origin": "*", "access-control-expose-headers": "ETag" };
    const body = await res.json();
    if (Array.isArray(body.data)) body.data = body.data.slice(1); // one record left out: the signature no longer matches
    await route.fulfill({ status: 200, body: JSON.stringify(body), headers });
  });
  const before = await lp.textContent("#fetched");
  await lp.click("#refresh");
  await lp.waitForFunction(() => document.getElementById("status").textContent.includes("verified"), null, { timeout: 60000 }).catch(() => {});
  const note = await lp.evaluate(() => ({ text: document.getElementById("status").textContent, cls: document.getElementById("status").className,
    fetched: document.getElementById("fetched").textContent, rows: document.querySelectorAll('[data-focus^="dl-"]').length }));
  check(results, "Languages: a list that does not verify → one clear line, the saved list stays",
    note.text === "Mozilla's model list could not be verified; using the saved list." && note.cls === "err" && note.fetched === before && note.rows > 10,
    `${note.text} (${note.cls}); fetched ${before} → ${note.fetched}; ${note.rows} download buttons`);
  await b.context.unroute(SETTINGS);
  await lp.close();
} catch (e) {
  check(results, "no exceptions", false, e.stack.split("\n").slice(0, 3).join(" "));
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await mkdir(OUT, { recursive: true });
  await writeFile(`${OUT}/test-popup-results.json`, JSON.stringify({ when: new Date().toISOString(), results }, null, 2));
  if (failed.length) console.log(b.logs.slice(-30).join("\n"));
  await b.close();
  srv.close();
  process.exit(failed.length ? 1 : 0);
}
