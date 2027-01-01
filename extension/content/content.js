/* Page translation, the selection bubble and the small status note. Runs in every frame (all_frames).
 *
 * How a page is translated
 *  1. Collect "units": runs of text and inline elements (links, bold …) inside a block element. Each unit is one
 *     message for the engine; a unit with markup is sent in Bergamot's HTML mode with every inline element replaced
 *     by <span data-t="N"> (opaque bits such as <code> or <img> by <kbd>/<img data-t="N">), so the engine keeps
 *     them in place. The engine's output is parsed by our own small parser: no innerHTML, nothing from the engine is
 *     ever turned into markup.
 *  2. Units are sorted by position: the visible screen first (top to bottom), then below, then above, then hidden.
 *  3. Results are applied *in place*: existing text nodes get new text, elements stay where they are (they are only
 *     moved when the translation reorders them and none of them holds state). Event listeners, framework
 *     references, iframes and videos are untouched.
 *  4. Every change is recorded, so "Show original" puts back the exact text nodes, values and order (and <html lang>,
 *     dir="auto" for right-to-left targets and sources). A reorder the page has since changed is left as the page has it.
 *  5. A MutationObserver translates text and attributes the page adds or changes later (infinite scroll,
 *     single-page apps); a page that keeps putting its own text back is left alone after a few rounds.
 *  6. One item the engine fails on fails only itself; a background that stopped is retried once.
 */
