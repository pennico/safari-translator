// Content signature of Mozilla's model list (extension/engine/signature.js), without a browser or the network.
// Part 1 checks the real list, signature and chain captured on 2027-01-01 (fixtures/signature/, unedited); part 2
// builds certificate chains at test time (keys made by WebCrypto for this run only, never stored) so that every
// chain rule can be broken on its own, each next to a positive control that differs only in the broken property.
// usage: node test-signature.mjs   (summary in out/test-signature.json)
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const CS = require("../extension/engine/signature.js");
const { subtle } = globalThis.crypto;

const fx = (f) => new URL(`fixtures/signature/${f}`, import.meta.url);
const RECORDS = JSON.parse(readFileSync(fx("records.json"), "utf8")).data;
const SIG = JSON.parse(readFileSync(fx("collection.json"), "utf8")).data.signature;
const CHAIN = readFileSync(fx("chain.pem"), "utf8");
const CAPTURE = JSON.parse(readFileSync(fx("capture.json"), "utf8"));
const TS = Number(/\d+/.exec(CAPTURE.recordsEtag)[0]);
const NOW = Date.parse(CAPTURE.capturedAt);
const DAY = 86400e3;

/* ---------- reporting (as unit.mjs) ---------- */
const results = [];
const report = (name, ok, detail = "") => {
  results.push({ name, ok, detail: ok ? undefined : detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — ${detail}`}`);
};
const eq = (name, got, want) => report(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
/** `fn` must reject with a SignatureError whose reason is one of `want` (a string or a list). */
async function refuses(name, fn, want) {
  const wants = [].concat(want);
  try {
    const v = await fn();
    report(name, false, `accepted (resolved ${v && v.constructor ? v.constructor.name : v}), want refusal "${wants.join('" or "')}"`);
  } catch (e) {
    if (!(e instanceof CS.SignatureError)) return report(name, false, `threw ${e && e.name}: ${e && e.message}, not a SignatureError`);
    report(name, wants.includes(e.reason), `reason "${e.reason}" (${e.message}), want "${wants.join('" or "')}"`);
  }
}
async function accepts(name, fn) {
  try {
    const v = await fn();
    report(name, v === true || (v && v.type === "public"), `resolved ${v}`);
  } catch (e) {
    report(name, false, `refused: ${e && e.reason} (${e && e.message})`);
  }
}

/* ---------- small helpers ---------- */
const clone = (x) => structuredClone(x);
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const b64 = (u8) => Buffer.from(u8).toString("base64");
const b64url = (u8) => Buffer.from(u8).toString("base64url");
const pem = (ders) => ders.map((d) => `-----BEGIN CERTIFICATE-----\n${b64(d).replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`).join("");
const sha256Hex = async (u8) => Buffer.from(await subtle.digest("SHA-256", u8)).toString("hex");

/* ---------- minimal DER encoder ---------- */
const derLen = (n) => {
  if (n < 0x80) return Uint8Array.of(n);
  const b = [];
  for (; n; n = Math.floor(n / 256)) b.unshift(n & 0xff);
  return Uint8Array.of(0x80 | b.length, ...b);
};
const tlv = (tag, ...body) => { const b = concat(...body); return concat(Uint8Array.of(tag), derLen(b.length), b); };
const SEQ = (...k) => tlv(0x30, ...k);
const SET = (...k) => tlv(0x31, ...k);
const NULL = () => Uint8Array.of(0x05, 0x00);
const BOOL = (v) => tlv(0x01, Uint8Array.of(v ? 0xff : 0x00));
const OCTETS = (b) => tlv(0x04, b);
const UTF8 = (s) => tlv(0x0c, new TextEncoder().encode(s));
const PRINTABLE = (s) => tlv(0x13, new TextEncoder().encode(s));
const CTX = (n, ...k) => tlv(0xa0 | n, ...k); // [n] EXPLICIT / constructed
const IMPLICIT = (n, bytes) => tlv(0x80 | n, bytes); // [n] IMPLICIT primitive
/** Non-negative INTEGER from a number or big-endian bytes (minimal, sign byte added when needed). */
function INT(v) {
  let b = typeof v === "number" ? (() => { const a = []; do { a.unshift(v & 0xff); v = Math.floor(v / 256); } while (v); return Uint8Array.from(a); })() : v;
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  b = b.subarray(i);
  return tlv(0x02, b[0] & 0x80 ? concat(Uint8Array.of(0), b) : b);
}
function OID(s) {
  const a = s.split(".").map(Number);
  const out = [];
  for (const arc of [a[0] * 40 + a[1], ...a.slice(2)]) {
    const g = [];
    let v = arc;
    do { g.unshift(v & 0x7f); v = Math.floor(v / 128); } while (v);
    out.push(...g.map((x, i) => (i < g.length - 1 ? x | 0x80 : x)));
  }
  return tlv(0x06, Uint8Array.from(out));
}
const BITS = (bytes, unused = 0) => tlv(0x03, Uint8Array.of(unused), bytes);
/** KeyUsage bits (0 = digitalSignature, 5 = keyCertSign, 6 = cRLSign) as a DER BIT STRING. */
function KEY_USAGE(bits) {
  const n = Math.max(...bits) + 1;
  const bytes = new Uint8Array(Math.ceil(n / 8));
  for (const b of bits) bytes[b >> 3] |= 0x80 >> (b & 7);
  return BITS(bytes, bytes.length * 8 - n);
}
const pad2 = (x) => String(x).padStart(2, "0");
function TIME(ms) { // UTCTime 1950-2049, GeneralizedTime otherwise (RFC 5280)
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const rest = `${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
  return y >= 1950 && y < 2050 ? tlv(0x17, new TextEncoder().encode(pad2(y % 100) + rest)) : tlv(0x18, new TextEncoder().encode(y + rest));
}
const NAME = (cn, o = "Forged Test Org") => SEQ(
  SET(SEQ(OID("2.5.4.6"), PRINTABLE("US"))),
  SET(SEQ(OID("2.5.4.10"), UTF8(o))),
  SET(SEQ(OID("2.5.4.3"), UTF8(cn))));
const EXT = (oid, critical, value) => SEQ(OID(oid), ...(critical ? [BOOL(true)] : []), OCTETS(value));

const O = {
  ecdsaSha384: "1.2.840.10045.4.3.3", rsaSha384: "1.2.840.113549.1.1.12",
  basicConstraints: "2.5.29.19", keyUsage: "2.5.29.15", extKeyUsage: "2.5.29.37", subjectAltName: "2.5.29.17",
  codeSigning: "1.3.6.1.5.5.7.3.3", serverAuth: "1.3.6.1.5.5.7.3.1", unknown: "1.3.6.1.4.1.55555.1.2",
};

/** WebCrypto's raw ECDSA r||s -> DER ECDSA-Sig-Value. */
function derEcdsa(raw) {
  const h = raw.length / 2;
  return SEQ(INT(raw.subarray(0, h)), INT(raw.subarray(h)));
}
async function sign(key, data) { // key = { kind: "ecdsa"|"rsa", privateKey }
  if (key.kind === "rsa") return new Uint8Array(await subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key.privateKey, data));
  return derEcdsa(new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-384" }, key.privateKey, data)));
}

/**
 * An X.509 v3 certificate. o: { subject, issuer (DER names), key (subject key), signer (issuer key), notBefore,
 * notAfter, ca (undefined = no basicConstraints, else its cA value), pathLen, keyUsage (bits or null), eku (OIDs or
 * null), san (dNSNames or null), extra ([{oid, critical, value}]) }.
 */
async function cert(o) {
  const alg = o.signer.kind === "rsa" ? SEQ(OID(O.rsaSha384), NULL()) : SEQ(OID(O.ecdsaSha384));
  const exts = [];
  if (o.ca !== undefined) exts.push(EXT(O.basicConstraints, true, SEQ(...(o.ca ? [BOOL(true)] : []), ...(o.pathLen != null ? [INT(o.pathLen)] : []))));
  if (o.keyUsage) exts.push(EXT(O.keyUsage, true, KEY_USAGE(o.keyUsage)));
  if (o.eku) exts.push(EXT(O.extKeyUsage, false, SEQ(...o.eku.map(OID))));
  if (o.san) exts.push(EXT(O.subjectAltName, false, SEQ(...o.san.map((n) => IMPLICIT(2, new TextEncoder().encode(n))))));
  for (const x of o.extra || []) exts.push(EXT(x.oid, x.critical, x.value));
  const tbs = SEQ(
    CTX(0, INT(2)),
    INT(o.serial ?? 1 + Math.floor(Math.random() * 2 ** 31)),
    alg,
    o.issuer,
    SEQ(TIME(o.notBefore), TIME(o.notAfter)),
    o.subject,
    o.key.spki,
    ...(exts.length ? [CTX(3, SEQ(...exts))] : []));
  return SEQ(tbs, alg, BITS(await sign(o.signer, tbs)));
}

async function ecKey(curve = "P-384") {
  const k = await subtle.generateKey({ name: "ECDSA", namedCurve: curve }, true, ["sign", "verify"]);
  return { kind: "ecdsa", ...k, spki: new Uint8Array(await subtle.exportKey("spki", k.publicKey)) };
}
async function rsaKey() {
  const k = await subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-384" }, true, ["sign", "verify"]);
  return { kind: "rsa", ...k, spki: new Uint8Array(await subtle.exportKey("spki", k.publicKey)) };
}

const KEYS = { root: await rsaKey(), int: await ecKey(), ee: await ecKey(), other: await ecKey(), otherRsa: await rsaKey(), p256: await ecKey("P-256") };
const ROOT_NAME = NAME("Forged Content Signing Root");
const INT_NAME = NAME("Forged Content Signing Intermediate");

/**
 * A forged chain root (RSA, signs the intermediate with sha384WithRSA) -> intermediate (P-384) -> end-entity (P-384),
 * valid at NOW and built the way Mozilla's is. `t` overrides fields per certificate: { root: {...}, int: {...},
 * ee: {...} }. Returns { ders, pem, rootSha256, ee (the signing key) }.
 */
async function forged(t = {}) {
  const root = await cert({ subject: ROOT_NAME, issuer: ROOT_NAME, key: KEYS.root, signer: KEYS.root,
    notBefore: NOW - 365 * DAY, notAfter: NOW + 3650 * DAY, ca: true, keyUsage: [5, 6], ...t.root });
  const int = await cert({ subject: INT_NAME, issuer: ROOT_NAME, key: KEYS.int, signer: KEYS.root,
    notBefore: NOW - 30 * DAY, notAfter: NOW + 365 * DAY, ca: true, pathLen: 0, keyUsage: [5, 6], eku: [O.codeSigning], ...t.int });
  const ee = await cert({ subject: NAME(CS.EE_NAME), issuer: INT_NAME, key: KEYS.ee, signer: KEYS.int,
    notBefore: NOW - 7 * DAY, notAfter: NOW + 30 * DAY, keyUsage: [0], eku: [O.codeSigning], san: [CS.EE_NAME], ...t.ee });
  const ders = [ee, int, root];
  return { ders, pem: pem(ders), rootSha256: await sha256Hex(root), ee: KEYS.ee };
}

/** The real records and timestamp, signed by the forged end-entity key (raw r||s, base64url). */
async function contentSig(key, bytes = CS.signedBytes(RECORDS, TS)) {
  return { ...SIG, signature: b64url(new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-384" }, key.privateKey, bytes))) };
}
const verifyForged = async (f, opts = {}) => CS.verify({ records: RECORDS, timestamp: TS, signature: opts.signature || await contentSig(f.ee),
  chainPem: opts.pem || f.pem, now: opts.now ?? NOW, rootSha256: "rootSha256" in opts ? opts.rootSha256 : f.rootSha256 });

/** A forged-chain refusal and its positive control (the same chain without the tampered property). */
async function forgedCase(name, tampered, control, want, opts = {}) {
  const c = await forged(control);
  await accepts(`${name}: control (${opts.controlNote || "without it"}) verifies`, () => verifyForged(c, opts.controlOpts));
  const t = await forged(tampered);
  await refuses(`${name} -> ${[].concat(want).join("|")}`, () => verifyForged(t, opts.tamperedOpts), want);
}

/* ================= part 1: the real list ================= */
const real = (over = {}) => CS.verify({ records: RECORDS, timestamp: TS, signature: SIG, chainPem: CHAIN, now: NOW, ...over });
const realDers = CS.pemChain(CHAIN);

// 1. the real list verifies
eq("real: chain has 3 certificates", realDers.length, 3);
eq("real: sha256(root DER) is the pinned ROOT_SHA256", await sha256Hex(realDers[2]), CS.ROOT_SHA256);
await accepts("real: list verifies at capturedAt with the real chain and the default root", () => real());
await accepts("real: timestamp as a digit string verifies too", () => real({ timestamp: String(TS) }));
eq("real: x5u is allowed", CS.chainUrlAllowed(SIG.x5u), true);

// 2. records and timestamp changed
{
  const r = clone(RECORDS); r[7].attachment.hash = r[7].attachment.hash.replace(/^./, (c) => (c === "0" ? "1" : "0"));
  await refuses("real: one attachment.hash changed -> signature", () => real({ records: r }), "signature");
  const removed = RECORDS.filter((_, i) => i !== 100);
  await refuses("real: one record removed -> signature", () => real({ records: removed }), "signature");
  const added = [...clone(RECORDS), { ...clone(RECORDS[3]), id: "00000000-0000-4000-8000-000000000000" }];
  await refuses("real: a copy of a record with a new id added -> signature", () => real({ records: added }), "signature");
  await accepts("real: records reversed still verify (sorting is part of canonicalisation)", () => real({ records: [...RECORDS].reverse() }));
  const shuffled = [...RECORDS].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  await accepts("real: records in another order (by name) still verify", () => real({ records: shuffled }));
  const keysReordered = RECORDS.map((x) => Object.fromEntries(Object.entries(x).reverse()));
  await accepts("real: keys of every record in reverse order still verify", () => real({ records: keysReordered }));
  await refuses("real: timestamp + 1 -> signature", () => real({ timestamp: TS + 1 }), "signature");
  await refuses("real: timestamp - 1 -> signature", () => real({ timestamp: TS - 1 }), "signature");
  await refuses("real: timestamp with a leading zero -> signature", () => real({ timestamp: "0" + TS }), "signature");
  await refuses("real: timestamp not digits -> input", () => real({ timestamp: "17913x" }), "input");
  await refuses("real: records not a list -> input", () => real({ records: { data: RECORDS } }), "input");
  // A record flagged deleted is left out of the signed bytes (tombstones are never in the signed data), so an
  // injected one must not ride along with a verified list: the full record list Mozilla serves has no tombstones.
  const tomb = [...clone(RECORDS), { ...clone(RECORDS.find((x) => x.sourceLanguage === "sv" && x.fileType === "model")),
    id: "ffffffff-0000-4000-8000-000000000000", sourceLanguage: "da", version: "9.0", deleted: true }];
  {
    // Mozilla's metadata lists candidates in `signatures` (the engine tries each, like Firefox); in the capture the
    // second one does not match this list, so trying only one fixed entry would refuse a genuine list.
    const all = JSON.parse(readFileSync(fx("collection.json"), "utf8")).data.signatures || [];
    report("real: metadata has 2 entries in signatures", all.length === 2, `${all.length} entries`);
    if (all[0]) await accepts("real: signatures[0] verifies", () => real({ signature: all[0] }));
    if (all[1]) await refuses("real: signatures[1] does not match this list -> signature", () => real({ signature: all[1] }), "signature");
  }
  await refuses("real: an added record flagged deleted (unsigned) -> input", () => real({ records: tomb }), "input");
  await refuses("real: a signed record flagged deleted: false -> input", () => real({ records: RECORDS.map((r, i) => (i === 0 ? { ...r, deleted: false } : r)) }), "input");
  await refuses("real: a null record -> input (not a TypeError)", () => real({ records: [...RECORDS, null] }), "input");
  await refuses("real: a record without an id -> input", () => real({ records: [...RECORDS, { sourceLanguage: "da" }] }), "input");
}

// 3. the gate's swap: da->en records carry sv->en's attachments
{
  const r = clone(RECORDS);
  const pair = (s) => r.filter((x) => x.sourceLanguage === s && x.targetLanguage === "en");
  const da = pair("da"), sv = pair("sv");
  eq("swap: da->en and sv->en each have model, vocab, lex", [da.length, sv.length].join(), "3,3");
  for (const d of da) {
    const s = sv.find((x) => x.fileType === d.fileType);
    d.attachment = clone(s.attachment);
    d.decompressedHash = s.decompressedHash;
    d.decompressedSize = s.decompressedSize;
  }
  await refuses("swap: da->en records with sv->en attachments and hashes -> signature", () => real({ records: r }), "signature");
  const r2 = clone(RECORDS);
  const daModel = r2.find((x) => x.sourceLanguage === "da" && x.targetLanguage === "en" && x.fileType === "model");
  daModel.attachment.hash = RECORDS.find((x) => x.sourceLanguage === "sv" && x.targetLanguage === "en" && x.fileType === "model").attachment.hash;
  await refuses("swap: only the da->en model's attachment.hash swapped -> signature", () => real({ records: r2 }), "signature");
}

// 4. signature object
{
  const raw = Buffer.from(SIG.signature, "base64url");
  eq("sig: real signature is 96 bytes", raw.length, 96);
  const flipped = Buffer.from(raw); flipped[50] ^= 1;
  await refuses("sig: one bit flipped (96 bytes) -> signature", () => real({ signature: { ...SIG, signature: b64url(flipped) } }), "signature");
  const other = new Uint8Array(96); globalThis.crypto.getRandomValues(other); other[0] &= 0x7f; other[48] &= 0x7f;
  await refuses("sig: another random 96-byte base64url value -> signature", () => real({ signature: { ...SIG, signature: b64url(other) } }), "signature");
  const swapped = concat(raw.subarray(48), raw.subarray(0, 48)); // s||r
  await refuses("sig: r and s swapped -> signature", () => real({ signature: { ...SIG, signature: b64url(swapped) } }), "signature");
  await refuses("sig: truncated to 95 bytes -> signature-encoding", () => real({ signature: { ...SIG, signature: b64url(raw.subarray(0, 95)) } }), "signature-encoding");
  await refuses("sig: 97 bytes -> signature-encoding", () => real({ signature: { ...SIG, signature: b64url(concat(raw, Uint8Array.of(0))) } }), "signature-encoding");
  await refuses("sig: truncated text (last 4 chars cut) -> signature-encoding", () => real({ signature: { ...SIG, signature: SIG.signature.slice(0, -4) } }), "signature-encoding");
  await refuses("sig: not base64url ('!' inside) -> signature-encoding", () => real({ signature: { ...SIG, signature: "!" + SIG.signature.slice(1) } }), "signature-encoding");
  await refuses("sig: standard base64 ('+' and '/') -> signature-encoding", () => real({ signature: { ...SIG, signature: raw.toString("base64").replace(/[A-Za-z]/, "+") } }), "signature-encoding");
  await refuses("sig: empty -> signature-encoding", () => real({ signature: { ...SIG, signature: "" } }), "signature-encoding");
  await refuses("sig: not a string -> signature-encoding", () => real({ signature: { ...SIG, signature: 42 } }), "signature-encoding");
  await refuses("sig: mode p256ecdsa -> mode", () => real({ signature: { ...SIG, mode: "p256ecdsa" } }), "mode");
  await refuses("sig: mode missing -> mode", () => real({ signature: { ...SIG, mode: undefined } }), "mode");
  await refuses("sig: no signature object -> input", () => real({ signature: null }), "input");
  const path = new URL(SIG.x5u).pathname;
  for (const [what, x5u] of [
    ["another host", `https://evil.example${path}`],
    ["a look-alike host", `https://content-signature-2.cdn.mozilla.net.evil.example${path}`],
    ["http", `http://content-signature-2.cdn.mozilla.net${path}`],
    ["a query", `${SIG.x5u}?x=1`],
    ["a fragment", `${SIG.x5u}#x`],
    ["a port", `https://content-signature-2.cdn.mozilla.net:8443${path}`],
    ["credentials", `https://name:word${"@"}content-signature-2.cdn.mozilla.net${path}`],
    ["no path", "https://content-signature-2.cdn.mozilla.net/"],
    ["not a URL", "chain.pem"],
  ]) await refuses(`sig: x5u with ${what} -> x5u`, () => real({ signature: { ...SIG, x5u } }), "x5u");
  // The chain is passed in: the x5u only decides what is fetched, so the real chain still checks out under another path.
  await accepts("sig: x5u with another path on the host is allowed", () => real({ signature: { ...SIG, x5u: `${CS.X5U_ORIGIN}/other.chain` } }));
}

