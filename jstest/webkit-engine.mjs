// The engine (Mozilla's WASM + Firefox's glue + our engine.js) in WebKit — Safari's engine family — and, for
// comparison, Chromium, both as a plain page running engine/worker.js (through fixtures/heap-worker.js, which adds the
// WASM heap size after each call), then the 4-model rotation (perf-1) with the heap bound (perf-3: <= 400 MB, <= 2
// models in an instance), which the extension test checks in Chromium's service worker only. Models are downloaded from Mozilla's CDN
// (WebKit sends a Safari user agent, which the CDN accepts; Chromium's is refused, so it gets the local cache).
// usage: ./run.sh webkit-engine.mjs [--no-chromium]   Exit code 0 = all passed; results also in out/webkit-engine.json.
// WebKit: Playwright's own build on macOS and on Linux with the libraries installed; webkit-run.sh on Linux without
// root (libraries unpacked into .libs by setup.sh). See launchWebKit in lib.mjs.
import { chromium } from "playwright";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { serveFixtures, launchWebKit, routeChain, routeModels, check, HERE, OUT } from "./lib.mjs";
import { join } from "node:path";

const srv = await serveFixtures();
const html = await readFile(join(HERE, "fixtures", "lang-artikel.html"), "utf8");
const paras = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()).slice(0, 12);
const DANISH = /\b(og|ikke|på|af|til|det|som|med|har|vil)\b/i; // common Danish words that English output must not keep
const ENGLISH = /\b(the|and|of|to|in|is|will|with)\b/i;
const results = [];
const runs = {};
const hosts = [["webkit", () => launchWebKit()]];
if (!process.argv.includes("--no-chromium")) hosts.push(["chromium", () => chromium.launch()]);
for (const [name, launch] of hosts) {
  let browser;
  try {
    browser = await launch();
    const ctx = await browser.newContext();
    await routeChain(ctx); // a plain page has no host permission for the chain host (see lib.mjs)
    if (name === "chromium") await routeModels(ctx);
    const page = await ctx.newPage();
    page.on("console", (m) => { if (m.type() === "error") console.log(`${name} console:`, m.text()); });
    await page.goto(srv.url + "engine.html");
    const ua = await page.evaluate(() => navigator.userAgent);
    const r = await page.evaluate((t) => window.runEngine(t), paras);
    runs[name] = { ua, ...r };
    console.log(`${name}: ready ${r.readyMs} ms, detect ${r.detect.lang} ${r.detect.confidence.toFixed(2)} (${r.detectMs} ms incl. load), prepare ${r.prepareMs} ms (download+unpack+load), ${r.words} words in ${r.runsMs.join("/")} ms = ${r.wps} words/s`);
    check(results, `${name}: detects Danish`, r.detect.lang === "da", `${r.detect.lang} ${r.detect.confidence.toFixed(2)}`);
    check(results, `${name}: plain text comes out in English`, ENGLISH.test(r.sample) && !DANISH.test(r.sample) && r.sample.length > 20, r.sample);
    const spans = [0, 1].map((i) => new RegExp(`<span data-t="${i}">([^<]+)</span>`).exec(r.html));
    check(results, `${name}: HTML mode keeps <span data-t> 0 and 1 with English text inside, the <kbd> kept`,
      spans.every((m) => m && m[1].trim() && !DANISH.test(m[1])) && /<kbd data-t="2">F5<\/kbd>/.test(r.html) && !/hele artiklen|vejret/.test(r.html), r.html);
    check(results, `${name}: speed measured`, r.wps > 0 && r.runsMs.length === 3, `${r.wps} words/s`);
    const maxMB = Math.max(...r.heap.map((h) => h.mb));
    console.log(`${name}: heap after each call (MB): ${r.heap.map((h) => `${h.after} ${h.mb}`).join(", ")}`);
    check(results, `${name}: heap reported after each call, one model pair, <= 400 MB`, r.heap.length === 6 && r.heap.slice(1).every((h) => h.mb > 0 && h.models === 1) && maxMB <= 400,
      `max ${maxMB} MB`);
    const rpage = await ctx.newPage();
    await rpage.goto(srv.url + "engine-rotate.html");
    await rpage.evaluate(() => window.download());
    const rot = await rpage.evaluate(() => window.runRotate());
    runs[name].rotate = rot;
    console.log(`${name}: rotation heap (MB) ${rot.heapMB.join(" ")}; ${rot.instances} instances`);
    check(results, `${name}: perf-1: 4-model rotation, 40 calls, 0 errors`, rot.errors.length === 0, rot.errors.slice(0, 3).join(" | ") || rot.samples.join(" · "));
    check(results, `${name}: perf-3: heap per instance bounded (<= 400 MB, <= 2 models)`, rot.maxHeapMB <= 400 && rot.maxModels <= 2 && rot.heapMB.length === 40,
      `max ${rot.maxHeapMB} MB, ${rot.maxModels} models`);
  } catch (e) {
    runs[name] = { error: e.message };
    check(results, `${name}: engine ran`, false, e.message.split("\n")[0]);
  } finally {
    if (browser) await browser.close();
  }
}
await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, "webkit-engine.json"), JSON.stringify({ when: new Date().toISOString(), runs, results }, null, 2));
srv.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