(() => {
  "use strict";
  if (globalThis.__stTranslatorLoaded) return;
  globalThis.__stTranslatorLoaded = true;

  const IS_TOP = (() => { try { return window.top === window; } catch { return false; } })();
  const TEXT = 3, ELEM = 1, COMMENT = 8;
  const LETTER = /\p{L}/u;
  // Scripts written without spaces between words (Chinese, Japanese, Thai, Lao, Khmer, Burmese): word counts and the
  // emptied-tag mover go by word segments there (Intl.Segmenter), not by runs between spaces. Korean, Arabic and
  // Hebrew put spaces between words and take the normal path.
  const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u30fc]/u;
  const UNSPACED_G = new RegExp(UNSPACED.source, "gu");
  const HANGUL = /\p{Script=Hangul}/u;
  const SEGMENTER = typeof Intl === "object" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
  const CHARS_PER_WORD = 2; // without Intl.Segmenter: about two Chinese or Japanese characters per word
  const firstCh = (s) => (/^./su.exec(s) || [""])[0];
  const lastCh = (s) => (/.$/su.exec(s) || [""])[0];
  const WS = /[ \t\n\r\f]+/g; // HTML whitespace; keeps U+00A0
  const ATTRS = ["title", "alt", "placeholder", "aria-label"];

  // Content never translated (kept as is). Inline ones stay in the sentence as placeholders.
  const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "code", "pre", "kbd", "samp", "var", "textarea",
    "input", "select", "option", "optgroup", "datalist", "svg", "math", "canvas", "video", "audio", "iframe", "frame",
    "frameset", "object", "embed", "img", "picture", "source", "track", "map", "area", "head", "meta", "link", "base",
    "title", "br", "wbr", "hr", "slot", "param", "ruby", "safari-translator-ui"]);
  const INLINE_TAGS = new Set(["a", "abbr", "acronym", "b", "bdi", "bdo", "big", "cite", "data", "del", "dfn", "em",
    "font", "i", "ins", "label", "mark", "nobr", "q", "s", "small", "span", "strike", "strong", "sub", "sup", "time",
    "tt", "u", "output"]);
  // Moving these would reload/pause/reset them; a unit holding one is never reordered.
  const STATEFUL = new Set(["iframe", "frame", "video", "audio", "object", "embed", "canvas", "input", "select",
    "textarea", "button"]);

  /* ---------------- state ---------------- */
  const S = {
    active: false, from: null, to: null, gen: 0,
    queue: [], inflight: 0, applied: [], // jobs applied, in order (restored in reverse)
    detected: null, chipOk: true, observing: false,
    stats: null, firstScreen: null,
  };
  const ours = new WeakMap(); // text node -> value we put there
  const origOf = new WeakMap(); // text node -> the page's own value we translated (to tell a revert from new text)
  const pending = new WeakSet(); // text nodes waiting for a translation
  const oursAttr = new WeakMap(); // element -> { attr: value we set }
  // Block container (or element, for attributes) -> times the page put back text we translated. A page that keeps
  // doing it is left alone after MAX_RETRIES, so we don't loop with it. Reset on every start and restore.
  let retries = new WeakMap();
  const MAX_RETRIES = 5;
  let dirDone = new WeakSet(); // block parents we gave dir="auto" (RTL targets or sources)

  /* ---------------- classification ---------------- */
  let kinds = new WeakMap(); // reset for each pass (styles and DOM change)

  function isSkipped(el) {
    if (SKIP_TAGS.has(el.localName)) return true;
    if (el.getAttribute("translate") === "no") return true;
    if (el.classList && el.classList.contains("notranslate")) return true;
    const ce = el.getAttribute("contenteditable");
    if (ce !== null && ce !== "false") return true;
    if (S.to && el !== document.documentElement && el.hasAttribute("lang") && normLang(el.getAttribute("lang")) === S.to) return true;
    return false;
  }

  /** "inline" (pure inline: translate inside, keep in the sentence), "opaque" (inline, kept as is), "ignore"
   *  (invisible, stays where it is), "block" (own units inside), "skip" (block, never translated). */
  function kind(el) {
    let k = kinds.get(el);
    if (k) return k;
    k = computeKind(el);
    kinds.set(el, k);
    return k;
  }

  function computeKind(el) {
    const name = el.localName;
    let d;
    try { d = getComputedStyle(el).display; } catch { d = ""; }
    if (isSkipped(el)) {
      if (d === "none" && name !== "br" && name !== "wbr") return "ignore";
      return d.startsWith("inline") || name === "br" || name === "wbr" || name === "img" || name === "ruby" ? "opaque" : "skip";
    }
    if (d === "none" || d === "") d = INLINE_TAGS.has(name) ? "inline" : "block";
    if (!d.startsWith("inline")) return "block";
    if (el.shadowRoot) return "opaque";
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      const ck = kind(c);
      if (ck === "block" || ck === "skip") return "block";
    }
    return "inline";
  }

  function hasLetters(nodes) {
    for (const n of nodes) {
      if (n.nodeType === TEXT) { if (LETTER.test(n.nodeValue)) return true; }
      else if (n.nodeType === ELEM && kind(n) === "inline" && hasLetters(n.childNodes)) return true;
    }
    return false;
  }

  /* ---------------- collecting units ---------------- */
  function collect(root, out) {
    let run = [];
    const flush = () => { if (run.length) { makeUnit(root, run, out); run = []; } };
    for (let c = root.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === TEXT || c.nodeType === COMMENT) run.push(c);
      else if (c.nodeType === ELEM) {
        const k = kind(c);
        if (k === "inline" || k === "opaque" || k === "ignore") run.push(c);
        else { flush(); if (k === "block") collect(c, out); }
      }
    }
    flush();
  }

  function trimmable(n) {
    return n.nodeType === COMMENT || (n.nodeType === TEXT && !n.nodeValue.trim()) || (n.nodeType === ELEM && kinds.get(n) === "ignore");
  }

  function makeUnit(parent, run, out) {
    let a = 0, b = run.length - 1;
    while (a <= b && trimmable(run[a])) a++;
    while (b >= a && trimmable(run[b])) b--;
    if (a > b) return;
    const nodes = run.slice(a, b + 1);
    if (!hasLetters(nodes)) return;
    out.push({ kind: "unit", parent, nodes });
  }

  // Where attributes are left alone: inside an editor, code, or text marked as not to translate / already in the
  // target language. (img, input, picture … are skipped for text but their alt/placeholder are translated.)
  const ATTR_SKIP_TAGS = new Set(["pre", "code", "kbd", "samp", "var", "textarea", "svg", "math", "template", "script", "style", "noscript"]);
  function attrSkipped(el) {
    for (let e = el; e && e.nodeType === ELEM; e = e.parentNode) {
      if (ATTR_SKIP_TAGS.has(e.localName) && e !== el) return true;
      if (e === el && ATTR_SKIP_TAGS.has(e.localName) && e.localName !== "textarea") return true;
      if (e.localName === "safari-translator-ui" || e.getAttribute("translate") === "no") return true;
      if (e.classList && e.classList.contains("notranslate")) return true;
      const ce = e.getAttribute("contenteditable");
      if (ce !== null && ce !== "false") return true;
      if (S.to && e !== document.documentElement && e.hasAttribute("lang") && normLang(e.getAttribute("lang")) === S.to) return true;
    }
    return document.designMode === "on";
  }

  /** Attribute jobs (title, alt, placeholder, aria-label) inside root (or on root only, deep: false). */
  function collectAttrs(root, out, { deep = true } = {}) {
    const els = deep && root.querySelectorAll ? root.querySelectorAll(ATTRS.map((a) => `[${a}]`).join(",")) : [];
    const list = root.nodeType === ELEM && ATTRS.some((a) => root.hasAttribute(a)) ? [root, ...els] : els;
    for (const el of list) {
      if (attrSkipped(el)) continue;
      for (const name of ATTRS) {
        const v = el.getAttribute(name);
        if (!v || v.length > 500 || !LETTER.test(v) || /^(https?:|www\.|\/)/.test(v)) continue;
        const mine = oursAttr.get(el);
        if (mine && mine[name] === v) continue;
        out.push({ kind: "attr", el, name, source: v.replace(WS, " ").trim() });
      }
    }
  }

  /* ---------------- serialising a unit ---------------- */
  // C0 controls other than whitespace (U+0000 aborts the engine in HTML mode) and DEL never reach the engine.
  const CTRL = /[\u0000-\u0008\u000B\u000E-\u001F\u007F]/g;
  const clean = (s) => s.replace(CTRL, "");
  const esc = (s) => clean(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const INTERACTIVE = new Set(["a", "button", "label"]);
  const ENDS_LETTER = /\p{L}$/u, STARTS_LETTER = /^\p{L}/u;

  // Text of an opaque inline element as context for the engine (a ruby's base text, without the reading).
  function opaqueText(n) {
    if (n.localName !== "ruby") return n.textContent;
    let s = "";
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === TEXT) s += c.nodeValue;
      else if (c.nodeType === ELEM && c.localName !== "rt" && c.localName !== "rp") s += opaqueText(c);
    }
    return s;
  }

  /** An inline element inside a word (a drop cap "<span>D</span>anmarks", "<mark>regn</mark>vejr"): sent as plain
   *  text, as part of the word, since a tag in the middle of a word comes back in the wrong place. Only plain
   *  formatting with text inside (no links, buttons, nested elements). */
  function gluedIn(list, i) {
    const n = list[i];
    if (INTERACTIVE.has(n.localName) || n.localName.includes("-") || n.shadowRoot || !n.firstChild) return false;
    for (let c = n.firstChild; c; c = c.nextSibling) if (c.nodeType !== TEXT) return false;
    const t = n.textContent;
    if (!t.trim()) return false;
    const prev = list[i - 1], next = list[i + 1];
    // Between two letters of an unspaced script (Chinese, Japanese) a tag is not inside a word: there are no spaces
    // to tell, so it stays a normal inline element and keeps its formatting. Korean particles attach to the word
    // before them ("<b>서울시</b>는"): the tag sits at the end of the noun, not inside it, so Hangul counts as a boundary.
    const spaced = (a, b) => !UNSPACED.test(a) && !UNSPACED.test(b) && !HANGUL.test(a) && !HANGUL.test(b);
    return (!!next && next.nodeType === TEXT && ENDS_LETTER.test(t) && STARTS_LETTER.test(next.nodeValue) && spaced(lastCh(t), firstCh(next.nodeValue)))
      || (!!prev && prev.nodeType === TEXT && ENDS_LETTER.test(prev.nodeValue) && STARTS_LETTER.test(t) && spaced(lastCh(prev.nodeValue), firstCh(t)));
  }

  function prepareUnit(job) {
    const pre = (() => { try { return /^(pre|break-spaces)/.test(getComputedStyle(job.parent).whiteSpace); } catch { return false; } })();
    job.pre = pre;
    const norm = (s) => clean(pre ? s : s.replace(WS, " "));
    job.check = []; // [node, value] for every text node, to see if the page changed it before we apply
    const nodes = job.nodes;
    if (nodes.length === 1 && nodes[0].nodeType === TEXT) {
      job.mode = "text";
      job.source = norm(nodes[0].nodeValue);
      job.check.push([nodes[0], nodes[0].nodeValue]);
      job.html = false;
      return;
    }
    job.mode = "html";
    job.html = true;
    job.kindOf = new Map(); // node -> kind when sent (the shared cache is reset by later passes)
    const ids = [];
    const parentOf = [];
    job.levels = []; // { el (null = top), children: [...] }
    const ser = (list, pid) => {
      let s = "";
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (n.nodeType === TEXT) { s += esc(norm(n.nodeValue)); job.check.push([n, n.nodeValue]); continue; }
        if (n.nodeType !== ELEM) continue;
        const k = kind(n);
        if (k === "inline" && gluedIn(list, i)) {
          job.kindOf.set(n, "glued");
          for (let c = n.firstChild; c; c = c.nextSibling) { s += esc(norm(c.nodeValue)); job.check.push([c, c.nodeValue]); }
          continue;
        }
        job.kindOf.set(n, k);
        if (k === "ignore") continue;
        const id = ids.push(n) - 1;
        parentOf[id] = pid;
        if (k === "opaque") {
          const name = n.localName;
          if (name === "br" || name === "wbr") s += `<${name} data-t="${id}">`;
          else if (n.textContent.trim()) s += `<kbd data-t="${id}">${esc(opaqueText(n).replace(WS, " ").slice(0, 200))}</kbd>`;
          else s += `<img data-t="${id}">`;
        } else {
          const children = Array.from(n.childNodes);
          job.levels.push({ el: n, id, children });
          s += `<span data-t="${id}">${ser(children, id)}</span>`;
        }
      }
      return s;
    };
    job.source = ser(nodes, -1);
    job.ids = ids;
    job.parentOf = parentOf;
  }

  /* ---------------- parsing the engine's HTML (our own tags only) ---------------- */
  const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
  function decode(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
      if (e[0] === "#") {
        const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(cp); } catch { return m; }
      }
      const k = e.toLowerCase();
      return Object.hasOwn(ENT, k) ? ENT[k] : m;
    });
  }

  /** -> { kids: [ "text" | { id, kids } ] } */
  function parseOut(html) {
    const root = { kids: [] };
    const stack = [root];
    const re = /<(\/?)([a-zA-Z]+)([^<>]*)>|([^<]+)|(<)/g;
    let m;
    const addText = (t) => {
      const kids = stack[stack.length - 1].kids;
      if (typeof kids[kids.length - 1] === "string") kids[kids.length - 1] += t; else kids.push(t);
    };
    while ((m = re.exec(html))) {
      if (m[4] != null) { addText(decode(m[4])); continue; }
      if (m[5] != null) { addText("<"); continue; }
      const closing = m[1] === "/", tag = m[2].toLowerCase();
      if (closing) {
        if ((tag === "span" || tag === "kbd") && stack.length > 1) stack.pop();
        continue;
      }
      const idm = /data-t="(\d+)"/.exec(m[3]);
      if (!idm) continue;
      const node = { id: +idm[1], kids: [] };
      stack[stack.length - 1].kids.push(node);
      if (tag === "span" || tag === "kbd") stack.push(node);
    }
    mergeDuplicates(root.kids);
    return root;
  }

  // Bergamot sometimes splits one tag in two when the words it covered end up apart:
  //   "in <span data-t="0">the cookie</span> policy<span data-t="0">.</span>"
  // Pieces of the same element on one level become one element again when only text lies between them
  // ("<span>the cookie policy.</span>"); otherwise the later pieces are unwrapped into plain text.
  function mergeDuplicates(kids) {
    for (const k of kids) if (typeof k !== "string") mergeDuplicates(k.kids);
    const seen = new Map();
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (typeof k === "string") continue;
      if (!seen.has(k.id)) { seen.set(k.id, i); continue; }
      const first = seen.get(k.id);
      const between = kids.slice(first + 1, i);
      if (between.every((x) => typeof x === "string" || x.id === k.id)) {
        const merged = { id: k.id, kids: [] };
        for (const x of kids.slice(first, i + 1)) merged.kids.push(...(typeof x === "string" ? [x] : x.kids));
        kids.splice(first, i - first + 1, merged);
        i = first;
      } else {
        kids.splice(i, 1, ...k.kids);
        i--;
      }
    }
    // join neighbouring strings
    for (let i = kids.length - 1; i > 0; i--) {
      if (typeof kids[i] === "string" && typeof kids[i - 1] === "string") { kids[i - 1] += kids[i]; kids.splice(i, 1); }
    }
    for (const k of kids) if (typeof k !== "string") {
      for (let i = k.kids.length - 1; i > 0; i--) {
        if (typeof k.kids[i] === "string" && typeof k.kids[i - 1] === "string") { k.kids[i - 1] += k.kids[i]; k.kids.splice(i, 1); }
      }
    }
  }

  /* ---------------- applying ---------------- */
  function stillValid(job) {
    if (job.kind === "attr") return job.el.isConnected && job.el.getAttribute(job.name) != null;
    if (job.kind === "title") return true;
    if (!job.parent.isConnected) return false;
    for (let i = 0; i < job.nodes.length; i++) {
      if (job.nodes[i].parentNode !== job.parent) return false;
      if (i && job.nodes[i - 1].nextSibling !== job.nodes[i]) return false;
    }
    for (const [n, v] of job.check) if (n.nodeValue !== v) return false;
    if (job.levels) for (const lv of job.levels) {
      const cur = lv.el.childNodes;
      if (cur.length !== lv.children.length) return false;
      for (let i = 0; i < cur.length; i++) if (cur[i] !== lv.children[i]) return false;
    }
    return true;
  }

  function setText(job, node, value) {
    const rec = job.changes.texts.get(node);
    if (rec) rec.set = value; else { job.changes.texts.set(node, { orig: node.nodeValue, set: value }); origOf.set(node, node.nodeValue); }
    if (node.nodeValue !== value) node.nodeValue = value;
    ours.set(node, value);
  }

  function newText(job, value) {
    const t = document.createTextNode(value);
    job.changes.created.push(t);
    ours.set(t, value);
    return t;
  }

  /** Returns true when applied, "fallback" when the unit must be translated text node by text node. */
  function applyUnit(job, out) {
    job.changes = { texts: new Map(), created: [], reordered: [] };
    if (job.mode === "text" || job.mode === "nodes") {
      if (job.mode === "text") setText(job, job.nodes[0], out);
      else job.textNodes.forEach((n, i) => setText(job, n, keepCase(n.nodeValue, out[i])));
      return true;
    }
    const tree = parseOut(out);
    // Check the structure: every id once, under its original parent.
    const seen = new Set();
    let ok = true;
    const walk = (kids, pid) => {
      for (const k of kids) {
        if (typeof k === "string") continue;
        if (k.id >= job.ids.length || seen.has(k.id) || job.parentOf[k.id] !== pid) { ok = false; return; }
        seen.add(k.id);
        if (job.kindOf.get(job.ids[k.id]) !== "opaque") walk(k.kids, k.id);
      }
    };
    walk(tree.kids, -1);
    if (!ok || seen.size !== job.ids.length) return "fallback";
    // The engine sometimes empties an element that had words ("about <b></b>the weather."). Move the next words
    // back into it (b, em, span …). If that is not possible, plain formatting may stay empty (the sentence stays
    // whole), but a link, button or label would vanish: then translate this unit text node by text node instead.
    repairEmptied(job, tree.kids);
    const interactive = (n) => INTERACTIVE.has(n.localName) || !!(n.querySelector && n.querySelector("a,button,label"));
    const emptied = (kids) => kids.some((k) => typeof k !== "string" && job.kindOf.get(job.ids[k.id]) === "inline"
      && LETTER.test(job.ids[k.id].textContent) && ((!hasWords(k.kids) && interactive(job.ids[k.id])) || emptied(k.kids)));
    if (emptied(tree.kids)) return "fallback";
    // Top level, then each inline element.
    const levels = [{ el: null, id: -1, children: job.nodes, items: tree.kids }];
    const itemsById = new Map();
    const index = (kids) => { for (const k of kids) if (typeof k !== "string") { itemsById.set(k.id, k); index(k.kids); } };
    index(tree.kids);
    for (const lv of job.levels) levels.push({ ...lv, items: itemsById.get(lv.id).kids });
    // Decide first (no partial changes), then change.
    const plans = [];
    for (const lv of levels) {
      const origIds = lv.children.filter((n) => isBound(job, n)).map((n) => job.ids.indexOf(n));
      const newIds = lv.items.filter((k) => typeof k !== "string").map((k) => k.id);
      const same = origIds.length === newIds.length && origIds.every((id, i) => id === newIds[i]);
      if (!same) {
        const blocked = lv.children.some((n) => n.nodeType === COMMENT || (n.nodeType === ELEM &&
          (job.kindOf.get(n) === "ignore" || job.kindOf.get(n) === "glued" || STATEFUL.has(n.localName) || n.localName.includes("-") || n.shadowRoot ||
           (n.querySelector && n.querySelector("iframe,video,audio,object,embed,canvas,input,select,textarea")))));
        if (blocked) return "fallback";
      }
      plans.push({ lv, same });
    }
    for (const { lv, same } of plans) (same ? applyInPlace : applyReorder)(job, lv);
    return true;
  }

  // Same element order: only text changes. Text between two elements goes into the first original text node of
  // that gap (others are emptied but stay, so frameworks holding them keep working).
  function applyInPlace(job, lv) {
    const P = lv.el || job.parent;
    const gapsOrig = [[]];
    const bounds = [];
    const inGlued = new Set();
    for (const n of lv.children) {
      if (isBound(job, n)) { bounds.push(n); gapsOrig.push([]); }
      else if (n.nodeType === TEXT) gapsOrig[gapsOrig.length - 1].push(n);
      else if (n.nodeType === ELEM && job.kindOf.get(n) === "glued") {
        for (let c = n.firstChild; c; c = c.nextSibling) { gapsOrig[gapsOrig.length - 1].push(c); inGlued.add(c); }
      }
    }
    const gapsNew = [""];
    for (const k of lv.items) {
      if (typeof k === "string") gapsNew[gapsNew.length - 1] += k; else gapsNew.push("");
    }
    const after = lv.el ? null : job.nodes[job.nodes.length - 1].nextSibling;
    for (let g = 0; g < gapsOrig.length; g++) {
      const olds = gapsOrig[g];
      let text = keepEdges(olds.map((n) => n.nodeValue).join(""), gapsNew[g] || "", g > 0, g < bounds.length);
      if (olds.length) {
        // The gap's text goes into its first own text node; formatting inside a word (glued) is emptied, except a
        // drop cap at the start, which keeps as many letters as it had ("<span>D</span>enmark's").
        let main = olds.find((n) => !inGlued.has(n)) || olds[0];
        const lead = olds[0];
        if (inGlued.has(lead) && main !== lead) {
          const L = lead.nodeValue.length, head = text.slice(0, L);
          if (L <= 3 && head.length === L && [...head].every((ch) => LETTER.test(ch))) { setText(job, lead, head); text = text.slice(L); }
          else setText(job, lead, "");
        }
        setText(job, main, text);
        for (const n of olds) if (n !== main && n !== lead) setText(job, n, "");
      } else if (text.trim()) { // no new whitespace-only nodes between inline-blocks (layout shift)
        const ref = g < bounds.length ? bounds[g] : (lv.el ? null : after);
        P.insertBefore(newText(job, text), ref && ref.parentNode === P ? ref : null);
      }
    }
  }

  // Elements that stay as placeholders (bounds between text gaps) at a level.
  function isBound(job, n) {
    if (n.nodeType !== ELEM) return false;
    const k = job.kindOf.get(n);
    return k !== "ignore" && k !== "glued";
  }

  const hasWords = (kids) => kids.some((k) => (typeof k === "string" ? LETTER.test(k) : hasWords(k.kids)));
  const WORD = /^[^\s.,;:!?…"“”«»()[\]]+/u;

  /** Puts the words that landed next to an emptied plain-formatting element back inside it (in the parsed tree). */
  function repairEmptied(job, kids) {
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (typeof k === "string") continue;
      const node = job.ids[k.id];
      if (job.kindOf.get(node) !== "inline") continue;
      if (hasWords(k.kids) || !LETTER.test(node.textContent)) { repairEmptied(job, k.kids); continue; }
      if (INTERACTIVE.has(node.localName) || node.querySelector("a,button,label") || k.kids.some((x) => typeof x !== "string")) continue;
      const n = Math.max(1, words(node.textContent)) + 1; // "vejret" -> "the weather"
      const next = kids[i + 1], prev = kids[i - 1];
      if (typeof next === "string" && WORD.test(next.trimStart()) && LETTER.test(next)) {
        const ws = /^\s*/.exec(next)[0];
        let rest = next.slice(ws.length), take = "";
        // Unspaced when the first run before a space has Chinese or Japanese in it ("大雨が…", also "iPhone15が…").
        if (UNSPACED.test(rest.split(/\s/, 1)[0])) { take = segWords(rest, n, false); rest = rest.slice(take.length); }
        else for (let w = 0; w < n; w++) {
          const m = WORD.exec(rest);
          if (!m) break;
          take += m[0]; rest = rest.slice(m[0].length);
          const sp = /^\s+/.exec(rest);
          if (w < n - 1 && sp && WORD.test(rest.slice(sp[0].length))) { take += sp[0]; rest = rest.slice(sp[0].length); } else break;
        }
        if (!LETTER.test(take)) continue;
        k.kids = [take];
        kids[i + 1] = rest;
        if (ws) { if (typeof prev === "string") kids[i - 1] = prev + ws; else { kids.splice(i, 0, ws); i++; } }
      } else if (typeof prev === "string" && LETTER.test(prev)) {
        const trail = /\s*$/.exec(prev)[0], body = prev.slice(0, prev.length - trail.length);
        let m;
        if (UNSPACED.test(body.split(/\s/).pop())) {
          const take = segWords(body, n, true);
          m = take ? Object.assign([take + trail, take, trail], { index: body.length - take.length }) : null;
        } else m = new RegExp(`(${WORD.source.slice(1)}(?:\\s+${WORD.source.slice(1)}){0,${n - 1}})(\\s*)$`, "u").exec(prev);
        if (!m || !LETTER.test(m[1])) continue;
        k.kids = [m[1]];
        kids[i - 1] = prev.slice(0, m.index);
        if (m[2]) { if (typeof next === "string") kids[i + 1] = m[2] + next; else kids.splice(i + 1, 0, m[2]); }
      }
    }
  }

  /** Up to n word segments at the start (or the end) of unspaced text, stopping at punctuation or a space; always a
   *  slice of s, so moving it neither drops nor repeats text. Without Intl.Segmenter: "" (nothing moves; a link or
   *  button left empty then falls back to text-node translation, plain formatting stays empty). */
  function segWords(s, n, fromEnd) {
    if (!SEGMENTER) return "";
    const segs = Array.from(SEGMENTER.segment(s), (g) => g);
    if (fromEnd) segs.reverse();
    let len = 0, count = 0;
    for (const g of segs) {
      if (!g.isWordLike || count >= n) break;
      len += g.segment.length; count++;
    }
    return fromEnd ? s.slice(s.length - len) : s.slice(0, len);
  }

  // Per-text-node translation capitalises every piece ("Read <a>The whole article</a>"): keep the source's lower case.
  function keepCase(src, out) {
    const s = /\p{L}/u.exec(src), o = /\p{L}/u.exec(out || "");
    if (!s || !o) return out;
    const lower = s[0] !== s[0].toUpperCase() && s[0] === s[0].toLowerCase();
    if (!lower || o[0] === o[0].toLowerCase()) return out;
    const word = out.slice(o.index);
    if (S.to === "de" || S.to === "lb" || /^\p{Lu}{2}/u.test(word) || /^I\b/.test(word)) return out; // nouns, acronyms, "I"
    return out.slice(0, o.index) + o[0].toLowerCase() + out.slice(o.index + 1);
  }

  // The engine sometimes drops the space next to a tag ("<code>x</code>in the app"). Keep the original gap's
  // leading/trailing space where it touches an element, so words don't run into links, code or images.
  function keepEdges(orig, text, afterEl, beforeEl) {
    if (!text.trim()) return text;
    if (afterEl && /^\s/.test(orig) && !/^\s/.test(text) && !/^[,.;:!?)\]…、。，．！？：；」』”’）]/u.test(text)) text = " " + text; // not "link , and"
    if (beforeEl && /\s$/.test(orig) && !/\s$/.test(text)) text += " ";
    return text;
  }

  // Different order (allowed only without stateful nodes): rebuild this level from the same nodes.
  function applyReorder(job, lv) {
    const P = lv.el || job.parent;
    const texts = lv.children.filter((n) => n.nodeType === TEXT);
    const seq = [];
    let ti = 0;
    for (const k of lv.items) {
      if (typeof k === "string") seq.push(ti < texts.length ? (setText(job, texts[ti], k), texts[ti++]) : newText(job, k));
      else seq.push(job.ids[k.id]);
    }
    for (; ti < texts.length; ti++) { setText(job, texts[ti], ""); seq.push(texts[ti]); }
    const anchor = lv.el ? null : job.nodes[job.nodes.length - 1].nextSibling;
    job.changes.reordered.push({ parent: P, nodes: lv.children.slice(), placed: seq });
    for (const n of seq) P.insertBefore(n, anchor && anchor.parentNode === P ? anchor : null);
  }

  // Undo a reorder only while the page left that run alone: every original node still a child of P and the nodes
  // we placed still side by side (page-added nodes before or after it keep their place). Otherwise the page has
  // re-rendered it (React, Vue …): leave the order as the page has it and restore the text only. Removed nodes are
  // never put back.
  function undoReorder({ parent: P, nodes, placed }) {
    if (!nodes.every((n) => n.parentNode === P)) return false;
    const mine = new Set(placed.filter((n) => n.parentNode === P));
    let first = null;
    for (let c = P.firstChild; c; c = c.nextSibling) if (mine.has(c)) { first = c; break; }
    if (!first) return false;
    let last = first, seen = 0;
    for (let c = first; c && seen < mine.size; c = c.nextSibling) {
      if (!mine.has(c)) return false; // something the page put in between
      seen++; last = c;
    }
    const anchor = last.nextSibling;
    for (const n of nodes) P.insertBefore(n, anchor);
    return true;
  }

  /* ---------------- language and direction of the translated page ---------------- */
  // Right-to-left targets get dir="auto" on each translated block (not dir=rtl on <html>, which would flip the
  // site's layout), and so do blocks translated out of a right-to-left page (Arabic → English), so the English
  // reads left to right with its full stop at the end; every frame marks its own root with lang=<target> so screen
  // readers switch voice.
  const RTL = new Set(["ar", "fa", "he", "ur", "ps", "yi", "dv", "ckb", "sd", "ug"]);

  function setRootLang() {
    if (S.langJob || !S.to) return;
    const root = document.documentElement;
    const job = { kind: "rootAttr", el: root, name: "lang", had: root.hasAttribute("lang"), orig: root.getAttribute("lang"), set: S.to };
    S.langJob = job;
    if (job.orig === S.to) return;
    withoutObserver(() => root.setAttribute("lang", S.to));
    S.applied.push(job);
  }

  function setDir(job) {
    if (!RTL.has(S.to) && !RTL.has(S.from)) return;
    const P = job.parent;
    if (!P || P === document.body || P === document.documentElement || P.hasAttribute("dir") || dirDone.has(P)) return;
    dirDone.add(P);
    P.setAttribute("dir", "auto");
    S.applied.push({ kind: "rootAttr", el: P, name: "dir", had: false, orig: null, set: "auto" });
  }

  function restoreJob(job) {
    if (job.kind === "rootAttr") {
      if (job.el.getAttribute(job.name) === job.set) {
        if (job.had) job.el.setAttribute(job.name, job.orig); else job.el.removeAttribute(job.name);
      }
      return;
    }
    if (job.kind === "attr") {
      if (job.el.getAttribute(job.name) === job.set) job.el.setAttribute(job.name, job.orig);
      const m = oursAttr.get(job.el);
      if (m) delete m[job.name];
      return;
    }
    if (job.kind === "title") {
      if (document.title === job.set) document.title = job.orig;
      return;
    }
    const ch = job.changes;
    if (!ch) return;
    for (let i = ch.reordered.length - 1; i >= 0; i--) undoReorder(ch.reordered[i]);
    for (const [node, { orig, set }] of ch.texts) {
      if (node.nodeValue === set) node.nodeValue = orig;
      ours.delete(node);
    }
    for (const t of ch.created) t.remove();
  }

  /* ---------------- scheduling ---------------- */
  // Words in a text, for batch sizes and stats. Spaced scripts: runs between spaces. Text with Chinese or Japanese:
  // word segments (Intl.Segmenter, tags left out), else about CHARS_PER_WORD characters per word, so a paragraph
  // without spaces is not one "word" and the first batch stays near its ~350-word target.
  function words(s) {
    if (!UNSPACED.test(s)) return (s.match(/\S+/g) || []).length;
    const t = s.replace(/<[^>]*>/g, " ");
    if (SEGMENTER) { let n = 0; for (const g of SEGMENTER.segment(t)) if (g.isWordLike) n++; return n; }
    return Math.ceil((t.match(UNSPACED_G) || []).length / CHARS_PER_WORD) + (t.replace(UNSPACED_G, " ").match(/[\p{L}\p{N}]+/gu) || []).length;
  }

  function prioritise(jobs) {
    const vh = innerHeight || 800, vw = innerWidth || 1200;
    const range = document.createRange();
    for (const j of jobs) {
      let r;
      try {
        if (j.kind === "unit") { range.setStartBefore(j.nodes[0]); range.setEndAfter(j.nodes[j.nodes.length - 1]); r = range.getBoundingClientRect(); }
        else if (j.kind === "attr") r = j.el.getBoundingClientRect();
      } catch { r = null; }
      if (j.kind === "title") { j.prio = -1; j.visible = true; continue; }
      if (!r || (r.width === 0 && r.height === 0)) { j.prio = 1e9; j.visible = false; continue; }
      const visible = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      j.visible = visible;
      j.prio = visible ? r.top : r.top >= vh ? vh + (r.top - vh) : 3 * vh - r.bottom;
      if (j.kind === "attr") j.prio += visible ? vh / 2 : vh; // text before tooltips
    }
  }

  function enqueue(jobs, { first = false } = {}) {
    for (const j of jobs) {
      if (j.kind === "unit") {
        prepareUnit(j);
        for (const [n] of j.check) pending.add(n);
      }
    }
    prioritise(jobs);
    if (first) {
      S.firstScreen = new Set(jobs.filter((j) => j.visible));
      S.stats.visibleJobs = S.firstScreen.size;
      S.stats.visibleWords = [...S.firstScreen].reduce((n, j) => n + words(j.source), 0);
    }
    S.queue.push(...jobs);
    S.queue.sort((a, b) => a.prio - b.prio);
    pump();
  }

  function takeBatch() {
    // First batch: the visible screen in one engine call (up to ~350 words), so it appears at once; then bigger
    // batches for throughput.
    let limit = S.stats.batches === 0 ? 150 : S.stats.batches === 1 ? 400 : 800;
    if (S.stats.batches === 0 && S.firstScreen && S.firstScreen.size) {
      let w = 0;
      for (const j of S.firstScreen) w += words(j.source);
      limit = Math.min(350, Math.max(150, w));
    }
    const batch = [];
    let n = 0;
    // Items of a batch the engine failed on go out one by one, so one bad item fails only itself.
    if (S.queue.length && S.queue[0].alone) return [S.queue.shift()];
    // Retries of visible text (prio < 0) go out alone, so they don't wait behind a big batch.
    if (S.queue.length && S.queue[0].prio < 0 && S.queue[0].kind !== "title") {
      while (S.queue.length && S.queue[0].prio < 0) batch.push(S.queue.shift());
      return batch;
    }
    while (S.queue.length && (batch.length === 0 || (n < limit && batch.length < 120))) {
      const j = S.queue.shift();
      n += words(j.source);
      batch.push(j);
    }
    return batch;
  }

  function pump() {
    if (!S.active) return;
    // One request at a time until the visible screen is done (a retry must not wait behind a big batch), then two
    // (the next batch waits in the engine while we apply the last one).
    const depth = S.firstScreen && S.firstScreen.size ? 1 : 2;
    while (S.inflight < depth && S.queue.length) {
      const batch = takeBatch();
      S.stats.batches++;
      S.inflight++;
      runBatch(batch, S.gen).finally(() => { S.inflight--; pump(); });
    }
    if (!S.inflight && !S.queue.length && S.stats && !S.stats.doneAt) {
      if (S.stats.failedItems && !S.stats.okBatches) { fail(S.lastErr); return; } // nothing worked
      S.stats.doneAt = performance.now();
      setState("translated");
      if (IS_TOP && S.chipOk && S.stats.manual !== false) chip.done();
    }
  }

  async function runBatch(batch, gen) {
    const items = [], offs = [];
    for (const j of batch) {
      offs.push(items.length);
      if (j.multi) for (const t of j.multi) items.push({ text: t, html: false });
      else items.push({ text: j.source, html: !!j.html });
    }
    let res, stage = "prepare";
    try {
      await ensurePrepared();
      if (gen !== S.gen) return;
      stage = "translate";
      // First screen and retries of visible text jump ahead of other tabs' background batches (CONTRACT.md 2).
      const high = batch.some((j) => j.prio < 0 || (S.firstScreen && S.firstScreen.has(j)));
      res = await engineCall("translate", high ? { from: S.from, to: S.to, items, priority: "high" } : { from: S.from, to: S.to, items });
    } catch (e) {
      if (gen !== S.gen) return;
      batchFailed(batch, e, stage);
      return;
    }
    if (gen !== S.gen) return;
    S.stats.okBatches = (S.stats.okBatches || 0) + 1;
    S.stats.failRun = 0;
    S.stats.engineMs += res.ms || 0;
    S.stats.words += items.reduce((s, i) => s + words(i.text), 0);
    const redo = [];
    const ta = performance.now();
    withoutObserver(() => {
      for (let i = 0; i < batch.length; i++) {
        const job = batch[i];
        if (job.check) for (const [n] of job.check) pending.delete(n);
        const first = S.firstScreen && S.firstScreen.delete(job);
        const out = job.multi ? res.texts.slice(offs[i], offs[i] + job.multi.length) : res.texts[offs[i]];
        if (!stillValid(job)) { if (job.kind === "unit") markDirty(job.parent); }
        else if (job.kind === "attr") {
          job.orig = job.el.getAttribute(job.name);
          job.set = out.trim();
          job.el.setAttribute(job.name, job.set);
          const m = oursAttr.get(job.el) || {};
          m[job.name] = job.set;
          oursAttr.set(job.el, m);
          S.applied.push(job);
        } else if (job.kind === "title") {
          job.orig = document.title;
          job.set = out.trim();
          document.title = job.set;
          S.applied.push(job);
        } else if (applyUnit(job, out) === "fallback") {
          if ((S.stats.fallbackSamples ||= []).length < 5) S.stats.fallbackSamples.push({ source: job.source.slice(0, 600), out: String(out).slice(0, 600) });
          const sub = toNodesJob(job);
          redo.push(sub);
          if (first) S.firstScreen.add(sub);
          continue;
        } else { S.applied.push(job); if (job.kind === "unit") setDir(job); }
        if (first && !S.firstScreen.size && !S.stats.firstScreenAt) {
          S.stats.firstScreenAt = performance.now();
          S.stats.lastVisible = { kind: job.kind, prio: Math.round(job.prio), source: String(job.source).slice(0, 80), batch: S.stats.batches };
        }
      }
    });
    S.stats.applyMs += performance.now() - ta;
    if (S.applied.length) setRootLang();
    if (!S.stats.firstBatchAt) S.stats.firstBatchAt = performance.now();
    if (redo.length) {
      S.stats.fallbacks += redo.length;
      for (const j of redo) { j.prio = -0.5; S.queue.unshift(j); }
    }
  }

  /* ---------------- when the engine fails ---------------- */
  // The background was stopped or restarted under us (Safari unloads it; the service worker was killed): the
  // channel closes. Worth one more try with a fresh prepare; the text already translated stays.
  const TRANSPORT = /message channel closed|message port closed|Receiving end does not exist|Could not establish connection|background stopped|disconnected port/i;
  const isTransport = (e) => TRANSPORT.test(String(e && e.message || e));

  /** Plain words for an error; the background's friendly text (B's { friendly } / message) when it gives one. */
  function friendly(e) {
    if (e && e.friendly) return String(e.friendly);
    const m = String(e && e.message || e || "");
    if (isTransport(m)) return "The translator's background stopped. Try again.";
    if (/Extension context invalidated/i.test(m)) return "The translator was updated or restarted. Reload the page.";
    if (/Failed to fetch|Load failed|NetworkError|network connection|offline/i.test(m)) return "Couldn't download the language model. Check the internet connection and try again.";
    const http = /\bHTTP (\d{3})\b/.exec(m);
    if (http) return `Mozilla's server didn't answer (HTTP ${http[1]}). Try again later.`;
    if (/Aborted\(|RuntimeError|Cannot pass deleted object|memory access out of bounds|unreachable/i.test(m)) return "The translation engine stopped. Try again.";
    return m.length > 200 ? m.slice(0, 200) + "…" : m || "Something went wrong.";
  }

  function batchFailed(batch, e, stage) {
    if (isTransport(e)) {
      if (!S.transportRetried) {
        S.transportRetried = true;
        S.prepared = null;
        S.queue.unshift(...batch);
        return;
      }
      stall(e);
      return;
    }
    if (stage === "prepare") { fail(e); return; }
    // One bad item (e.g. text the engine can't take) must not cost the whole page: retry the items one by one, and
    // leave the one that fails as it is.
    if (batch.length > 1) {
      for (const j of batch) j.alone = true;
      S.queue.unshift(...batch);
      return;
    }
    const job = batch[0];
    if (job.check) for (const [n] of job.check) pending.delete(n);
    if (S.firstScreen && S.firstScreen.delete(job) && !S.firstScreen.size && !S.stats.firstScreenAt) S.stats.firstScreenAt = performance.now();
    S.stats.failedItems = (S.stats.failedItems || 0) + 1;
    S.lastErr = e;
    // Many failures in a row: the engine itself is broken, not one item. Stop (and say so) instead of trying
    // every item of the page.
    if ((S.stats.failRun = (S.stats.failRun || 0) + 1) >= 5) {
      if (S.stats.okBatches) stall(e); else fail(e);
      return;
    }
    console.warn("[translator] item failed:", String(e && e.message || e));
  }

  // The background failed twice: stop here and keep what is translated; the note offers Show original.
  function stall(e) {
    for (const j of S.queue) if (j.check) for (const [n] of j.check) pending.delete(n);
    S.queue = [];
    S.stalled = true;
    S.lastError = friendly(e);
    stopObserver();
    if (S.stats) S.stats.doneAt = performance.now();
    console.warn("[translator]", String(e && e.message || e));
    setState("error");
    if (IS_TOP) chip.error(S.lastError, { showOriginal: S.applied.length > 0 });
  }

  // Engine dropped or moved a tag: translate this unit's text nodes one by one instead (structure stays exact).
  // Batched as a single engine item with a separator would mix contexts, so each text node is its own message.
  function toNodesJob(job) {
    const textNodes = [];
    const walk = (list) => {
      for (const n of list) {
        if (n.nodeType === TEXT) { if (LETTER.test(n.nodeValue)) textNodes.push(n); }
        else if (n.nodeType === ELEM && (job.kindOf.get(n) === "inline" || job.kindOf.get(n) === "glued")) walk(n.childNodes);
      }
    };
    walk(job.nodes);
    const norm = (s) => clean(job.pre ? s : s.replace(WS, " "));
    const multi = textNodes.map((n) => norm(n.nodeValue));
    for (const n of textNodes) pending.add(n);
    return { kind: "unit", mode: "nodes", parent: job.parent, nodes: job.nodes, textNodes, multi, source: multi.join(" "),
      check: textNodes.map((n) => [n, n.nodeValue]), prio: job.prio, visible: job.visible };
  }

  /* ---------------- start / restore ---------------- */
  // The models are downloaded/loaded once per translation, when the first text needs them (a frame with nothing
  // to translate never asks).
  function ensurePrepared() {
    if (!S.prepared) {
      const t0 = performance.now();
      S.prepared = engineLong("prepare", { from: S.from, to: S.to }, onProgress)
        .then(() => { if (S.stats) S.stats.prepareMs = Math.round(performance.now() - t0); });
    }
    return S.prepared;
  }

  function startTranslation(from, to, { manual = true } = {}) {
    if (S.active && !S.stalled && S.from === from && S.to === to) return;
    if (S.active) restore({ report: false });
    if (!document.body) return;
    if (IS_TOP && !S.active) detectPage().catch(() => {}); // samples the original text before we change it
    S.active = true; S.from = from; S.to = to; S.gen++;
    S.prepared = null;
    const gen = S.gen;
    S.queue = []; S.applied = [];
    retries = new WeakMap(); dirDone = new WeakSet(); S.langJob = null; S.transportRetried = false; S.stalled = false; S.lastError = null; S.lastErr = null;
    S.stats = { startedAt: performance.now(), firstScreenAt: null, doneAt: null, words: 0, engineMs: 0, batches: 0,
      fallbacks: 0, units: 0, manual, prepareMs: 0, applyMs: 0, firstBatchAt: null };
    setState("translating");
    kinds = new WeakMap();
    const jobs = [];
    collect(document.body, jobs);
    collectAttrs(document.body, jobs);
    if (IS_TOP && document.title && LETTER.test(document.title)) jobs.push({ kind: "title", source: document.title });
    S.stats.units = jobs.length;
    S.stats.collectMs = Math.round(performance.now() - S.stats.startedAt);
    startObserver();
    if (!jobs.length) { pump(); return; }
    if (IS_TOP) setTimeout(() => { if (S.gen === gen && S.active && !S.stats.firstScreenAt && !chipBusy) chip.working(); }, 700);
    enqueue(jobs, { first: true });
  }

  function restore({ report = true } = {}) {
    stopObserver();
    S.gen++;
    S.active = false;
    S.stalled = false;
    S.langJob = null;
    S.queue = [];
    S.prepared = null;
    chipBusy = false;
    clearTimeout(dirtyTimer); dirtyTimer = 0; dirty.clear(); dirtyAttrs.clear();
    retries = new WeakMap();
    withoutObserver(() => {
      for (let i = S.applied.length - 1; i >= 0; i--) {
        try { restoreJob(S.applied[i]); } catch (e) { console.warn("[translator] restore", e); }
      }
    });
    S.applied = [];
    if (report) setState("idle");
    chip.hide();
  }

  function fail(e) {
    console.warn("[translator]", String(e && e.message || e));
    const msg = friendly(e);
    restore({ report: false });
    S.lastError = msg;
    setState("error");
    if (IS_TOP) chip.error(msg);
  }

  function setState(state) {
    if (!IS_TOP) return;
    S.state = state;
    bg({ type: "state", state, from: S.from, to: S.to }).catch(() => {});
  }

  /* ---------------- watching the page ---------------- */
  const mo = new MutationObserver((recs) => onMutations(recs));
  const dirty = new Set();
  const dirtyAttrs = new Set(); // elements whose title/alt/placeholder/aria-label the page changed
  let dirtyTimer = 0, dirtySince = 0, titleDirty = false;

  function startObserver() {
    if (S.observing) return;
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ATTRS });
    S.observing = true;
  }
  function stopObserver() { mo.disconnect(); S.observing = false; }

  function withoutObserver(fn) {
    if (S.observing) onMutations(mo.takeRecords());
    try { fn(); } finally { if (S.observing) mo.takeRecords(); }
  }

  // The nearest block-level element holding node (where a unit lives); the unit of the revert counter.
  function containerOf(node) {
    let n = node && node.nodeType === ELEM ? node : node && node.parentNode;
    while (n && n !== document.body && n.parentNode && n.parentNode.nodeType === ELEM && kind(n) !== "block") n = n.parentNode;
    return n;
  }

  /** Counts one revert on key; true once the page has done it more than MAX_RETRIES times (then leave it alone). */
  function tooManyReverts(key) {
    if (!key) return false;
    const c = (retries.get(key) || 0) + 1;
    retries.set(key, c);
    return c > MAX_RETRIES;
  }

  // The page's own text of a removed node: the value before we translated it where we did.
  function sourceText(n) {
    if (n.nodeType === TEXT) return origOf.has(n) && ours.get(n) === n.nodeValue ? origOf.get(n) : n.nodeValue;
    if (n.nodeType !== ELEM) return "";
    let s = "";
    for (let c = n.firstChild; c; c = c.nextSibling) s += sourceText(c);
    return s;
  }
  function holdsOurs(n) {
    if (n.nodeType === TEXT) return ours.has(n);
    if (n.nodeType !== ELEM || !n.firstChild) return false;
    const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(), i = 0; t && i < 2000; t = w.nextNode(), i++) if (ours.has(t)) return true;
    return false;
  }
  const flat = (s) => s.replace(WS, " ").trim();

  function onMutations(recs) {
    if (!S.active || !recs.length) return;
    for (const r of recs) {
      const t = r.target;
      if (r.type === "attributes") {
        if (t === uiHost || !ATTRS.includes(r.attributeName)) continue;
        const v = t.getAttribute(r.attributeName);
        const mine = oursAttr.get(t);
        if (v == null || (mine && mine[r.attributeName] === v)) continue;
        // The page rewrote a value we translated: count it like text.
        if (mine && r.attributeName in mine && tooManyReverts(t)) continue;
        dirtyAttrs.add(t);
        markDirty(null);
        continue;
      }
      if (r.type === "characterData") {
        const p = t.parentNode;
        if (!p) continue;
        if (p.localName === "title") { titleDirty = true; continue; }
        if (ours.get(t) === t.nodeValue) continue;
        // The page put back the text we translated from (not new text, e.g. a live counter): don't fight a page
        // that keeps doing it.
        if (ours.has(t) && origOf.get(t) === t.nodeValue && tooManyReverts(containerOf(p))) continue;
        markDirty(p);
        continue;
      }
      if (t.localName === "title") { titleDirty = true; continue; }
      if (t === uiHost || (document.head && document.head.contains(t))) continue;
      // A replacement (textContent / innerHTML) of text we translated that brings back the same source text is a
      // revert too.
      if (r.removedNodes.length && r.addedNodes.length) {
        const removed = [...r.removedNodes];
        if (removed.some(holdsOurs)) {
          const was = flat(removed.map(sourceText).join("")), now = flat([...r.addedNodes].map((n) => n.textContent || "").join(""));
          if (was && was === now && tooManyReverts(containerOf(t))) continue;
        }
      }
      for (const n of r.addedNodes) {
        if (n.nodeType === TEXT) { if (ours.get(n) !== n.nodeValue && LETTER.test(n.nodeValue)) markDirty(t); }
        else if (n.nodeType === ELEM && n !== uiHost) markDirty(n);
      }
    }
    if ((dirty.size || titleDirty) && !dirtyTimer) {
      dirtySince = dirtySince || performance.now();
      dirtyTimer = setTimeout(flushDirty, 150);
    }
  }

  function markDirty(node) {
    if (!S.active) return;
    if (node) dirty.add(node);
    if (!dirtyTimer) { dirtySince = performance.now(); dirtyTimer = setTimeout(flushDirty, 150); }
  }

  function flushDirty() {
    dirtyTimer = 0; dirtySince = 0;
    if (!S.active) { dirty.clear(); dirtyAttrs.clear(); return; }
    kinds = new WeakMap();
    // Climb to the block that holds each change; drop ones inside others.
    const roots = new Set();
    for (let n of dirty) {
      if (n.nodeType !== ELEM) n = n.parentNode;
      let ok = true;
      for (let p = n; p && p !== document.documentElement; p = p.parentNode) {
        if (p.nodeType !== ELEM) { ok = false; break; } // detached or in a shadow tree
        if (isSkipped(p) || p === uiHost) { ok = false; break; }
      }
      if (!ok || !n || !n.isConnected) continue;
      while (n !== document.body && n.parentNode && n.parentNode.nodeType === ELEM && kind(n) !== "block") n = n.parentNode;
      roots.add(n);
    }
    dirty.clear();
    const list = [...roots].filter((r) => ![...roots].some((o) => o !== r && o.contains(r)));
    const jobs = [];
    for (const e of dirtyAttrs) {
      if (!e.isConnected || list.some((r) => r.contains(e)) || attrSkipped(e)) continue;
      collectAttrs(e, jobs, { deep: false });
    }
    dirtyAttrs.clear();
    for (const r of list) {
      const found = [];
      if (r === document.body || kind(r) === "block") collect(r, found); else collect(r.parentNode, found);
      for (const u of found) {
        // Skip units that are only our own output or already waiting.
        let fresh = false;
        const scan = (list2) => {
          for (const n of list2) {
            if (n.nodeType === TEXT) {
              if (pending.has(n)) { fresh = false; return true; }
              if (LETTER.test(n.nodeValue) && ours.get(n) !== n.nodeValue) fresh = true;
            } else if (n.nodeType === ELEM && kind(n) === "inline" && scan(n.childNodes)) return true;
          }
          return false;
        };
        if (!scan(u.nodes) && fresh) jobs.push(u);
      }
      collectAttrs(r, jobs);
    }
    if (titleDirty && IS_TOP) {
      titleDirty = false;
      const last = S.applied.find((j) => j.kind === "title");
      if (document.title && LETTER.test(document.title) && (!last || document.title !== last.set)) jobs.push({ kind: "title", source: document.title });
    }
    if (jobs.length) {
      if (S.stats.doneAt) S.stats.doneAt = null;
      enqueue(jobs);
    }
  }

  /* ---------------- language of the page ---------------- */
  function pageSample(max = 2500) {
    const parts = [];
    let len = 0;
    if (!document.body) return "";
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n, seen = 0;
    while ((n = walker.nextNode()) && len < max && seen < 4000) {
      seen++;
      const v = n.nodeValue.replace(WS, " ").trim();
      if (v.length < 25 || !LETTER.test(v)) continue;
      const p = n.parentElement;
      if (!p || p.closest("script,style,noscript,template,code,pre,textarea,[translate=no],.notranslate,safari-translator-ui")) continue;
      parts.push(v);
      len += v.length;
    }
    if (len < 200 && document.title) parts.unshift(document.title);
    return parts.join("\n");
  }

  async function detectPage() {
    // While translated, the page shows our output: keep what was found on the original text.
    if (S.detected && (S.detectedUrl === location.href || S.active)) return S.detected;
    if (S.detecting) return S.detecting;
    S.detecting = detectNow().finally(() => { S.detecting = null; });
    return S.detecting;
  }

  async function detectNow() {
    const htmlLang = normLang(document.documentElement.getAttribute("lang"));
    const sample = pageSample();
    let det = { lang: null, confidence: 0, top: [] };
    try { if (sample) det = await engineCall("detect", { text: sample }); } catch (e) { console.warn("[translator] detect", e.message); }
    let lang = det.lang, how = "text";
    if (!(sample.length >= 100 && det.confidence >= 0.6) && htmlLang) { lang = htmlLang; how = "html lang"; }
    S.detected = { lang, confidence: det.confidence, top: det.top, htmlLang, how, sampleLength: sample.length };
    S.detectedUrl = location.href;
    return S.detected;
  }

  /* ---------------- UI: status note and selection bubble ---------------- */
  let uiHost = null, uiRoot = null;
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .w { --bg: #ffffff; --fg: #1d1d1f; --muted: #6e6e73; --line: #d2d2d7; --sunk: #f2f2f5; --accent: #2f6f5b; --on-accent: #fff; --bad: #c2412d;
         font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; color: var(--fg); }
    @media (prefers-color-scheme: dark) { .w { --bg: #2c2c2e; --fg: #f5f5f7; --muted: #a1a1a6; --line: #48484a; --sunk: #3a3a3c; --accent: #7cc4a9; --on-accent: #10201a; --bad: #ef7a64; } }
    .chip { position: fixed; right: 16px; bottom: 16px; max-width: min(420px, calc(100vw - 32px)); display: flex; align-items: center; gap: 8px;
            background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; box-shadow: 0 6px 24px rgb(0 0 0 / .18);
            transition: opacity .25s, visibility 0s; opacity: 1; visibility: visible; pointer-events: auto; }
    .chip.hide { opacity: 0; pointer-events: none; visibility: hidden; transition: opacity .25s, visibility 0s linear .25s; }
    .chip .t { flex: 1; min-width: 0; }
    .chip .bar { height: 3px; background: var(--sunk); border-radius: 2px; margin-top: 5px; overflow: hidden; }
    .chip .bar i { display: block; height: 100%; background: var(--accent); width: 0; transition: width .2s; }
    .err { color: var(--bad); }
    button { font: inherit; color: var(--fg); background: var(--sunk); border: 1px solid var(--line); border-radius: 6px; padding: 3px 9px; cursor: pointer; }
    button:disabled { color: var(--muted); background: none; border-style: dashed; opacity: .6; cursor: default; }
    button:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    button.primary { background: var(--accent); color: var(--on-accent); border-color: transparent; }
    button.x { background: none; border: none; padding: 2px 6px; color: var(--muted); font-size: 15px; line-height: 1; flex: none; }
    .bubble { position: absolute; width: min(420px, calc(100vw - 24px)); background: var(--bg); border: 1px solid var(--line); border-radius: 10px;
              box-shadow: 0 8px 30px rgb(0 0 0 / .22); pointer-events: auto; }
    .bubble:focus { outline: none; }
    .bubble .hd { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 7px 8px 6px 10px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 12px; }
    .bubble .hd select { font: inherit; color: var(--fg); background: var(--sunk); border: 1px solid var(--line); border-radius: 6px; padding: 1px 4px; flex: 1 1 0; min-width: 0; max-width: 150px; }
    .bubble .hd .sp { flex: 1 0 0; min-width: 0; }
    .bubble .bd { padding: 10px 12px 12px; white-space: pre-wrap; max-height: 50vh; overflow: auto; font-size: 14px; user-select: text; -webkit-user-select: text; }
    .bubble .bd.muted { color: var(--muted); }
  `;

  function ui() {
    if (uiHost && uiHost.isConnected) return uiRoot;
    uiHost = document.createElement("safari-translator-ui");
    uiHost.setAttribute("translate", "no");
    uiHost.style.cssText = "all: initial !important; position: absolute !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important; display: block !important;";
    uiRoot = uiHost.attachShadow({ mode: "closed" });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      uiRoot.adoptedStyleSheets = [sheet];
    } catch {
      const st = document.createElement("style");
      st.textContent = CSS;
      uiRoot.append(st);
    }
    const w = document.createElement("div");
    w.className = "w";
    w.setAttribute("lang", "en"); // our own words; the bubble's result says its own language
    uiRoot.append(w);
    (document.documentElement).append(uiHost);
    return uiRoot;
  }
  const wrap = () => ui().querySelector(".w");

  function el(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "on") for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
      else if (k === "class") e.className = v;
      else if (k === "role" || k === "lang" || k === "dir" || k.startsWith("aria-")) e.setAttribute(k, v);
      else e[k] = v;
    }
    e.append(...kids.filter((k) => k != null));
    return e;
  }

  const chip = (() => {
    let box = null, timer = 0;
    // Auto-hide pauses while the pointer or the keyboard focus is in the note. A hidden note is inert and
    // invisible, so Tab never lands on a button you can't see.
    const show = (content, { autoHide = 0 } = {}) => {
      if (!IS_TOP) return;
      clearTimeout(timer);
      if (!box || !box.isConnected) {
        box = el("div", { class: "chip", role: "status", on: { mouseenter: () => clearTimeout(timer), focusin: () => clearTimeout(timer) } });
        wrap().append(box);
      }
      box.classList.remove("hide");
      box.inert = false;
      box.removeAttribute("aria-hidden");
      box.replaceChildren(...content);
      if (autoHide) timer = setTimeout(hide, autoHide);
    };
    const closeBtn = () => el("button", { class: "x", title: "Close", "aria-label": "Close", textContent: "×", on: { click: () => hide() } });
    const hide = () => {
      clearTimeout(timer);
      if (!box) return;
      box.classList.add("hide");
      box.inert = true;
      box.setAttribute("aria-hidden", "true");
    };
    const showOriginal = () => el("button", { textContent: "Show original", on: { click: () => { bg({ type: "restoreTab" }).catch(() => restore()); } } });
    return {
      hide,
      working() { show([el("div", { class: "t", textContent: "Translating…" })]); },
      progress(p) {
        const pct = p.total ? Math.min(100, Math.round((p.loaded / p.total) * 100)) : 0;
        const bar = el("div", { class: "bar" }, el("i"));
        bar.firstChild.style.width = pct + "%";
        show([el("div", { class: "t" },
          el("div", { textContent: `Downloading ${langNames(p.from)} → ${langNames(p.to)} · ${fmtMB(p.loaded)} of ${fmtMB(p.total)}` }), bar)]);
      },
      done() {
        show([el("div", { class: "t", textContent: `Translated from ${langNames(S.from)}` }), showOriginal(), closeBtn()], { autoHide: 5000 });
      },
      notice(text) {
        show([el("div", { class: "t", textContent: text })], { autoHide: 4000 });
      },
      error(text, { showOriginal: withButton = false } = {}) {
        show([el("div", { class: "t err", textContent: `Translation failed: ${text}` }), withButton ? showOriginal() : null, closeBtn()].filter(Boolean));
      },
      // An automatic translation that would download a model first (CONTRACT.md 1): ask.
      offerDownload(nd, onDownload) {
        const size = nd.size ? ` Downloads ${fmtMB(nd.size)} from Mozilla.` : "";
        show([el("div", { class: "t", textContent: `Translate from ${langNames(nd.from)}?${size}` }),
          el("button", { class: "primary", textContent: "Download", on: { click: () => { hide(); onDownload(); } } }), closeBtn()]);
      },
    };
  })();

  /* ---------------- selection bubble ---------------- */
  let bubble = null;
  let languagesCache = null;

  async function languages() {
    if (!languagesCache) languagesCache = engineCall("languages", {}).catch((e) => { languagesCache = null; throw e; });
    return languagesCache;
  }

  let bubbleReturn = null; // where the keyboard focus was before the bubble opened
  function closeBubble({ refocus = true } = {}) {
    if (bubble) {
      const hadFocus = uiRoot && bubble.contains(uiRoot.activeElement);
      bubble.remove(); bubble = null;
      if (refocus && hadFocus && bubbleReturn && bubbleReturn.isConnected) { try { bubbleReturn.focus({ preventScroll: true }); } catch { /* gone */ } }
    }
    bubbleReturn = null;
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", onKey, true);
  }
  function outside(e) { if (e.composedPath && !e.composedPath().includes(uiHost)) closeBubble({ refocus: false }); }
  function onKey(e) { if (e.key === "Escape") closeBubble(); }

  async function translateSelection(fallbackText) {
    const sel = getSelection();
    const text = ((sel && sel.toString()) || fallbackText || "").trim().slice(0, 5000);
    if (!text) return;
    let rect = null;
    try { if (sel && sel.rangeCount) rect = sel.getRangeAt(0).getBoundingClientRect(); } catch { /* none */ }
    if (!rect || (!rect.width && !rect.height)) rect = { left: innerWidth / 2 - 200, right: innerWidth / 2 + 200, top: 80, bottom: 100 };
    closeBubble({ refocus: false });
    const settings = await getSettings();
    const body = el("div", { class: "bd muted", textContent: "Translating…", "aria-live": "polite", dir: "auto" });
    const fromSel = el("select", { title: "From", "aria-label": "From" });
    const toSel = el("select", { title: "To", "aria-label": "To" });
    const copy = el("button", { textContent: "Copy", disabled: true });
    const x = el("button", { class: "x", title: "Close (Esc)", "aria-label": "Close", textContent: "×", on: { click: () => closeBubble() } });
    bubble = el("div", { class: "bubble", role: "dialog", "aria-label": "Translation", tabIndex: -1 },
      el("div", { class: "hd" }, fromSel, el("span", { textContent: "→", "aria-hidden": "true" }), toSel, el("span", { class: "sp" }), copy, x), body);
    wrap().append(bubble);
    // Keyboard and screen-reader users land in the bubble; Esc or × takes them back.
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    bubbleReturn = active && active !== document.body ? active : null;
    try { bubble.focus({ preventScroll: true }); } catch { /* old engines */ }
    const say = (text, cls = "bd muted") => { body.className = cls; body.setAttribute("lang", "en"); body.textContent = text; };
    const bw = Math.min(420, innerWidth - 24);
    let left = Math.max(12, Math.min(rect.left, innerWidth - bw - 12)) + scrollX;
    let top = rect.bottom + 8 + scrollY;
    bubble.style.left = left + "px";
    bubble.style.top = top + "px";
    // Flip above the selection when there's no room below.
    requestAnimationFrame(() => {
      if (!bubble) return;
      const h = bubble.getBoundingClientRect().height;
      if (rect.bottom + 8 + h > innerHeight && rect.top - 8 - h > 0) bubble.style.top = (rect.top - 8 - h + scrollY) + "px";
    });
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onKey, true);

    let result = "";
    // Only the async clipboard API: the old execCommand("copy") path fires a copy event the page can rewrite.
    copy.addEventListener("click", async () => {
      let ok = true;
      try { await navigator.clipboard.writeText(result); } catch { ok = false; }
      copy.textContent = ok ? "Copied" : "Couldn't copy";
      setTimeout(() => { copy.textContent = "Copy"; }, ok ? 1200 : 2500);
    });

    // Languages
    let det = null;
    try { det = await engineCall("detect", { text }); } catch { /* fall back to the page */ }
    const page = S.from || (S.detected && S.detected.lang);
    let from = det && det.lang && (det.confidence >= 0.5 || !page) ? det.lang : (page || (det && det.lang) || "en");
    let to = settings.target;
    let langs;
    try { langs = await languages(); } catch (e) { say(friendly(e), "bd err"); return; }
    const froms = new Set(), tos = new Set([langs.pivot]);
    for (const p of langs.pairs) { if (p.orphan) continue; froms.add(p.from); tos.add(p.to); }
    froms.add(langs.pivot);
    const fill = (s, codes, value) => {
      s.replaceChildren(...[...codes].sort((a, b) => langNames(a).localeCompare(langNames(b))).map((c) => el("option", { value: c, textContent: langNames(c) })));
      s.value = value;
    };
    if (!froms.has(from)) froms.add(from);
    fill(fromSel, froms, from);
    fill(toSel, tos, to);
    const run = async () => {
      from = fromSel.value; to = toSel.value;
      copy.disabled = true;
      if (from === to) { say(`Already in ${langNames(to)}. Pick the language it's in on the left.`); return; }
      say("Translating…");
      try {
        bubbleProgress = (p) => { body.textContent = `Downloading ${langNames(p.from)} → ${langNames(p.to)} · ${fmtMB(p.loaded)} of ${fmtMB(p.total)}`; };
        await engineLong("prepare", { from, to }, (p) => bubbleProgress && bubbleProgress(p));
        const paras = clean(text).split(/(\n+)/);
        const items = paras.map((p) => ({ text: /^\n+$/.test(p) ? "" : p, html: false }));
        const res = await engineCall("translate", { from, to, items, priority: "high" });
        result = res.texts.map((t, i) => (/^\n+$/.test(paras[i]) ? paras[i] : t)).join("");
        if (!bubble) return;
        body.className = "bd";
        body.setAttribute("lang", to);
        body.textContent = result;
        copy.disabled = false;
      } catch (e) {
        say(friendly(e), "bd err");
      } finally { bubbleProgress = null; }
    };
    fromSel.addEventListener("change", run);
    toSel.addEventListener("change", run);
    await run();
  }
  let bubbleProgress = null;

  /* ---------------- talking to the background ---------------- */
  let chipBusy = false;
  function onProgress(p) {
    if (bubbleProgress) bubbleProgress(p);
    else if (IS_TOP) { chipBusy = true; chip.progress(p); }
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg && msg.type) {
      case "status":
        if (!IS_TOP) return false;
        detectPage().then((d) => sendResponse({
          state: S.active && !S.stalled ? (S.stats && S.stats.doneAt ? "translated" : "translating") : (S.state === "error" ? "error" : "idle"),
          from: S.from, to: S.to, detected: d, url: location.href, stats: S.stats,
          // The reason in plain words for the popup, which adds its own "Try again." (CONTRACT.md 5, 6).
          lastError: S.state === "error" && S.lastError ? S.lastError.replace(/\s*Try again( later)?\.$/, "") : null,
          host: location.hostname,
        }), (e) => sendResponse({ error: e.message }));
        return true;
      case "translate":
        startTranslation(msg.from, msg.to, { manual: msg.manual !== false });
        sendResponse({ ok: true });
        return false;
      case "restore":
        restore();
        sendResponse({ ok: true });
        return false;
      case "translateSelection":
        translateSelection(msg.text).catch((e) => console.warn("[translator] selection", e));
        sendResponse({ ok: true });
        return false;
      case "notice":
        if (IS_TOP) chip.notice(msg.text);
        sendResponse({ ok: true });
        return false;
      case "progress":
        if (IS_TOP) onProgress(msg);
        return false;
      default:
        return false;
    }
  });

  // On load: translate right away if this site is set to "always" (or, in a sub-frame, if the tab is translated).
  (async () => {
    let hello;
    try { hello = await bg({ type: "hello" }); } catch { return; }
    if (hello.chip === false) S.chipOk = false;
    if (!hello.auto) return;
    if (!IS_TOP) { startTranslation(hello.auto.from, hello.auto.to, { manual: false }); return; }
    const d = await detectPage();
    const from = hello.auto.from && hello.auto.from !== "auto" ? hello.auto.from : d.lang;
    if (!from || from === hello.auto.to) return;
    const to = hello.auto.to;
    const ans = await bg({ type: "translateTab", from, to, manual: false }).catch(() => null);
    // The background downloads on its own only the pair chosen with "Always translate"; for any other it asks
    // (CONTRACT.md 1).
    if (ans && ans.needsDownload) chip.offerDownload(ans.needsDownload, () => { bg({ type: "translateTab", from: ans.needsDownload.from || from, to: ans.needsDownload.to || to }).catch((e) => chip.error(friendly(e))); });
  })();

  // For the tests (they reach the content script's isolated world through DevTools; pages can't see this).
  globalThis.__stTranslatorDebug = {
    state: S, detectPage, restore, startTranslation,
    bubbleText: () => bubble ? bubble.querySelector(".bd").textContent : null,
    bubbleLangs: () => bubble ? [...bubble.querySelectorAll("select")].map((s) => s.value) : null,
    chipText: () => { const c = uiRoot && uiRoot.querySelector(".chip:not(.hide)"); return c ? c.textContent : null; },
    chipState: () => {
      const c = uiRoot && uiRoot.querySelector(".chip");
      return c ? { hidden: c.classList.contains("hide"), inert: !!c.inert, visibility: getComputedStyle(c).visibility, text: c.textContent } : null;
    },
    bubbleInfo: () => bubble ? {
      role: bubble.getAttribute("role"), label: bubble.getAttribute("aria-label"), focused: bubble.contains(uiRoot.activeElement),
      live: bubble.querySelector(".bd").getAttribute("aria-live"), lang: bubble.querySelector(".bd").getAttribute("lang"),
      closeLabel: bubble.querySelector("button.x").getAttribute("aria-label"),
    } : null,
  };
})();