// 5. wrong root
{
  await refuses("root: real chain, another pinned rootSha256 -> root", () => real({ rootSha256: "00".repeat(32) }), "root");
  await refuses("root: real chain, pin in upper case (exact hex only) -> root", () => real({ rootSha256: CS.ROOT_SHA256.toUpperCase() }), "root");
  const f = await forged();
  const swappedRoot = pem([realDers[0], realDers[1], f.ders[2]]);
  await refuses("root: real EE + intermediate, root replaced by a self-signed forged root -> root", () => real({ chainPem: swappedRoot }), "root");
  await refuses("root: same, with the forged root pinned -> chain-name", () => real({ chainPem: swappedRoot, rootSha256: f.rootSha256 }), "chain-name");
  // A forged root carrying Mozilla's root name byte for byte: names chain, the intermediate's signature does not.
  const mozRootName = (() => { const c = CS.parseCertificate(realDers[2]); return new Uint8Array(c.subject); })();
  const lookAlike = await cert({ subject: mozRootName, issuer: mozRootName, key: KEYS.root, signer: KEYS.root,
    notBefore: NOW - 365 * DAY, notAfter: NOW + 3650 * DAY, ca: true, keyUsage: [5, 6] });
  const lookPem = pem([realDers[0], realDers[1], lookAlike]);
  await refuses("root: forged root with Mozilla's root name, default pin -> root", () => real({ chainPem: lookPem }), "root");
  await refuses("root: forged root with Mozilla's root name, pinned -> chain-signature", async () => real({ chainPem: lookPem, rootSha256: await sha256Hex(lookAlike) }), "chain-signature");
}

