// Fast checks without a browser: the engine-output parser (content.js) and the model-record rules (engine.js).
// usage: node unit.mjs
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let fails = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(want)}`}`);
};

// content.js is one closure; pull the pure functions out by name.
const src = readFileSync(new URL("../extension/content/content.js", import.meta.url), "utf8");
const grab = (name) => {
  const i = src.indexOf(`  function ${name}(`);
  let depth = 0;
  for (let k = src.indexOf("{", i); k < src.length; k++) {
    if (src[k] === "{") depth++;
    else if (src[k] === "}" && !--depth) return src.slice(i, k + 1);
  }
  throw new Error(`no ${name}`);
};
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const parseOut = new Function("ENT", `${grab("decode")}\n${grab("parseOut")}\n${grab("mergeDuplicates")}\nreturn parseOut;`)(ENT);
const keepEdges = new Function(`${grab("keepEdges")}\nreturn keepEdges;`)();

eq("parse: text and tags", parseOut('Read <span data-t="0">the <span data-t="1">full</span> article</span>.'),
  { kids: ["Read ", { id: 0, kids: ["the ", { id: 1, kids: ["full"] }, " article"] }, "."] });
eq("parse: entities, stray <", parseOut("a &lt; b &amp; c < d &#x2014; &#8364;"), { kids: ["a < b & c < d — €"] });
eq("parse: named entities from the table", parseOut("&quot;x&quot; &apos;y&#39; a&nbsp;b &gt;"), { kids: ['"x" \'y\' a\u00a0b >'] });
eq("parse: unknown and inherited names stay as written", parseOut("&constructor; &toString; &bogus;"), { kids: ["&constructor; &toString; &bogus;"] });
eq("parse: void and opaque", parseOut('x <img data-t="2"> y <br data-t="3"> <kbd data-t="4">F5</kbd>'),
  { kids: ["x ", { id: 2, kids: [] }, " y ", { id: 3, kids: [] }, " ", { id: 4, kids: ["F5"] }] });
eq("parse: tags without our id are dropped", parseOut("<b>bold</b> text"), { kids: ["bold text"] });
eq("merge: split tag with text between", parseOut('in <span data-t="0">the cookie</span> policy<span data-t="0">.</span> See'),
  { kids: ["in ", { id: 0, kids: ["the cookie policy."] }, " See"] });
eq("merge: split tag around another element is unwrapped", parseOut('<span data-t="0">a</span> <span data-t="1">b</span> <span data-t="0">c</span>'),
  { kids: [{ id: 0, kids: ["a"] }, " ", { id: 1, kids: ["b"] }, " c"] });
eq("edges: space after an element kept", keepEdges(" i appen", "in the app", true, false), " in the app");
eq("edges: space before an element kept", keepEdges("Læs ", "Read", false, true), "Read ");
eq("edges: no space added before punctuation after an element", keepEdges(" 기간 동안", ", and the city", true, false), ", and the city");
eq("edges: nothing added at the start of a block", keepEdges("Hej ", "Hello", false, false), "Hello");

