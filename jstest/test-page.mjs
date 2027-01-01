// Page (content script) checks: reorder restore with page changes, live text, pages that put their text
// back, editable attributes, drop cap, emptied bold, one failing unit, lang/dir, the hidden note, the bubble,
// Chinese/Japanese/Korean and Arabic/Hebrew source pages (batch sizes, links and bold kept, emptied bold refilled).
// usage: ./run.sh test-page.mjs   (exit code 0 = all passed; results also in out/test-page-results.json)
// Some engine answers are stubbed in the service worker (reorders, emptied tags, an engine error, an RTL target),
// so the paths they exercise run every time; everything else is the real engine.
import { launch, serveFixtures, tabIdOf, translate, restore, waitState, status, domSnapshot, contentEval, check, OUT } from "./lib.mjs";
import { writeFile, mkdir } from "node:fs/promises";

const results = [];
const srv = await serveFixtures();
const b = await launch();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (page, sel) => page.$eval(sel, (e) => e.textContent.replace(/\s+/g, " ").trim());
const html = (page, sel) => page.$eval(sel, (e) => e.innerHTML);
const until = async (fn, ms = 8000) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(150); } return v; };
const stats = (page) => contentEval(page, "({ ...__stTranslatorDebug.state.stats, queue: __stTranslatorDebug.state.queue.length })");