// 6. validity of the real chain
{
  const ee = CS.parseCertificate(realDers[0]);
  await refuses("time: real chain at 2027-02-01 -> expired", () => real({ now: Date.parse("2027-02-01T00:00:00Z") }), "expired");
  await refuses("time: real chain 1 s after the EE's notAfter -> expired", () => real({ now: ee.notAfter + 1000 }), "expired");
  await accepts("time: real chain exactly at the EE's notAfter verifies", () => real({ now: ee.notAfter }));
  await refuses("time: real chain 1 s before the EE's notBefore -> not-yet-valid", () => real({ now: ee.notBefore - 1000 }), "not-yet-valid");
}

// 7. chain shape
{
  const [ee, int, root] = realDers;
  await refuses("shape: reversed order (root first) -> root", () => real({ chainPem: pem([root, int, ee]) }), "root");
  await refuses("shape: intermediate and EE swapped -> ca (the EE in second place is no CA)", () => real({ chainPem: pem([int, ee, root]) }), "ca");
  await refuses("shape: only the EE -> chain-length", () => real({ chainPem: pem([ee]) }), "chain-length");
  await refuses("shape: EE + root (intermediate missing) -> chain-name", () => real({ chainPem: pem([ee, root]) }), "chain-name");
  await refuses("shape: root duplicated to 6 certificates -> chain-length", () => real({ chainPem: pem([ee, int, root, root, root, root]) }), "chain-length");
  await refuses("shape: EE, root, intermediate, root -> root (the pinned root only at the end)", () => real({ chainPem: pem([ee, root, int, root]) }), "root");
  await refuses("shape: EE, intermediate, root, root -> root (the pinned root only at the end)", () => real({ chainPem: pem([ee, int, root, root]) }), "root");
  await refuses("shape: EE, intermediate twice, root -> chain-name", () => real({ chainPem: pem([ee, int, int, root]) }), "chain-name");
  await refuses("shape: empty chain -> chain-length", () => real({ chainPem: "" }), "chain-length");
  await refuses("shape: chain not PEM -> chain-length", () => real({ chainPem: "hello" }), "chain-length");
}