// Unspaced scripts (C965): word counts and the emptied-tag mover. Constants come from content.js by name.
const constLine = (name) => { const m = new RegExp(`^  const ${name} = .*$`, "m").exec(src); if (!m) throw new Error(`no const ${name}`); return m[0]; };
const CONSTS = ["LETTER", "UNSPACED", "UNSPACED_G", "SEGMENTER", "CHARS_PER_WORD", "firstCh", "lastCh", "INTERACTIVE", "hasWords", "WORD"].map(constLine).join("\n");
const mk = (noSeg) => new Function(`${CONSTS.replace(/const SEGMENTER = .*/, noSeg ? "const SEGMENTER = null;" : "$&")}
${grab("words")}\n${grab("segWords")}\n${grab("repairEmptied")}\nreturn { words, segWords, repairEmptied, SEGMENTER };`)();
const U = mk(false), N = mk(true);
const JA = "東京都で大雨が降りました。気象庁は今夜も強い雨に注意するよう呼びかけています。";
const ZH = "北京市图书馆今天正式开放，市民可以免费借阅。";
const cjk = (t) => (t.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length;
eq("words: spaced scripts unchanged", [U.words("The weather is fine today."), U.words("서울에서 폭우가 내렸습니다."), U.words("الطقس جميل اليوم"), U.words("מזג האוויר נאה היום")], [5, 3, 3, 4]);
const wj = U.words(JA), wz = U.words(ZH);
eq("words: Japanese/Chinese by segments, 1.2-3 characters per word (was 1-2 'words')",
  [cjk(JA) / wj >= 1.2 && cjk(JA) / wj <= 3, cjk(ZH) / wz >= 1.2 && cjk(ZH) / wz <= 3, wj > 10, wz > 8], [true, true, true, true]);
eq("words: tags of HTML mode not counted", U.words('東京都で<span data-t="0">大雨</span>が降りました。'), U.words("東京都で大雨が降りました。"));
eq("words: without Intl.Segmenter, two characters per word (+ other words)", [N.words("東京都で大雨"), N.words("Safari で大雨"), N.words("one two")], [3, 3, 2]);
eq("segWords: head and tail stop at punctuation, always a slice", [U.segWords("大雨が降りました。明日", 2, false), U.segWords("東京都で大雨", 2, true), U.segWords("。東京", 2, false), N.segWords("大雨", 2, false)],
  ["大雨が", "で大雨", "", ""]);
// repairEmptied on a parsed tree: the bold <b id=0> came back empty.
const node = (text, name = "b") => ({ textContent: text, localName: name, querySelector: () => null });
const flat = (kids) => kids.map((k) => (typeof k === "string" ? k : flat(k.kids))).join("");
const repair = (impl, boldText, kids, name) => {
  const n0 = node(boldText, name);
  const job = { ids: [n0], kindOf: new Map([[n0, "inline"]]) };
  const before = flat(kids);
  impl.repairEmptied(job, kids);
  return { bold: kids.find((k) => typeof k !== "string").kids.join(""), same: flat(kids) === before };
};
eq("mover: ja→en, English words move in, by the Japanese word count", repair(U, "大雨", ["Tokyo had ", { id: 0, kids: [] }, "heavy rain today."]), { bold: "heavy rain", same: true });
eq("mover: en→ja, word segments after the tag move in", repair(U, "heavy rain", ["東京で", { id: 0, kids: [] }, "大雨が降りました。"]), { bold: "大雨が降り", same: true }); // n = 2 words + 1
eq("mover: en→zh, segments before the tag when only punctuation follows", repair(U, "the library", ["今天开放了北京市图书馆", { id: 0, kids: [] }, "。"]), { bold: "北京市图书馆", same: true });
eq("mover: en→ja, text starting with Latin letters and digits takes the segment path", repair(U, "the new phone", ["", { id: 0, kids: [] }, "iPhone15が発売されました。"]), { bold: "iPhone15が発売さ", same: true }); // n = 3 + 1 segments
eq("mover: en→ja with a space after the tag", repair(U, "rain", ["東京で", { id: 0, kids: [] }, " 大雨が降りました。"]).same, true);
eq("mover: without Intl.Segmenter nothing moves in unspaced text", repair(N, "heavy rain", ["東京で", { id: 0, kids: [] }, "大雨が降りました。"]), { bold: "", same: true });
eq("mover: ko, spaced words move in", repair(U, "폭우", ["서울에 ", { id: 0, kids: [] }, "폭우가 내렸습니다."]), { bold: "폭우가 내렸습니다", same: true }); // n = 1 + 1, as for Danish
eq("mover: ar/he, spaced words move in", [repair(U, "المطر", ["هطل ", { id: 0, kids: [] }, "المطر الغزير اليوم."]), repair(U, "גשם", ["ירד ", { id: 0, kids: [] }, "גשם כבד היום."])],
  [{ bold: "المطر الغزير", same: true }, { bold: "גשם כבד", same: true }]);
eq("mover: a link is never filled (left to the fallback)", repair(U, "大雨", ["東京で", { id: 0, kids: [] }, "大雨が降りました。"], "a"), { bold: "", same: true });

const { compareVersions, recordAllowed } = require("../extension/engine/engine.js");
eq("versions: 3.0a1 < 3.0 < 3.1", ["3.1", "3.0", "3.0a1"].sort(compareVersions), ["3.0a1", "3.0", "3.1"]);
eq("records: release desktop filters", ["", "env.appinfo.OS != 'Android'", "env.appinfo.OS == 'Android'", "env.channel == 'default' || env.channel == 'nightly'"]
  .map((f) => recordAllowed({ filter_expression: f })), [true, true, false, false]);

console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