try {
  await b.sw.evaluate(() => {
    const orig = engineHost.call.bind(engineHost);
    // Sources ja, zh-Hans, ko, ar, he → en without models: echo the input (structure kept), or with __cjkMode
    // "empty" also empty the last plain tag of each item ('<span data-t="1"></span>先着百名に…'), as the engine
    // sometimes does. Every translate call's items are kept in __cjkCalls.
    const emptyLast = (h) => {
      const all = [...h.matchAll(/<span data-t="(\d+)">([^<]+)<\/span>/g)];
      const m = all[all.length - 1];
      return m ? h.slice(0, m.index) + `<span data-t="${m[1]}"></span>${m[2]}` + h.slice(m.index + m[0].length) : h;
    };
    engineHost.call = async (method, args, onProgress) => {
      if (args && ["ja", "zh-Hans", "ko", "ar", "he"].includes(args.from) && args.to === "en") {
        if (method === "prepare") return {};
        if (method === "translate") {
          (self.__cjkCalls ||= []).push(args.items.map((i) => i.text));
          return { texts: args.items.map((i) => (self.__cjkMode === "empty" && i.html ? emptyLast(i.text) : i.text)), ms: 0 };
        }
      }
      // A right-to-left target without downloading a model: echo the input (structure kept).
      if (args && args.to === "ar") {
        if (method === "prepare") return {};
        if (method === "translate") return { texts: args.items.map((i) => i.text), ms: 0 };
      }
      // The channel to the background closes (Safari unloaded it, the service worker was killed).
      if (method === "translate" && self.__transport > 0) { self.__transport--; throw new Error("A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received"); }
      if (method === "translate" && args.items.some((it) => /FEJLTEKST/.test(it.text))) throw new Error("Aborted(). Build with -s ASSERTIONS=1 for more info.");
      const r = await orig(method, args, onProgress);
      if (method === "translate") args.items.forEach((it, i) => {
        if (!it.html) return;
        if (/spiser/.test(it.text)) r.texts[i] = 'Today <span data-t="1">we</span> <span data-t="0">eat</span> fish with potatoes.';
        if (/den ene/.test(it.text)) r.texts[i] = 'First <span data-t="1">the other</span> and then <span data-t="0">the one</span> at last.';
        if (/hele artiklen/.test(it.text)) r.texts[i] = 'Read <span data-t="0">the full article</span> about <span data-t="1"></span>the weather.';
        if (/hele listen/.test(it.text)) r.texts[i] = 'See <span data-t="0"></span>the whole list of <span data-t="1">the cities</span> here.';
      });
      return r;
    };
  });

  /* ---------- translate, check, restore exact ---------- */
  const page = await b.context.newPage();
  await page.goto(srv.url + "page-cases.html");
  await page.waitForTimeout(300);
  let tab = await tabIdOf(b.sw, page);
  const edBefore = await html(page, "#ed");
  const clean = await domSnapshot(page);
  await page.evaluate(() => { window.__r0 = document.getElementById("r0"); window.__b3 = document.getElementById("b3"); });
  await translate(b.sw, tab, "da", "en");
  const st = await waitState(b.sw, tab, "translated");
  check(results, "page: translated, one bad unit does not fail the page", st.state === "translated" && /rain/i.test(await text(page, "#h")), await text(page, "#h"));
  check(results, "sec-4: the unit the engine fails on is left as it is", /FEJLTEKST: denne sætning/.test(await text(page, "#bad")) && st.stats.failedItems >= 1,
    `failedItems ${st.stats.failedItems}`);
  check(results, "sec-4: NUL inside a sentence with markup is translated", /rain/i.test(await text(page, "#nul")) && !/\u0000/.test(await text(page, "#nul")), await text(page, "#nul"));
  check(results, "reorder: same nodes, new order", await page.evaluate(() => document.getElementById("r0") === window.__r0
    && !!(document.getElementById("r1").compareDocumentPosition(document.getElementById("r0")) & Node.DOCUMENT_POSITION_FOLLOWING)), await html(page, "#reord"));
  const fb = await html(page, "#fb");
  check(results, "corr-4: emptied bold gets its words back (no fallback)", /<b id="b3">the weather<\/b>\./.test(fb)
    && await page.evaluate(() => document.getElementById("b3") === window.__b3), fb);
  const a4 = await text(page, "#a4");
  check(results, "corr-4: emptied link falls back per text node, source case kept", a4.length > 0 && /^\p{Ll}/u.test(a4) && !/hele/.test(a4), await html(page, "#fblink"));
  check(results, "corr-4: one fallback (the link only)", st.stats.fallbacks === 1, `fallbacks ${st.stats.fallbacks}`);
  const dc = await page.evaluate(() => [document.getElementById("dc").textContent, document.getElementById("dropcap").textContent]);
  check(results, "corr-5: drop cap keeps one letter and the word stays whole", dc[0].length === 1 && /^\p{L}/u.test(dc[0]) && /^\p{Lu}\p{Ll}/u.test(dc[1])
    && !/^D\s*the\b/i.test(dc[1]) && !/anmark/.test(dc[1]) && /Meteorolog/.test(dc[1]), JSON.stringify(dc));
  const ed = await page.evaluate(() => ({ alt: document.getElementById("edimg").alt, title: document.getElementById("edlink").title, pre: document.getElementById("pre").title, photo: document.getElementById("photo").alt }));
  check(results, "func-4: attributes inside contenteditable and <pre> untouched, others translated",
    ed.alt === "Billede af en hund i haven" && ed.title === "Gå til forsiden" && ed.pre === "Eksempel på en kommando" && !/Oversvømmet/.test(ed.photo)
    && (await html(page, "#ed")) === edBefore, JSON.stringify(ed));
  const lang = await page.evaluate(() => document.documentElement.getAttribute("lang"));
  check(results, "ux-2: <html lang> is the target while translated", lang === "en", lang);
  // ux-3: the note hides after 5 s and is then not focusable
  await until(async () => { const c = await contentEval(page, "__stTranslatorDebug.chipState()"); return c && c.hidden; }, 9000);
  await sleep(500); // after the fade
  const chip = await contentEval(page, "__stTranslatorDebug.chipState()");
  check(results, "ux-3: hidden note is inert and invisible", chip && chip.inert && chip.visibility === "hidden", JSON.stringify(chip));
  await restore(b.sw, tab);
  await sleep(400);
  const after = await domSnapshot(page);
  const langBack = await page.evaluate(() => [document.documentElement.getAttribute("lang"), document.querySelectorAll("[dir]").length]);
  check(results, "restore: exact (nodes, text, attributes, title, html lang)", after.nodes === clean.nodes && after.title === clean.title && langBack[0] === "da",
    after.nodes === clean.nodes ? `${clean.nodes.split("\n").length} nodes` : diff(clean.nodes, after.nodes));

  /* ---------- corr-1: the page changes reordered paragraphs, then Show original ---------- */
  await page.reload(); await page.waitForTimeout(300);
  tab = await tabIdOf(b.sw, page);
  const reordBefore = await html(page, "#reord");
  await translate(b.sw, tab, "da", "en");
  await waitState(b.sw, tab, "translated");
  await page.evaluate(() => {
    const a = document.createElement("a"); a.id = "more"; a.href = "#"; a.textContent = "Læs mere";
    document.getElementById("reord").append(" ", a); // a lazy widget adds a link
    document.getElementById("h").append(document.getElementById("t0")); // a re-render moves a reordered link away
  });
  await sleep(1500);
  await restore(b.sw, tab);
  await sleep(400);
  const reordAfter = await html(page, "#reord");
  check(results, "corr-1: page-added node keeps its place, reorder undone", reordAfter === reordBefore + ' <a id="more" href="#">Læs mere</a>', reordAfter);
  const moved = await page.evaluate(() => ({ t0parent: document.getElementById("t0").parentNode.id, tail: document.getElementById("tail").innerHTML }));
  check(results, "corr-1: a node the page moved is not pulled back; text restored", moved.t0parent === "h" && !/First|other|last/.test(moved.tail) && /den anden/.test(moved.tail), JSON.stringify(moved));

  /* ---------- corr-3: live text updated 8 times ---------- */
  await page.reload(); await page.waitForTimeout(300);
  tab = await tabIdOf(b.sw, page);
  await translate(b.sw, tab, "da", "en");
  await waitState(b.sw, tab, "translated");
  const msgs = ["to", "tre", "fire", "fem", "seks", "syv", "otte", "ni"].map((n) => `Opdateret for ${n} minutter siden.`);
  const live = [];
  for (const m of msgs) {
    await page.evaluate((m) => { window.liveNode.nodeValue = m; }, m);
    live.push(await until(() => page.$eval("#live", (e) => (/Opdateret/.test(e.textContent) ? null : e.textContent)), 5000) || "untranslated");
  }
  check(results, "corr-3: live text updated 8 times is translated every time", live.every((t) => /updated/i.test(t)), live.join(" | "));
  // func-6: the page changes a title after translation
  await page.evaluate(() => { document.getElementById("tip").title = "Tryk her for at se kortet over regnen."; });
  const tip = await until(() => page.$eval("#tip", (e) => (/kortet|regnen/.test(e.title) ? null : e.title)), 6000);
  check(results, "func-6: an attribute the page changes later is translated", !!tip, tip || "still Danish");

  await restore(b.sw, tab); await sleep(300);
  check(results, "corr-3: restore shows the page's latest text", (await text(page, "#live")) === msgs[7], await text(page, "#live"));

  /* ---------- func-3 / corr-3: pages that put their text back ---------- */
  await page.evaluate(() => window.startSticky());
  await translate(b.sw, tab, "da", "en");
  await waitState(b.sw, tab, "translated");
  await sleep(5000);
  const s0 = await stats(page);
  await sleep(5000);
  const s1 = await stats(page);
  const resets = await page.evaluate(() => window.resets);
  check(results, "func-3: a page reverting with textContent / nodeValue is left alone (no loop)", s1.batches - s0.batches === 0 && resets.A <= 7 && resets.B <= 7,
    `batches in 5 s: ${s1.batches - s0.batches}, resets ${JSON.stringify(resets)}`);
  // Show original + Translate starts the counters again: live text still translated
  await restore(b.sw, tab); await sleep(300);
  await translate(b.sw, tab, "da", "en");
  await waitState(b.sw, tab, "translated");
  await page.evaluate(() => { window.liveNode.nodeValue = "Opdateret for ti minutter siden."; });
  const live2 = await until(() => page.$eval("#live", (e) => (/Opdateret/.test(e.textContent) ? null : e.textContent)), 5000);
  check(results, "corr-3: after Show original + Translate, live text is translated again", !!live2, live2 || "untranslated");
  await restore(b.sw, tab); await sleep(300);

  /* ---------- ux-2: right-to-left target ---------- */
  await page.reload(); await page.waitForTimeout(300);
  tab = await tabIdOf(b.sw, page);
  const clean2 = await domSnapshot(page);
  await translate(b.sw, tab, "da", "ar");
  await waitState(b.sw, tab, "translated");
  const rtl = await page.evaluate(() => ({ lang: document.documentElement.getAttribute("lang"), htmlDir: document.documentElement.getAttribute("dir"),
    h: document.getElementById("h").getAttribute("dir"), p: document.getElementById("live").getAttribute("dir"), body: document.body.getAttribute("dir") }));
  check(results, "ux-2: RTL target: lang=ar on <html>, dir=auto on translated blocks, not on <html>/<body>",
    rtl.lang === "ar" && rtl.htmlDir === null && rtl.body === null && rtl.h === "auto" && rtl.p === "auto", JSON.stringify(rtl));
  await restore(b.sw, tab); await sleep(300);
  const after2 = await domSnapshot(page);
  const back2 = await page.evaluate(() => [document.documentElement.getAttribute("lang"), document.querySelectorAll("[dir]").length]);
  check(results, "ux-2: lang and dir restored exactly", after2.nodes === clean2.nodes && back2[0] === "da" && back2[1] === 0, JSON.stringify(back2));

  /* ---------- CJK and RTL source pages (stubbed engine, C965) ---------- */
  const norm = (t) => t.replace(/\s+/g, " ").trim();
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
  for (const [file, from] of [["cjk-ja.html", "ja"], ["cjk-zh.html", "zh-Hans"], ["cjk-ko.html", "ko"], ["rtl-ar.html", "ar"], ["rtl-he.html", "he"]]) {
    const pg = await b.context.newPage();
    for (const mode of ["echo", "empty"]) {
      await pg.goto(srv.url + file);
      await pg.waitForTimeout(300);
      const t = await tabIdOf(b.sw, pg);
      const orig = await pg.evaluate(() => ({ body: document.body.textContent, a: document.getElementById("mixa").textContent, b: document.getElementById("mixb").textContent }));
      const clean3 = await domSnapshot(pg);
      await b.sw.evaluate((m) => { self.__cjkMode = m; self.__cjkCalls = []; }, mode);
      await translate(b.sw, t, from, "en");
      const s3 = await waitState(b.sw, t, "translated").catch((e) => ({ state: e.message, stats: {} }));
      const got = await pg.evaluate(() => ({ body: document.body.textContent, a: document.getElementById("mixa").textContent,
        b: document.getElementById("mixb").textContent, bIn: document.getElementById("mixb").parentNode.id, lead: document.getElementById("lead").getAttribute("dir"),
        kp: document.getElementById("kpb") && document.getElementById("kpb").textContent }));
      const calls = await b.sw.evaluate(() => self.__cjkCalls);
      const whole = norm(got.body) === norm(orig.body);
      if (mode === "echo") {
        check(results, `${from}: translated, no text dropped or doubled, link and bold kept with their text`,
          s3.state === "translated" && whole && got.a === orig.a && got.b === orig.b && got.bIn === "mix" && s3.stats.fallbacks === 0,
          `${s3.state}, whole ${whole}, a "${got.a}", b "${got.b}", fallbacks ${s3.stats.fallbacks}`);
        if (from === "ja" || from === "zh-Hans") {
          const chars = calls.map((c) => (c.join("").match(CJK) || []).length);
          const total = chars.reduce((x, y) => x + y, 0);
          const st3 = await stats(pg);
          check(results, `${from}: first batch is part of the page (~350 words by segments), not the whole page`,
            calls.length >= 2 && chars[0] <= 1200 && chars[0] < total / 2, `${calls.length} calls, CJK characters per call ${chars.join("/")}`);
          check(results, `${from}: word stats count segments (1.2-3 characters per word)`, total / st3.words >= 1.2 && total / st3.words <= 3,
            `${st3.words} words for ${total} characters, visible ${st3.visibleWords}`);
        }
        if (from === "ko") check(results, "ko: a bold right before a particle (<b>서울시</b>는) keeps its text", got.kp === "서울시", String(got.kp));
        if (from === "ar" || from === "he") check(results, `${from}: RTL source: translated blocks get dir=auto`, got.lead === "auto", String(got.lead));
      } else {
        check(results, `${from}: emptied bold gets its words back, no text dropped or doubled`, s3.state === "translated" && whole && got.b.length > 0 && got.bIn === "mix"
          && got.a === orig.a, `whole ${whole}, a "${got.a}", b "${got.b}" (was "${orig.b}"), fallbacks ${s3.stats.fallbacks}`);
      }
      await restore(b.sw, t); await sleep(300);
      const after3 = await domSnapshot(pg);
      const dirs = await pg.evaluate(() => document.querySelectorAll("[dir]").length);
      check(results, `${from} (${mode}): restore exact`, after3.nodes === clean3.nodes && dirs === (from === "ar" || from === "he" ? 1 : 0),
        after3.nodes === clean3.nodes ? `${dirs} dir attributes` : diff(clean3.nodes, after3.nodes));
    }
    await pg.close();
  }
  await b.sw.evaluate(() => { self.__cjkMode = null; });

  /* ---------- perf-6: the background stops ---------- */
  await page.reload(); await page.waitForTimeout(300);
  tab = await tabIdOf(b.sw, page);
  await b.sw.evaluate(() => { self.__transport = 1; });
  await translate(b.sw, tab, "da", "en");
  const st6 = await waitState(b.sw, tab, "translated");
  check(results, "perf-6: one closed channel is retried, the page is translated", /rain/i.test(await text(page, "#h")) && st6.state === "translated", await text(page, "#h"));
  await b.sw.evaluate(() => { self.__transport = 1e9; });
  await page.evaluate(() => { const p = document.createElement("p"); p.id = "late"; p.textContent = "Senere kom der også torden over Aarhus."; document.body.append(p); });
  const st7 = await until(async () => { const s = await status(b.sw, tab); return s.state === "error" ? s : null; }, 8000);
  const chip7 = await contentEval(page, "__stTranslatorDebug.chipText()");
  check(results, "perf-6: background gone: translated text kept, plain-words error, Show original offered",
    st7 && /background stopped/.test(st7.lastError || "") && /rain/i.test(await text(page, "#h")) && /background stopped/.test(chip7 || "") && /Show original/.test(chip7 || ""),
    `${st7 && st7.lastError} | ${chip7}`);
  await b.sw.evaluate(() => { self.__transport = 0; });
  await translate(b.sw, tab, "da", "en"); // Translate again after the error starts over
  await waitState(b.sw, tab, "translated");
  check(results, "perf-6: Translate after the error works", /thunder/i.test(await text(page, "#late")), await text(page, "#late"));
  await restore(b.sw, tab); await sleep(300);

  /* ---------- ux-4: the selection bubble ---------- */
  await page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById("h"));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await b.sw.evaluate((t) => sendToTab(t, { type: "translateSelection", text: "" }, 0), tab);
  const bub = await until(async () => { const i = await contentEval(page, "__stTranslatorDebug.bubbleInfo()"); return i && i.lang === "en" && i.lang !== null && (await contentEval(page, "__stTranslatorDebug.bubbleText()")) !== "Translating…" ? i : null; }, 30000);
  const bubText = await contentEval(page, "__stTranslatorDebug.bubbleText()");
  check(results, "ux-4: bubble is a labelled dialog with focus inside, live result, named Close",
    bub && bub.role === "dialog" && bub.label && bub.focused && bub.live === "polite" && bub.closeLabel === "Close" && /rain/i.test(bubText), JSON.stringify(bub) + " " + bubText);
  await page.keyboard.press("Escape");
  check(results, "ux-4: Esc closes the bubble", (await contentEval(page, "__stTranslatorDebug.bubbleInfo()")) === null);
} catch (e) {
  check(results, "no exceptions", false, e.stack.split("\n").slice(0, 3).join(" "));
} finally {
  await mkdir(OUT, { recursive: true });
  await writeFile(`${OUT}/test-page-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await b.close();
  srv.close();
  process.exit(failed ? 1 : 0);
}

function diff(a, b) {
  const x = a.split("\n"), y = b.split("\n");
  return JSON.stringify(x.map((l, i) => (l !== y[i] ? [l, y[i]] : null)).filter(Boolean).slice(0, 4));
}