// 8. canonical JSON (Firefox's CanonicalJSON.sys.mjs: jsesc json + lowercaseHex, sorted keys, -0)
{
  const c = CS.canonicalJSON;
  eq("json: keys sorted, no spaces", c({ b: 1, a: 2, c: [1, 2] }), '{"a":2,"b":1,"c":[1,2]}');
  eq("json: nested objects sorted", c({ z: { y: 1, x: { b: 2, a: 1 } }, a: [{ d: 1, c: 2 }] }), '{"a":[{"c":2,"d":1}],"z":{"x":{"a":1,"b":2},"y":1}}');
  eq("json: keys sorted by UTF-16 units (B < a < b < é)", c({ b: 1, "é": 1, a: 1, B: 1 }), '{"B":1,"a":1,"b":1,"\\u00e9":1}');
  eq("json: integer-like keys sorted as strings", c({ 10: 1, 9: 1, 1: 1 }), '{"1":1,"10":1,"9":1}');
  eq("json: -0", c(-0), "-0");
  eq("json: 0", c(0), "0");
  eq("json: -0 and 0 in a list", c([-0, 0, 1.5, -2, 1e21]), "[-0,0,1.5,-2,1e+21]");
  eq("json: null, booleans", c([null, true, false]), "[null,true,false]");
  eq("json: é -> \\u00e9 (lowercase)", c("é"), '"\\u00e9"');
  eq("json: É -> \\u00c9 (lowercase hex)", c("\u00c9"), '"\\u00c9"');
  eq("json: astral 😀 -> surrogate pair escapes", c("😀"), '"\\ud83d\\ude00"');
  eq("json: lone surrogate -> \\ud800", c("\ud800"), '"\\ud800"');
  eq("json: DEL 0x7f -> \\u007f", c("\x7f"), '"\\u007f"');
  eq("json: control 0x1f -> \\u001f", c("\x1f"), '"\\u001f"');
  eq("json: NUL -> \\u0000", c("\0"), '"\\u0000"');
  eq("json: quote and backslash", c('a"b\\c'), '"a\\"b\\\\c"');
  eq("json: \\n \\r \\t \\b \\f short escapes", c("\n\r\t\b\f"), '"\\n\\r\\t\\b\\f"');
  eq("json: U+2028, U+FEFF escaped", c("\u2028\ufeff"), '"\\u2028\\ufeff"');
  eq("json: printable ASCII as is (/ < > & ' ~ space)", c("/<>&' ~"), '"/<>&\' ~"');
  eq("json: undefined object values dropped", c({ a: undefined, b: 1 }), '{"b":1}');
  eq("json: undefined array items -> null", c([undefined, 1, undefined]), "[null,1,null]");
  eq("json: non-ASCII keys escaped", c({ "ø": "å" }), '{"\\u00f8":"\\u00e5"}');
  eq("json: empty object and list", c({ a: {}, b: [] }), '{"a":{},"b":[]}');
  let threw = null;
  try { c({ f: () => 1 }); } catch (e) { threw = e.reason; }
  eq("json: a function is refused", threw, "json");
  const bytes = new TextDecoder().decode(CS.signedBytes([{ id: "b", x: 1 }, { id: "a", deleted: true }, { id: "a2", y: "é" }], 5));
  eq("json: signed bytes = prefix + sorted data without tombstones + last_modified string", bytes,
    'Content-Signature:\x00{"data":[{"id":"a2","y":"\\u00e9"},{"id":"b","x":1}],"last_modified":"5"}');
}

