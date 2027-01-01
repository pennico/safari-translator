/* Translation engine: Mozilla's Bergamot (Marian) in WebAssembly for translation, fastText for language detection.
 * Models come from Mozilla's Remote Settings (the "translations-models-v2" collection Firefox uses; the list is used only
 * after its content signature verified, engine/signature.js), are checked against their SHA-256, unpacked (zstd) and kept in this extension's IndexedDB. Page text never leaves this code.
 *
 * Runs in a dedicated Worker (Safari background page, engine/worker.js) or inside the extension service worker
 * (Chromium), loaded after shared/common.js and the vendor scripts (ENGINE_SCRIPTS in common.js). Classic script:
 * defines the global TranslatorEngine.
 *
 * Memory: Bergamot frees a model (TranslationModel.delete) unreliably inside a live instance (the next calls can trap
 * with "memory access out of bounds"), so models are never deleted one by one. At most MAX_LOADED_MODELS are kept;
 * when a translation needs another one, or after IDLE_RELEASE_MS without work, the whole WASM instance is dropped and
 * a new one is made (a few hundred ms), and the models are loaded again from IndexedDB.
 * All Bergamot work runs one job at a time through a small scheduler (high priority first, tabs round-robin).
 */
"use strict";

const ENGINE_CONST = {
  // The list (CORS-enabled, its ETag is the collection timestamp Mozilla signs) and the collection metadata that holds
  // the content signature. Both on the settings host; the signature's certificate chain comes from
  // ContentSignature.X5U_ORIGIN (engine/signature.js). /changeset would give both at once but sends no CORS header.
  COLLECTION_URL: "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2",
  RECORDS_URL: "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2/records",
  RECORDS_MAX_PAGES: 20,
  MAX_SIGNATURES: 4, // candidates tried from the collection's `signatures`
  CDN: "https://firefox-settings-attachments.cdn.mozilla.net/",
  MODEL_MAJOR: 3, // Firefox's LANGUAGE_MODEL_MAJOR_VERSION_MIN/MAX for bergamot-translator 4.x
  RECORDS_MAX_AGE_MS: 24 * 3600 * 1000, // older: answer from the saved list and refresh it in the background
  RECORDS_TIMEOUT_MS: 8000,
  RECORDS_RETRY_MS: 3600 * 1000, // after a failed refresh, wait this long before the next background try
  // A pair plus its pivot pair. Measured (gate 2026-11-25): ~156 MB of WASM heap per active tiny model, most of it
  // Marian's workspace (128 MB, "workspace" below) plus the ~20 MB model; ~330 MB for a pivot route.
  MAX_LOADED_MODELS: 2,
  IDLE_RELEASE_MS: 5 * 60 * 1000, // drop the WASM instance (and its memory) after this long without translating
  ALIGN: { model: 256, lex: 64, vocab: 64, srcvocab: 64, trgvocab: 64 },
  PIVOT: "en",
  DB: "translator",
};

/** Mozilla's version order: 3.0a1 < 3.0 < 3.1 (like Services.vc.compare for these simple versions). */
function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)(?:([a-z]+)(\d*))?$/.exec(v) || [];
    return [+m[1] || 0, +m[2] || 0, m[3] ? m[3] : "~", +m[4] || 0]; // "~" sorts after letters: release > pre-release
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** Remote Settings filter expressions seen in the collection. We are "desktop, release channel"; unknown ones are skipped. */
function recordAllowed(r) {
  const f = (r.filter_expression || "").trim();
  return f === "" || f === "env.appinfo.OS != 'Android'";
}

/** "da-en" -> ["da","en"]; codes can hold a hyphen ("zh-Hans-en", "en-zh-Hant"). */
function splitPair(key) {
  const p = String(key).split("-");
  if (p.length === 2) return p;
  if (p.length === 3) return /^[A-Z][a-z]{3}$/.test(p[1]) ? [`${p[0]}-${p[1]}`, p[2]] : [p[0], `${p[1]}-${p[2]}`];
  if (p.length === 4) return [`${p[0]}-${p[1]}`, `${p[2]}-${p[3]}`];
  return [key, ""];
}

/** A file set that Bergamot can load: a model and either one vocab or a source and a target vocab. */
function loadableSet(files) {
  const types = new Set(files.map((f) => f.fileType));
  return types.has("model") && (types.has("vocab") || (types.has("srcvocab") && types.has("trgvocab")));
}

const nameOf = (code) => (typeof langNames === "function" ? langNames(code) : code);
const sizeOf = (bytes) => (typeof fmtMB === "function" ? fmtMB(bytes) : `${Math.round(bytes / 1e6)} MB`);