/* ================= part 2: forged chains ================= */
// 9. positive control
{
  const f = await forged();
  await accepts("forged: well-formed chain verifies with its own root pinned", () => verifyForged(f));
  await accepts("forged: verifyChain returns the EE key", () => CS.verifyChain(f.pem, { now: NOW, rootSha256: f.rootSha256 }));
  // 10. the same chain under Mozilla's root
  await refuses("forged: same chain with the default (Mozilla) root -> root", () => verifyForged(f, { rootSha256: undefined }), "root");
  // 17. the forged EE signs other bytes
  await refuses("forged: EE signs the list with timestamp + 1, checked against the real one -> signature",
    async () => verifyForged(f, { signature: await contentSig(f.ee, CS.signedBytes(RECORDS, TS + 1)) }), "signature");
  await refuses("forged: EE signs the list without the Content-Signature prefix -> signature",
    async () => verifyForged(f, { signature: await contentSig(f.ee, CS.signedBytes(RECORDS, TS).subarray(19)) }), "signature");
  await refuses("forged: content signed by the intermediate's key -> signature",
    async () => verifyForged(f, { signature: await contentSig(KEYS.int) }), "signature");
}

// 11. end-entity name
await forgedCase("name: EE SAN evil.example", { ee: { san: ["evil.example"] } }, {}, "name");
await forgedCase("name: EE SAN with Mozilla's name as a prefix", { ee: { san: [`${CS.EE_NAME}.evil`] } }, {}, "name");
await forgedCase("name: EE SAN with a subdomain of Mozilla's name", { ee: { san: [`x.${CS.EE_NAME}`] } }, {}, "name");
await forgedCase("name: EE without SAN (name only in CN)", { ee: { san: null } }, {}, "name");
await forgedCase("name: EE SAN in upper case", { ee: { san: ["evil.example"] } }, { ee: { san: [CS.EE_NAME.toUpperCase()] } }, "name",
  { controlNote: "upper-case SAN is accepted, names are case-insensitive" });

// 12. validity in forged chains
await forgedCase("time: expired EE (intermediate and root valid)", { ee: { notBefore: NOW - 60 * DAY, notAfter: NOW - DAY } }, {}, "expired");
await forgedCase("time: expired intermediate", { int: { notBefore: NOW - 400 * DAY, notAfter: NOW - DAY } }, {}, "expired");
await forgedCase("time: expired root", { root: { notBefore: NOW - 400 * DAY, notAfter: NOW - DAY } }, {}, "expired");
await forgedCase("time: intermediate not valid yet", { int: { notBefore: NOW + DAY } }, {}, "not-yet-valid");
await forgedCase("time: EE dated past 2049 (GeneralizedTime)", { ee: { notBefore: Date.parse("2051-01-01T00:00:00Z"), notAfter: Date.parse("2052-01-01T00:00:00Z") } },
  { ee: { notAfter: Date.parse("2051-01-01T00:00:00Z") } }, "not-yet-valid", { controlNote: "GeneralizedTime notAfter accepted" });

// 13. CA and usage rules
await forgedCase("ca: intermediate without basicConstraints", { int: { ca: undefined, pathLen: undefined } }, {}, "ca");
await forgedCase("ca: intermediate with basicConstraints cA false", { int: { ca: false, pathLen: undefined } }, {}, "ca");
await forgedCase("ca: EE that is a CA", { ee: { ca: true } }, { ee: { ca: false } }, "ca", { controlNote: "EE with basicConstraints cA false" });
await forgedCase("usage: intermediate keyUsage without keyCertSign", { int: { keyUsage: [0, 6] } }, { int: { keyUsage: null } }, "usage",
  { controlNote: "intermediate without keyUsage at all" });