/** An Error whose message is meant for the user; the technical cause is logged separately. */
function userError(text, cause) {
  const e = new Error(text);
  if (cause) e.cause = cause;
  return e;
}

/* ---------- IndexedDB ---------- */
function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(ENGINE_CONST.DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("kv");
      db.createObjectStore("fileInfo", { keyPath: "id" });
      db.createObjectStore("fileData");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idbReq(req) {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}
function idbDone(tx) {
  return new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error); });
}

async function sha256Hex(buf) {
  const d = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

class TranslatorEngine {
  constructor({ vendorUrl, log } = {}) {
    this.vendorUrl = vendorUrl; // where the bundled .wasm files live (engine/vendor/)
    this.log = log || (() => {});
    this.dbPromise = null;
    this.bergamot = null;
    this.bergamotPromise = null;
    this.service = null;
    this.wasmBytes = null; // bergamot-translator.wasm, kept for new instances
    this.models = new Map(); // "da-en@3.0" -> TranslationModel, in the current instance
    this.downloads = new Map(); // "da-en" -> Promise
    this.installedPromise = null; // cached installedFiles()
    this.pairsCache = null; // { list, pairs }
    this.records = null; // { fetchedAt, list }
    this.recordsPromise = null; // the one refresh in flight
    this.recordsRetryAt = 0;
    this.recordsError = null;
    this.detector = null;
    this.detectorPromise = null;
    this.instances = 0; // WASM instances made so far (tests, logs)
    this.jobs = []; // waiting Bergamot jobs
    this.running = false;
    this.served = new Map(); // tab -> tick of its last job (round-robin)
    this.tick = 0;
    this.seq = 0;
    this.idleTimer = 0;
  }

  db() { return (this.dbPromise ||= idbOpen()); }

  /* ---------- model records ---------- */
  /**
   * The model list. Stale-while-revalidate: a saved list is answered at once, even when older than a day; the refresh
   * then runs in the background (one at a time, with a timeout, and not again for an hour after a failure), so a bad
   * network never holds up a translation with installed models. Only `refresh` (Languages page) waits for it.
   * Only lists whose content signature verified are saved or used: a list saved by an older version (no `verified`)
   * is ignored like a missing one; installed models keep working without any list.
   */
  async loadRecords({ refresh = false } = {}) {
    const db = await this.db();
    if (!this.records) {
      const saved = await idbReq(db.transaction("kv").objectStore("kv").get("records")) || null;
      this.records = saved && saved.verified === true && Array.isArray(saved.list) ? saved : null;
    }
    if (!this.records) {
      // No usable list: don't fetch again on every call after a failure (an hour after a list that did not verify,
      // a minute after a network error or an unreadable chain); the Languages page's Refresh always tries.
      const e = this.recordsError;
      if (!refresh && e && Date.now() - e.at < (e.hold || 60 * 1000)) throw e;
      await this.#refreshRecords();
      return this.records.list;
    }
    if (refresh) {
      try { await this.#refreshRecords(); } catch (e) { this.log("model list refresh failed, using the saved list:", e.cause ? e.cause.message : e.message); }
    } else if (Date.now() - this.records.fetchedAt > ENGINE_CONST.RECORDS_MAX_AGE_MS && Date.now() >= this.recordsRetryAt) {
      this.#refreshRecords().catch((e) => this.log("model list refresh failed, using the saved list:", e.cause ? e.cause.message : e.message));
    }
    return this.records.list;
  }

  /** What the Languages page should say about the list: null, or the last refresh's failure in one line. */
  listNotice() {
    const e = this.recordsError;
    return e ? e.message : null;
  }

  /** GET with the refresh timeout. */
  async #get(url) {
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ENGINE_CONST.RECORDS_TIMEOUT_MS) : undefined;
    const res = await fetch(url, { cache: "no-cache", signal, credentials: "omit" });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return res;
  }

  /** Records, their timestamp (the ETag) and the collection's signatures; `bust` adds a cache key (CDN skew retry). */
  async #fetchList(bust) {
    const q = bust ? `?_expected=${bust}` : "";
    let res = await this.#get(ENGINE_CONST.RECORDS_URL + q);
    const m = /^(?:W\/)?"?(\d{1,15})"?$/.exec(res.headers.get("ETag") || "");
    if (!m) throw new Error("model list without a timestamp");
    const records = [];
    for (let page = 1; ; page++) {
      const body = await res.json();
      if (!body || !Array.isArray(body.data)) throw new Error("model list is not a list");
      records.push(...body.data);
      const next = res.headers.get("Next-Page");
      if (!next) break;
      // Kinto paginates with a Next-Page URL; follow it only on the same collection.
      if (page >= ENGINE_CONST.RECORDS_MAX_PAGES || !next.startsWith(ENGINE_CONST.RECORDS_URL + "?")) {
        throw new ContentSignature.SignatureError("paging", "model list paging leaves the collection");
      }
      res = await this.#get(next);
    }
    if (!records.length) throw new Error("empty model list");
    const meta = await (await this.#get(ENGINE_CONST.COLLECTION_URL + q)).json();
    const data = (meta && meta.data) || {};
    // Like Firefox: every entry of `signatures` is a candidate (Mozilla lists more than one around key rotations),
    // `signature` when there is no list.
    const signatures = (Array.isArray(data.signatures) && data.signatures.length ? data.signatures : [data.signature])
      .filter((x) => x && typeof x === "object").slice(0, ENGINE_CONST.MAX_SIGNATURES);
    if (!signatures.length) throw new ContentSignature.SignatureError("input", "collection without a signature");
    const modified = /^\d{1,15}$/.test(String(data.last_modified)) ? Number(data.last_modified) : 0;
    return { records, timestamp: Number(m[1]), signatures, modified };
  }

  /** The PEM chain named by a signature (kept for this session: each chain file name is unique). */
  async #chain(x5u) {
    if (!ContentSignature.chainUrlAllowed(x5u)) throw new ContentSignature.SignatureError("x5u", "certificate chain is not on Mozilla's content-signature host");
    this.chains ||= new Map();
    if (!this.chains.has(x5u)) {
      let text;
      try { text = await (await this.#get(x5u)).text(); }
      catch (e) { throw new ContentSignature.SignatureError("chain-fetch", `certificate chain not loaded (${e && e.message})`); }
      if (text.length > 64 * 1024) throw new ContentSignature.SignatureError("chain-length", "certificate chain too large");
      if (this.chains.size >= ENGINE_CONST.MAX_SIGNATURES) this.chains.clear();
      this.chains.set(x5u, text);
    }
    return this.chains.get(x5u);
  }

  /** Does one of the list's signatures verify? Throws the most telling refusal when none does. */
  async #check(g) {
    const errors = [];
    for (const signature of g.signatures) {
      try {
        await ContentSignature.verify({ records: g.records, timestamp: g.timestamp, signature, chainPem: await this.#chain(signature.x5u) });
        return;
      } catch (e) {
        if (!(e instanceof ContentSignature.SignatureError)) throw e;
        errors.push(e);
      }
    }
    throw errors.find((e) => e.reason === "signature") || errors[0];
  }

  /** A verified list, or throws (SignatureError for a list that did not verify). */
  async #verifiedList() {
    let got = await this.#fetchList();
    try {
      await this.#check(got);
    } catch (e) {
      // The list and the metadata are cached separately by Mozilla's CDN, so right after Mozilla publishes a change
      // they can disagree for a while: ask once more past the cache (a key neither response has had yet).
      if (!(e instanceof ContentSignature.SignatureError) || e.reason !== "signature") throw e;
      got = await this.#fetchList(Math.max(got.timestamp, got.modified) + 1);
      await this.#check(got);
    }
    if (this.records && this.records.timestamp && got.timestamp < this.records.timestamp) {
      throw new ContentSignature.SignatureError("rollback", "list is older than the saved one");
    }
    return got;
  }

  #refreshRecords() {
    return (this.recordsPromise ||= (async () => {
      try {
        // Verify first, then save (never persist a list before its signature checked out).
        const { records: list, timestamp } = await this.#verifiedList();
        this.records = { fetchedAt: Date.now(), list, timestamp, verified: true };
        this.recordsRetryAt = 0;
        this.recordsError = null;
        const db = await this.db();
        const tx = db.transaction("kv", "readwrite");
        tx.objectStore("kv").put(this.records, "records");
        await idbDone(tx);
      } catch (e) {
        this.recordsRetryAt = Date.now() + ENGINE_CONST.RECORDS_RETRY_MS;
        const unverified = e instanceof ContentSignature.SignatureError;
        const chain = unverified && e.reason === "chain-fetch";
        if (typeof console !== "undefined") console.warn(unverified ? "[engine] model list not verified:" : "[engine] model list:", e && e.message);
        const saved = this.records ? "; using the saved list." : ", so no language models can be downloaded now. Installed languages keep working.";
        const err = chain
          // Safari: the extension reads the chain only where it has website access (all websites, or this host).
          ? userError(`Couldn't read the certificate chain from ${new URL(ContentSignature.X5U_ORIGIN).host} to verify Mozilla's model list${saved} Allow the extension on that website (or on every website) in Safari's settings, then press Refresh.`, e)
          : unverified
            ? userError(this.records ? "Mozilla's model list could not be verified; using the saved list."
              : "Mozilla's model list could not be verified, so no language models can be downloaded now. Installed languages keep working. Try again later.", e)
            : userError(this.records ? "Couldn't reach Mozilla to refresh the model list; using the saved list."
              : "Can't reach Mozilla to get the list of language models. Check the connection and try again.", e);
        err.unverified = unverified;
        err.reason = unverified ? e.reason : "network";
        err.hold = unverified && !chain ? ENGINE_CONST.RECORDS_RETRY_MS : 60 * 1000;
        err.at = Date.now();
        this.recordsError = err;
        throw err;
      } finally {
        this.recordsPromise = null;
      }
    })());
  }

  /** Best record set per language pair: newest allowed version with major MODEL_MAJOR. */
  async pairs() {
    const list = await this.loadRecords();
    if (this.pairsCache && this.pairsCache.list === list) return this.pairsCache.pairs;
    const groups = new Map(); // "da-en@3.0" -> records
    for (const r of list) {
      if (!recordAllowed(r) || parseInt(r.version, 10) !== ENGINE_CONST.MODEL_MAJOR) continue;
      const key = `${r.sourceLanguage}-${r.targetLanguage}`;
      const g = groups.get(key) || new Map();
      const files = g.get(r.version) || [];
      files.push(r);
      g.set(r.version, files);
      groups.set(key, g);
    }
    const pairs = new Map();
    for (const [key, byVersion] of groups) {
      const versions = [...byVersion.keys()].sort(compareVersions).reverse();
      for (const v of versions) {
        const files = byVersion.get(v);
        if (!loadableSet(files)) continue;
        const [from, to] = [files[0].sourceLanguage, files[0].targetLanguage];
        pairs.set(key, {
          from, to, version: v, architecture: files[0].architecture, files,
          downloadSize: files.reduce((s, f) => s + f.attachment.size, 0),
          size: files.reduce((s, f) => s + f.decompressedSize, 0),
        });
        break;
      }
    }
    this.pairsCache = { list, pairs };
    return pairs;
  }

  /**
   * Installed pairs: per pair the newest version whose files are all on disk (checked by id and hash). It is used
   * even when Mozilla lists a newer one (updates come only from the Languages page) or no longer lists the pair.
   * `listed`: pairs() when available, to know a listed version's full file set.
   */
  async installedPairs(listed) {
    const installed = await this.installedFiles();
    const byPair = new Map(); // "da-en" -> Map(version -> [fileInfo])
    for (const i of installed.values()) {
      const g = byPair.get(i.pair) || new Map();
      const v = g.get(i.version) || [];
      v.push(i);
      g.set(i.version, v);
      byPair.set(i.pair, g);
    }
    const out = new Map();
    for (const [key, byVersion] of byPair) {
      const l = listed && listed.get(key);
      for (const v of [...byVersion.keys()].sort(compareVersions).reverse()) {
        const files = byVersion.get(v);
        // A listed version must be complete (a download of it may have stopped half-way); otherwise a loadable set.
        const complete = l && l.version === v
          ? l.files.every((f) => files.some((i) => i.id === f.id && i.hash === (f.decompressedHash || f.attachment.hash)))
          : loadableSet(files);
        if (!complete) continue;
        const [from, to] = files[0].from ? [files[0].from, files[0].to] : splitPair(key);
        out.set(key, { from, to, version: v, files, installed: true, size: files.reduce((s, f) => s + f.size, 0) });
        break;
      }
    }
    return out;
  }

  /** Pairs for from → to: [], [pair] or [pair, pair] (via the pivot), each the installed version if any, or null. */
  async #resolve(from, to) {
    if (from === to) return [];
    let listed, listErr = null;
    try { listed = await this.pairs(); } catch (e) { listed = new Map(); listErr = e; }
    const inst = await this.installedPairs(listed);
    const get = (f, t) => inst.get(`${f}-${t}`) || listed.get(`${f}-${t}`) || null;
    const P = ENGINE_CONST.PIVOT;
    let route = null;
    if (get(from, to)) route = [get(from, to)];
    else if (from !== P && to !== P && get(from, P) && get(P, to)) route = [get(from, P), get(P, to)];
    if (!route && listErr) throw listErr;
    return route;
  }

  /** For the popup and the background: how from → to would be translated and what it still needs to download. */
  async route({ from, to }) {
    const r = await this.#resolve(from, to);
    if (!r) return { route: null };
    return {
      route: r.map((p) => ({ from: p.from, to: p.to, version: p.version, installed: !!p.installed, downloadSize: p.installed ? 0 : p.downloadSize })),
      via: r.length > 1 ? ENGINE_CONST.PIVOT : null,
      need: r.reduce((s, p) => s + (p.installed ? 0 : p.downloadSize), 0),
    };
  }

  /** Everything the UI needs: languages, pairs, what's installed. */
  async languages({ refresh = false } = {}) {
    let pairs;
    try {
      if (refresh) await this.loadRecords({ refresh: true });
      pairs = await this.pairs();
    } catch (e) {
      if (!this.recordsError) throw e;
      pairs = new Map(); // no usable list: still show (and let the user delete) what is installed; notice says why
    }
    const installed = await this.installedFiles();
    const inst = await this.installedPairs(pairs);
    const sizeOn = (key) => [...installed.values()].filter((i) => i.pair === key).reduce((s, i) => s + i.size, 0);
    const out = [];
    for (const [key, p] of pairs) {
      const have = inst.get(key);
      const any = [...installed.values()].some((i) => i.pair === key);
      out.push({
        from: p.from, to: p.to, version: p.version, architecture: p.architecture,
        downloadSize: p.downloadSize, size: p.size,
        installed: !!have, installedVersion: have ? have.version : null, partial: !have && any,
        installedSize: sizeOn(key),
        outdated: !!have && compareVersions(have.version, p.version) < 0,
      });
    }
    // Pairs no longer offered by Mozilla: usable when complete, and can be deleted.
    for (const key of new Set([...installed.values()].map((i) => i.pair))) {
      if (pairs.has(key)) continue;
      const have = inst.get(key);
      const [from, to] = have ? [have.from, have.to] : splitPair(key);
      const any = [...installed.values()].find((i) => i.pair === key);
      out.push({ from, to, version: have ? have.version : any.version, installedVersion: have ? have.version : null,
        installed: !!have, partial: !have, size: 0, downloadSize: 0, installedSize: sizeOn(key), orphan: true });
    }
    const fetchedAt = this.records ? this.records.fetchedAt : 0;
    return { pairs: out, fetchedAt, pivot: ENGINE_CONST.PIVOT, listed: !!this.records, notice: this.listNotice(),
      noticeReason: this.recordsError ? this.recordsError.reason : null };
  }

  /** fileInfo of every stored file, by id (cached; dropped whenever files are written or deleted). */
  installedFiles() {
    return (this.installedPromise ||= (async () => {
      const db = await this.db();
      const all = await idbReq(db.transaction("fileInfo").objectStore("fileInfo").getAll());
      return new Map(all.map((i) => [i.id, i]));
    })().catch((e) => { this.installedPromise = null; throw e; }));
  }

  /* ---------- downloads ---------- */
  async ensureDownloaded(pair, onProgress) {
    const key = `${pair.from}-${pair.to}`;
    if (this.downloads.has(key)) return this.downloads.get(key);
    const p = this.#download(pair, onProgress).finally(() => this.downloads.delete(key));
    this.downloads.set(key, p);
    return p;
  }

  async #download(pair, onProgress) {
    const installed = await this.installedFiles();
    const hashOf = (f) => f.decompressedHash || f.attachment.hash;
    const missing = pair.files.filter((f) => !(installed.has(f.id) && installed.get(f.id).hash === hashOf(f)));
    if (!missing.length) return false;
    const total = missing.reduce((s, f) => s + f.attachment.size, 0);
    const what = `the ${nameOf(pair.from)} → ${nameOf(pair.to)} model (${sizeOf(total)})`;
    let done = 0;
    const report = (loaded) => onProgress && onProgress({ from: pair.from, to: pair.to, loaded: done + loaded, total });
    report(0);
    for (const f of missing) {
      let packed;
      try {
        const res = await fetch(ENGINE_CONST.CDN + f.attachment.location);
        if (!res.ok) throw new Error(`${f.name}: HTTP ${res.status}`);
        const chunks = [];
        let loaded = 0, lastReport = 0;
        const reader = res.body.getReader();
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          chunks.push(value);
          loaded += value.length;
          if (loaded - lastReport > 256 * 1024) { lastReport = loaded; report(loaded); }
        }
        packed = new Uint8Array(loaded);
        let off = 0;
        for (const c of chunks) { packed.set(c, off); off += c.length; }
      } catch (e) {
        if (typeof console !== "undefined") console.warn("[engine] download:", f.name, e && e.message);
        throw userError(`Couldn't download ${what} from Mozilla. Check the connection and try again.`, e);
      }
      const bad = () => userError(`The download of ${what} was damaged (checksum mismatch), so it wasn't saved. Try again later.`);
      if ((await sha256Hex(packed)) !== f.attachment.hash) throw bad();
      const data = f.attachment.mimetype === "application/zstd" || f.attachment.filename.endsWith(".zst")
        ? fzstd.decompress(packed) : packed;
      if (f.decompressedHash && (await sha256Hex(data)) !== f.decompressedHash) throw bad();
      const db = await this.db();
      const tx = db.transaction(["fileInfo", "fileData"], "readwrite");
      tx.objectStore("fileData").put(data.buffer.byteLength === data.length ? data.buffer : data.slice().buffer, f.id);
      tx.objectStore("fileInfo").put({
        id: f.id, name: f.name, pair: `${pair.from}-${pair.to}`, from: pair.from, to: pair.to, fileType: f.fileType,
        version: f.version, size: data.length, hash: hashOf(f), storedAt: Date.now(),
      });
      await idbDone(tx);
      this.installedPromise = null;
      done += f.attachment.size;
      report(0);
    }
    // Older versions of the same pair are replaced (only now that the new one is complete).
    await this.#deleteFiles((i) => i.pair === `${pair.from}-${pair.to}` && !pair.files.some((f) => f.id === i.id));
    return true;
  }

  async #deleteFiles(match) {
    const installed = await this.installedFiles();
    const ids = [...installed.values()].filter(match).map((i) => i.id);
    if (!ids.length) return 0;
    const db = await this.db();
    const tx = db.transaction(["fileInfo", "fileData"], "readwrite");
    for (const id of ids) { tx.objectStore("fileInfo").delete(id); tx.objectStore("fileData").delete(id); }
    try { await idbDone(tx); } finally { this.installedPromise = null; }
    return ids.length;
  }

  async remove({ from, to }, onProgress, meta) {
    const key = `${from}-${to}`;
    // A loaded model of this pair goes with the whole instance (never delete() a single model, see the top).
    await this.#exclusive({ ...meta, priority: "high" }, () => {
      if ([...this.models.keys()].some((k) => k.startsWith(`${key}@`))) this.#recycle("model removed");
    });
    return { removed: await this.#deleteFiles((i) => i.pair === key) };
  }

  /** Languages page: download (or update to) the version Mozilla lists now. */
  async download({ from, to }, onProgress) {
    const pairs = await this.pairs();
    const pair = pairs.get(`${from}-${to}`);
    if (!pair) throw userError(`Mozilla offers no model for ${nameOf(from)} → ${nameOf(to)}.`);
    await this.ensureDownloaded(pair, onProgress);
    return { ok: true };
  }

  /* ---------- scheduler: one Bergamot job at a time ---------- */
  /**
   * Runs fn when no other Bergamot job runs. Order: priority "high" (first screen, bubble, model loading) before
   * "normal"; within a class the tab served longest ago first (round-robin), then arrival order. Awaits inside fn
   * do not let another job in, so a model in use can never be dropped under a running job.
   */
  #exclusive(meta, fn) {
    return new Promise((resolve, reject) => {
      this.jobs.push({ fn, resolve, reject, prio: meta && meta.priority === "high" ? 0 : 1, tab: meta && meta.tab != null ? meta.tab : "", seq: ++this.seq });
      this.#next();
    });
  }

  #next() {
    if (this.running || !this.jobs.length) return;
    clearTimeout(this.idleTimer);
    const served = (t) => this.served.get(t) || 0;
    let best = 0;
    for (let i = 1; i < this.jobs.length; i++) {
      const a = this.jobs[i], b = this.jobs[best];
      if (a.prio !== b.prio ? a.prio < b.prio : served(a.tab) !== served(b.tab) ? served(a.tab) < served(b.tab) : a.seq < b.seq) best = i;
    }
    const job = this.jobs.splice(best, 1)[0];
    this.running = true;
    this.served.set(job.tab, ++this.tick);
    Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
      this.running = false;
      // Pick the next job one task later: requests that arrived while this (synchronous) job ran are still waiting
      // as message events, and must be in the queue before the choice is made.
      setTimeout(() => {
        if (this.running) return;
        if (this.jobs.length) { this.#next(); return; }
        this.served.clear();
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => { if (!this.running && !this.jobs.length && this.bergamot) this.#recycle("idle"); }, ENGINE_CONST.IDLE_RELEASE_MS);
      }, 0);
    });
  }

  /* ---------- Bergamot ---------- */
  initBergamot() {
    if (this.bergamot) return Promise.resolve(this.bergamot);
    if (this.bergamotPromise) return this.bergamotPromise;
    const fail = (e) => userError("The translation engine couldn't start. Try again, or restart Safari.", e);
    const p = this.bergamotPromise = (async () => {
      const t0 = performance.now();
      // New instances (after a recycle) start from the same bytes; V8 and JSC reuse their compiled code. (Handing
      // Emscripten a WebAssembly.compile'd module instead made translation up to 10x slower in Chromium.)
      if (!this.wasmBytes) this.wasmBytes = await (await fetch(this.vendorUrl + "bergamot-translator.wasm")).arrayBuffer();
      const bergamot = await new Promise((resolve, reject) => {
        const mod = loadBergamot({
          INITIAL_MEMORY: 41_943_040, // Firefox's value: start at 40 MiB and let it grow
          print: (m) => this.log("bergamot:", m),
          printErr: (m) => this.log("bergamot err:", m),
          onAbort: (why) => reject(fail(new Error(String(why)))),
          onRuntimeInitialized: async () => { await Promise.resolve(); resolve(mod); },
          wasmBinary: this.wasmBytes,
        });
      });
      const service = new bergamot.BlockingService({ cacheSize: 0 });
      if (this.bergamotPromise === p) {
        this.service = service;
        this.bergamot = bergamot;
        this.instances++;
        this.log(`engine ready in ${Math.round(performance.now() - t0)} ms (instance ${this.instances})`);
      }
      return bergamot;
    })().catch((e) => { if (this.bergamotPromise === p) this.bergamotPromise = null; throw e; });
    return p;
  }

  /** Drop the WASM instance with every model in it; the garbage collector frees its memory. */
  #recycle(why) {
    if (!this.bergamot && !this.bergamotPromise) return;
    this.log(`engine instance dropped (${why}); ${this.models.size} model(s) unloaded`);
    clearTimeout(this.idleTimer);
    this.models.clear();
    this.service = null;
    this.bergamot = null;
    this.bergamotPromise = null;
  }

  /** Loads the models of a route into the current instance (inside #exclusive). */
  async #models(route) {
    const keys = route.map((p) => `${p.from}-${p.to}@${p.version}`);
    const missing = keys.filter((k) => !this.models.has(k));
    if (missing.length && this.models.size + missing.length > ENGINE_CONST.MAX_LOADED_MODELS) this.#recycle("another language pair");
    const B = await this.initBergamot();
    const out = [];
    for (let i = 0; i < route.length; i++) {
      if (!this.models.has(keys[i])) this.models.set(keys[i], await this.#loadModel(B, route[i]));
      out.push(this.models.get(keys[i]));
    }
    return out;
  }

  async #loadModel(B, pair) {
    const t0 = performance.now();
    const db = await this.db();
    const tx = db.transaction("fileData");
    const store = tx.objectStore("fileData");
    const buffers = {};
    await Promise.all(pair.files.map(async (f) => {
      const buf = await idbReq(store.get(f.id));
      if (!buf) throw userError(`The ${nameOf(pair.from)} → ${nameOf(pair.to)} model is incomplete on this Mac. Delete it on the Languages page and download it again.`);
      buffers[f.fileType] = { buf, name: f.name };
    }));
    const mem = {};
    for (const [type, { buf }] of Object.entries(buffers)) {
      const a = new B.AlignedMemory(buf.byteLength, ENGINE_CONST.ALIGN[type]);
      a.getByteArrayView().set(new Uint8Array(buf));
      mem[type] = a;
    }
    const vocabs = new B.AlignedMemoryList();
    if (mem.vocab) vocabs.push_back(mem.vocab);
    else { vocabs.push_back(mem.srcvocab); vocabs.push_back(mem.trgvocab); }
    // Same settings as Firefox's translations-engine.worker.js. "workspace" is Marian's scratch memory in MB.
    const cfg = {
      "beam-size": "1", normalize: "1.0", "word-penalty": "0", "max-length-break": "128",
      "mini-batch-words": "1024", workspace: "128", "max-length-factor": "2.0", "skip-cost": "true",
      "cpu-threads": "0", quiet: "true", "quiet-translation": "true",
      "gemm-precision": buffers.model.name.endsWith("intgemm8.bin") ? "int8shiftAll" : "int8shiftAlphaAll",
      alignment: "soft",
    };
    const indent = "            ";
    const config = "\n" + Object.entries(cfg).map(([k, v]) => `${indent}${k}: ${v}\n`).join("") + indent;
    const model = new B.TranslationModel(pair.from, pair.to, config, mem.model, mem.lex || null, vocabs, null);
    this.log(`model ${pair.from}-${pair.to} ${pair.version} loaded in ${Math.round(performance.now() - t0)} ms`);
    return model;
  }

  /** Route for a translation; downloads only pairs with no complete version on disk (`allowDownload`). */
  async #prepared(from, to, onProgress, { allowDownload }) {
    const route = await this.#resolve(from, to);
    if (!route) throw userError(`There is no language model for ${nameOf(from)} → ${nameOf(to)} yet.`);
    if (route.every((p) => p.installed)) return route;
    if (!allowDownload) throw userError(`The ${nameOf(from)} → ${nameOf(to)} model isn't downloaded yet.`);
    for (const pair of route) if (!pair.installed) await this.ensureDownloaded(pair, onProgress);
    const again = await this.#resolve(from, to);
    if (!again || !again.every((p) => p.installed)) throw userError(`The ${nameOf(from)} → ${nameOf(to)} model couldn't be saved. Try again.`);
    return again;
  }

  /** Download (if needed) and load the models for from → to. */
  async prepare({ from, to }, onProgress, meta) {
    const route = await this.#prepared(from, to, onProgress, { allowDownload: true });
    if (route.length) await this.#exclusive({ ...meta, priority: "high" }, () => this.#models(route));
    return { route: route.map((p) => [p.from, p.to]) };
  }

  /**
   * items: [{ text, html }]. Returns { texts, ms }. Leading/trailing whitespace is kept as in Firefox,
   * soft hyphens and C0 control characters are removed (they break tokenisation; NUL aborts the HTML parser),
   * empty items are passed through. args.priority "high": first screen or bubble.
   */
  async translate({ from, to, items, priority }, onProgress, meta) {
    // Queued at once (the route is resolved inside the job), so jobs that arrive together are ordered by priority.
    return this.#exclusive({ ...meta, priority: (meta && meta.priority) || priority }, async () => {
      const route = await this.#prepared(from, to, null, { allowDownload: false });
      if (!route.length) return { texts: items.map((i) => i.text), ms: 0 };
      const models = await this.#models(route);
      const B = this.bergamot;
      const out = new Array(items.length);
      const idx = [];
      const msgs = new B.VectorString();
      const opts = new B.VectorResponseOptions();
      const ws = [];
      items.forEach((it, i) => {
        const text = String(it.text == null ? "" : it.text);
        const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
        // eslint-disable-next-line no-control-regex
        const core = m[2].replace(/[\u00ad\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
        if (!core.trim()) { out[i] = text; return; }
        idx.push(i); ws.push([m[1], m[3]]);
        msgs.push_back(core);
        opts.push_back({ qualityScores: false, alignment: true, html: !!it.html });
      });
      const t0 = performance.now();
      let responses = null;
      try {
        if (idx.length) {
          responses = models.length === 1
            ? this.service.translate(models[0], msgs, opts)
            : this.service.translateViaPivoting(models[0], models[1], msgs, opts);
          for (let j = 0; j < idx.length; j++) out[idx[j]] = ws[j][0] + responses.get(j).getTranslatedText() + ws[j][1];
        }
      } catch (e) {
        // After a trap or abort the instance's state is unknown: start a fresh one for the next job.
        if (typeof console !== "undefined") console.warn("[engine] translate:", e && e.message);
        this.#recycle("engine error");
        throw userError("The translation engine stopped on this text. Try again.", e);
      } finally {
        try { msgs.delete(); opts.delete(); if (responses) responses.delete(); } catch { /* instance gone */ }
      }
      return { texts: out, ms: Math.round(performance.now() - t0) };
    });
  }

  /* ---------- language detection (fastText lid.176, as Firefox used before its move to CLD2) ---------- */
  async initDetector() {
    if (this.detector) return this.detector;
    return (this.detectorPromise ||= (async () => {
      const [wasm, model] = await Promise.all(["fasttext.wasm", "lid.176.ftz"].map(async (f) =>
        new Uint8Array(await (await fetch(this.vendorUrl + f)).arrayBuffer())));
      await new Promise((resolve) => { addOnPostRun(resolve); loadFastText({ wasmBinary: wasm }); });
      const ft = new FastText(fastTextModule);
      this.detector = ft.loadModelBinary(model);
      return this.detector;
    })().catch((e) => { this.detectorPromise = null; throw e; }));
  }

  /** Returns { lang, confidence, top: [[lang, p], ...] }; lang codes as in the model list (nb, zh-Hans …). */
  async detect({ text }) {
    const model = await this.initDetector();
    const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 4000);
    if (!clean) return { lang: null, confidence: 0, top: [] };
    const res = model.predict(clean, 3, 0.0);
    const top = [];
    for (let i = 0; i < res.size(); i++) {
      const [p, label] = res.get(i);
      top.push([TranslatorEngine.mapFastTextLabel(label.replace("__label__", "")), p]);
    }
    if (res.delete) res.delete();
    return { lang: top[0] ? top[0][0] : null, confidence: top[0] ? top[0][1] : 0, top };
  }

  static mapFastTextLabel(code) {
    return { no: "nb", zh: "zh-Hans", sh: "hr", iw: "he", in: "id", tl: "tl" }[code] || code;
  }
}

if (typeof module !== "undefined") module.exports = { TranslatorEngine, compareVersions, recordAllowed, splitPair };