await forgedCase("usage: EE with EKU serverAuth only", { ee: { eku: [O.serverAuth] } }, { ee: { eku: null } }, "usage",
  { controlNote: "EE without EKU at all" });
await forgedCase("usage: intermediate with EKU serverAuth only", { int: { eku: [O.serverAuth] } }, {}, "usage");
await forgedCase("usage: EE keyUsage without digitalSignature", { ee: { keyUsage: [5] } }, {}, "usage");
{
  // root -> intermediate (pathLen n) -> second intermediate -> EE: pathLen 0 forbids the second CA below it.
  const four = async (pathLen) => {
    const f = await forged({ int: { pathLen } });
    const [, int, root] = f.ders;
    const INT2 = NAME("Forged Second Intermediate");
    const int2 = await cert({ subject: INT2, issuer: INT_NAME, key: KEYS.other, signer: KEYS.int,
      notBefore: NOW - 30 * DAY, notAfter: NOW + 365 * DAY, ca: true, keyUsage: [5, 6], eku: [O.codeSigning] });
    const ee = await cert({ subject: NAME(CS.EE_NAME), issuer: INT2, key: KEYS.ee, signer: KEYS.other,
      notBefore: NOW - 7 * DAY, notAfter: NOW + 30 * DAY, keyUsage: [0], eku: [O.codeSigning], san: [CS.EE_NAME] });
    return { ...f, ders: [ee, int2, int, root], pem: pem([ee, int2, int, root]) };
  };
  await accepts("ca: two intermediates, upper one pathLen 1: control verifies", async () => verifyForged(await four(1)));
  await refuses("ca: two intermediates, upper one pathLen 0 -> ca", async () => verifyForged(await four(0)), "ca");
}

// 14. chaining
await forgedCase("chain: EE signed by another key (names still chain)", { ee: { signer: KEYS.other } }, {}, "chain-signature");
await forgedCase("chain: intermediate signed by another key than the root's", { int: { signer: KEYS.otherRsa } }, {}, "chain-signature");
await forgedCase("chain: EE issuer name differs from the intermediate's subject", { ee: { issuer: NAME("Someone Else") } }, {}, "chain-name");

// 15. extensions and keys
await forgedCase("ext: unknown critical extension in the EE", { ee: { extra: [{ oid: O.unknown, critical: true, value: NULL() }] } },
  { ee: { extra: [{ oid: O.unknown, critical: false, value: NULL() }] } }, "critical-extension", { controlNote: "same extension, not critical" });
await forgedCase("ext: unknown critical extension in the intermediate", { int: { extra: [{ oid: O.unknown, critical: true, value: NULL() }] } },
  { int: { extra: [{ oid: O.unknown, critical: false, value: NULL() }] } }, "critical-extension", { controlNote: "same extension, not critical" });
await forgedCase("ext: critical name constraints in the intermediate", { int: { extra: [{ oid: "2.5.29.30", critical: true, value: SEQ() }] } },
  { int: { extra: [{ oid: "2.5.29.30", critical: false, value: SEQ() }] } }, "critical-extension", { controlNote: "non-critical name constraints" });
await forgedCase("ext: duplicate extension in the EE", { ee: { extra: [{ oid: O.subjectAltName, critical: false, value: SEQ(IMPLICIT(2, new TextEncoder().encode(CS.EE_NAME))) }] } },
  {}, "der");
{
  const p384 = await forged();
  await accepts("alg: EE with a P-384 key: control verifies (verifyChain)", () => CS.verifyChain(p384.pem, { now: NOW, rootSha256: p384.rootSha256 }));
  const p256 = await forged({ ee: { key: KEYS.p256 } });
  await refuses("alg: EE with a P-256 key -> algorithm (verifyChain)", () => CS.verifyChain(p256.pem, { now: NOW, rootSha256: p256.rootSha256 }), "algorithm");
  await refuses("alg: EE with a P-256 key -> algorithm (verify)", () => verifyForged(p256), "algorithm");
  const rsaEe = await forged({ ee: { key: KEYS.root } });
  await refuses("alg: EE with an RSA key -> algorithm", () => CS.verifyChain(rsaEe.pem, { now: NOW, rootSha256: rsaEe.rootSha256 }), "algorithm");
}

// 16. malformed DER (the EE certificate of a good forged chain, re-encoded)
{
  const f = await forged();
  const [ee, int, root] = f.ders;
  const withEe = (d) => pem([d, int, root]);
  await accepts("der: control (the chain as built) verifies", () => verifyForged(f));
  await refuses("der: truncated EE certificate -> der", () => verifyForged(f, { pem: withEe(ee.subarray(0, ee.length - 10)) }), "der");
  await refuses("der: EE cut after its header -> der", () => verifyForged(f, { pem: withEe(ee.subarray(0, 4)) }), "der");
  await refuses("der: trailing garbage after the EE certificate -> der", () => verifyForged(f, { pem: withEe(concat(ee, Uint8Array.of(0, 0))) }), "der");
  // outer SEQUENCE length re-encoded with a leading zero byte (0x82 hh ll -> 0x83 00 hh ll)
  eq("der: EE outer length is in 2-byte long form", ee[1], 0x82);
  const nonMinimal = concat(Uint8Array.of(0x30, 0x83, 0x00), ee.subarray(2));
  await refuses("der: non-minimal long-form length (leading zero) -> der", () => verifyForged(f, { pem: withEe(nonMinimal) }), "der");
  const len = (ee[2] << 8) | ee[3];
  const fourByte = concat(Uint8Array.of(0x30, 0x84, 0, 0, ee[2], ee[3]), ee.subarray(4));
  await refuses("der: 4-byte long-form length -> der", () => verifyForged(f, { pem: withEe(fourByte) }), "der");
  eq("der: length field matches the certificate", len + 4, ee.length);
  const shortLong = Uint8Array.of(0x30, 0x81, 0x03, 0x02, 0x01, 0x00);
  await refuses("der: short length written in long form (0x81 0x03) -> der", () => verifyForged(f, { pem: withEe(shortLong) }), "der");
  const indefinite = concat(Uint8Array.of(0x30, 0x80), ee.subarray(4), Uint8Array.of(0, 0));
  await refuses("der: indefinite length (BER) -> der", () => verifyForged(f, { pem: withEe(indefinite) }), "der");
  await refuses("der: PEM body not base64 -> der or chain-length", () => verifyForged(f, { pem: "-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n" + pem([int, root]) }), ["der", "chain-length"]);
  let threw = null;
  try { CS.parseCertificate(concat(ee, Uint8Array.of(0))); } catch (e) { threw = e.reason; }
  eq("der: parseCertificate refuses trailing bytes", threw, "der");
}

const failed = results.filter((r) => !r.ok);
mkdirSync(new URL("out/", import.meta.url), { recursive: true });
writeFileSync(new URL("out/test-signature.json", import.meta.url), JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 1) + "\n");
console.log(failed.length ? `\n${failed.length} of ${results.length} failed` : `\nall ${results.length} passed`);
process.exit(failed.length ? 1 : 0);
