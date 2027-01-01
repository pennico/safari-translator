/* Content signature of Mozilla's model list, checked the way Firefox checks Remote Settings collections.
 *
 * Mozilla signs a whole collection at once: the signed bytes are "Content-Signature:\x00" followed by the canonical
 * JSON of {"data": <records sorted by id>, "last_modified": "<collection timestamp>"}, signed with ECDSA P-384 and
 * SHA-384 (mode "p384ecdsa"). The signature's "x5u" names a PEM certificate chain: end-entity certificate for
 * remote-settings.content-signature.mozilla.org -> intermediate -> Mozilla's root. The end-entity and intermediate
 * certificates rotate every few weeks, so only the root is pinned, by the SHA-256 of its DER encoding, as Firefox does.
 * The response's own "public_key" field is never used: it comes from the same response it would vouch for.
 *
 * Only WebCrypto is used (ECDSA P-256/P-384 and RSASSA-PKCS1-v1_5 with SHA-256/384/512, all in Safari): the small DER
 * reader below parses what the check needs (validity dates, names, extensions, keys, signatures) and refuses anything
 * it does not understand, including unknown critical extensions.
 *
 * Classic script (loaded before engine.js, see ENGINE_SCRIPTS in shared/common.js): defines the global
 * ContentSignature; in Node (jstest/unit.mjs, jstest/test-signature.mjs) it is module.exports.
 */
"use strict";

var ContentSignature = (() => {
  // SHA-256 of the DER of Mozilla's production content-signing root ("root-ca-production-amo", RSA 4096, valid
  // 2024-02-01 to 2200-12-03). Source: Firefox's own tree, third_party/application-services/components/
  // remote_settings/src/client.rs, ROOT_CERT_SHA256_HASH_PROD
  // (https://searchfox.org/firefox-main/source/third_party/application-services/components/remote_settings/src/client.rs,
  // read 2027-01-01; desktop Firefox has the same root built in as ContentSignatureProdRoot and used to expose it as
  // the pref security.content.signature.root_hash). Checked against the root of the live chain on 2027-01-01.
  const ROOT_SHA256 = "c8a80e9afaef4e219b6fb5d7a71d0f101223bac5001ac28f9b0d43dc59a106db";
  const EE_NAME = "remote-settings.content-signature.mozilla.org";
  // The only place chains are fetched from (the extension has a host permission for this host and no other).
  const X5U_ORIGIN = "https://content-signature-2.cdn.mozilla.net";
  const PREFIX = "Content-Signature:\x00";
  const MAX_CHAIN = 5;

  const OID = {
    ecPublicKey: "1.2.840.10045.2.1",
    rsaEncryption: "1.2.840.113549.1.1.1",
    p256: "1.2.840.10045.3.1.7",
    p384: "1.3.132.0.34",
    keyUsage: "2.5.29.15",
    subjectAltName: "2.5.29.17",
    basicConstraints: "2.5.29.19",
    nameConstraints: "2.5.29.30",
    extKeyUsage: "2.5.29.37",
    codeSigning: "1.3.6.1.5.5.7.3.3",
    anyExtendedKeyUsage: "2.5.29.37.0",
  };
  const SIG_ALGS = {
    "1.2.840.10045.4.3.2": { kind: "ecdsa", hash: "SHA-256" },
    "1.2.840.10045.4.3.3": { kind: "ecdsa", hash: "SHA-384" },
    "1.2.840.10045.4.3.4": { kind: "ecdsa", hash: "SHA-512" },
    "1.2.840.113549.1.1.11": { kind: "rsa", hash: "SHA-256" },
    "1.2.840.113549.1.1.12": { kind: "rsa", hash: "SHA-384" },
    "1.2.840.113549.1.1.13": { kind: "rsa", hash: "SHA-512" },
  };
  const CURVES = { [OID.p256]: { name: "P-256", size: 32 }, [OID.p384]: { name: "P-384", size: 48 } };

  /** A refused list. `reason` is a short code for logs and tests; the message says what failed. */
  class SignatureError extends Error {
    constructor(reason, message) {
      super(`content signature: ${message}`);
      this.name = "SignatureError";
      this.reason = reason;
    }
  }
  const fail = (reason, message) => { throw new SignatureError(reason, message); };

  /* ---------- canonical JSON (Firefox's toolkit/modules/CanonicalJSON.sys.mjs) ----------
   * Keys sorted by UTF-16 code units (Object.keys().sort()), no whitespace, undefined object values dropped and
   * undefined array items written as null, -0 written as "-0", strings and numbers as jsesc({json: true,
   * lowercaseHex: true}) writes them: JSON's own escapes for '"', '\\', \b \f \n \r \t, every other character outside
   * printable ASCII (0x20-0x7e) as \uXXXX with lowercase hex (UTF-16 units, so astral characters become two escapes),
   * numbers as JSON.stringify writes them. */
  function escapeString(s) {
    return JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  }
  function canonicalJSON(v) {
    if (Array.isArray(v)) return "[" + v.map((x) => canonicalJSON(x === undefined ? null : x)).join(",") + "]";
    if (typeof v === "number") return v === 0 ? (Object.is(v, -0) ? "-0" : "0") : JSON.stringify(v);
    if (typeof v === "string") return escapeString(v);
    if (v === null || typeof v === "boolean") return JSON.stringify(v);
    if (typeof v === "object") {
      const parts = [];
      for (const k of Object.keys(v).sort()) {
        if (v[k] === undefined) continue;
        parts.push(escapeString(k) + ":" + canonicalJSON(v[k]));
      }
      return "{" + parts.join(",") + "}";
    }
    return fail("json", `cannot serialise a ${typeof v}`);
  }

  /** The bytes Mozilla signs for a collection: records without tombstones, sorted by id, and the timestamp. */
  function signedBytes(records, timestamp) {
    const data = records.filter((r) => !r.deleted).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return new TextEncoder().encode(PREFIX + canonicalJSON({ data, last_modified: String(timestamp) }));
  }

  /* ---------- DER ---------- */
  /** One TLV at `off` inside [off, end): { tag, start, body, end }. DER only: definite, minimal lengths. */
  function tlv(buf, off, end) {
    if (off + 2 > end) fail("der", "truncated element");
    const tag = buf[off];
    if ((tag & 0x1f) === 0x1f) fail("der", "multi-byte tag");
    let len = buf[off + 1], p = off + 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      if (n === 0 || n > 3) fail("der", "unsupported length");
      if (p + n > end) fail("der", "truncated length");
      if (buf[p] === 0) fail("der", "non-minimal length");
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
      if (len < 0x80) fail("der", "non-minimal length");
    }
    if (p + len > end) fail("der", "element runs past its parent");
    return { tag, start: off, body: p, end: p + len };
  }
  function kids(buf, e) {
    const out = [];
    for (let p = e.body; p < e.end;) { const k = tlv(buf, p, e.end); out.push(k); p = k.end; }
    return out;
  }
  function expect(e, tag, what) { if (!e || e.tag !== tag) fail("der", `expected ${what}`); return e; }
  function oid(buf, e) {
    expect(e, 0x06, "an object identifier");
    const b = buf.subarray(e.body, e.end);
    if (!b.length || b[b.length - 1] & 0x80) fail("der", "bad object identifier");
    const arcs = [];
    let v = 0;
    for (let i = 0; i < b.length; i++) {
      if (v === 0 && b[i] === 0x80) fail("der", "bad object identifier");
      v = v * 128 + (b[i] & 0x7f);
      if (v > Number.MAX_SAFE_INTEGER / 128) fail("der", "object identifier arc too large");
      if (!(b[i] & 0x80)) { arcs.push(v); v = 0; }
    }
    const first = arcs.shift();
    const x = first < 80 ? Math.floor(first / 40) : 2;
    return [x, first - 40 * x, ...arcs].join(".");
  }
  function bitString(buf, e) {
    expect(e, 0x03, "a bit string");
    if (e.end === e.body) fail("der", "empty bit string");
    return { unused: buf[e.body], bytes: buf.subarray(e.body + 1, e.end) };
  }
  function bool(buf, e) {
    expect(e, 0x01, "a boolean");
    if (e.end - e.body !== 1 || (buf[e.body] !== 0 && buf[e.body] !== 0xff)) fail("der", "bad boolean");
    return buf[e.body] === 0xff;
  }
  function int(buf, e) { // small non-negative INTEGER (pathLenConstraint)
    expect(e, 0x02, "an integer");
    const b = buf.subarray(e.body, e.end);
    if (!b.length || b.length > 4 || b[0] & 0x80) fail("der", "unsupported integer");
    return b.reduce((n, x) => n * 256 + x, 0);
  }
  function time(buf, e) {
    const s = String.fromCharCode(...buf.subarray(e.body, e.end));
    let m;
    if (e.tag === 0x17 && (m = /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s))) {
      m[1] = String((+m[1] < 50 ? 2000 : 1900) + +m[1]);
    } else if (e.tag === 0x18 && (m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s))) {
      // GeneralizedTime as RFC 5280 allows it: seconds, Z, no fractions
    } else fail("der", "bad time");
    const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
    const back = new Date(0);
    back.setUTCFullYear(y, mo - 1, d); // not Date.UTC: it reads years 0-99 as 1900-1999
    back.setUTCHours(h, mi, se, 0);
    const t = back.getTime();
    if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || se > 59) fail("der", "bad time");
    return t;
  }
  function algorithm(buf, e) {
    const k = kids(buf, expect(e, 0x30, "an algorithm"));
    if (!k.length || k.length > 2) fail("der", "bad algorithm");
    return { oid: oid(buf, k[0]), params: k[1] || null };
  }
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  /** The parts of an X.509 certificate the check needs. Throws SignatureError("der") on anything malformed. */
  function parseCertificate(der) {
    const top = tlv(der, 0, der.length);
    if (top.tag !== 0x30 || top.end !== der.length) fail("der", "not one certificate");
    const [tbs, sigAlg, sigVal, extra] = kids(der, top);
    if (!sigVal || extra) fail("der", "bad certificate");
    const t = kids(der, expect(tbs, 0x30, "tbsCertificate"));
    let i = 0;
    let version = 1;
    if (t[i] && t[i].tag === 0xa0) {
      const v = kids(der, t[i++]);
      if (v.length !== 1) fail("der", "bad version");
      version = int(der, v[0]) + 1;
    }
    if (version !== 3) fail("der", "not an X.509 v3 certificate");
    expect(t[i++], 0x02, "a serial number");
    const innerAlg = expect(t[i++], 0x30, "the signature algorithm");
    const issuer = expect(t[i++], 0x30, "the issuer");
    const validity = kids(der, expect(t[i++], 0x30, "the validity"));
    const subject = expect(t[i++], 0x30, "the subject");
    const spki = expect(t[i++], 0x30, "the public key");
    if (validity.length !== 2) fail("der", "bad validity");
    const cert = {
      der,
      tbs: der.subarray(tbs.start, tbs.end),
      issuer: der.subarray(issuer.start, issuer.end),
      subject: der.subarray(subject.start, subject.end),
      spki: der.subarray(spki.start, spki.end),
      notBefore: time(der, validity[0]),
      notAfter: time(der, validity[1]),
      sigAlg: algorithm(der, sigAlg).oid,
      signature: null,
      key: null,
      isCA: false,
      pathLen: null,
      keyUsage: null, // null = extension absent; else a Set of bit numbers
      eku: null, // null = extension absent; else a Set of OIDs
      dnsNames: [],
    };
    if (!same(der.subarray(innerAlg.start, innerAlg.end), der.subarray(sigAlg.start, sigAlg.end))) fail("der", "signature algorithms differ");
    const sv = bitString(der, sigVal);
    if (sv.unused !== 0) fail("der", "bad signature bits");
    cert.signature = sv.bytes;

    const [keyAlgE, keyBits, spkiExtra] = kids(der, spki);
    if (!keyBits || spkiExtra) fail("der", "bad public key");
    const keyAlg = algorithm(der, keyAlgE);
    if (bitString(der, keyBits).unused !== 0) fail("der", "bad public key bits");
    if (keyAlg.oid === OID.ecPublicKey) {
      const curve = keyAlg.params && CURVES[oid(der, keyAlg.params)];
      if (!curve) fail("algorithm", "unsupported elliptic curve");
      cert.key = { kind: "ecdsa", curve: curve.name, size: curve.size };
    } else if (keyAlg.oid === OID.rsaEncryption) {
      cert.key = { kind: "rsa" };
    } else fail("algorithm", `unsupported key type ${keyAlg.oid}`);

    for (; i < t.length; i++) {
      if (t[i].tag === 0x81 || t[i].tag === 0x82) continue; // issuer/subject unique ids (unused)
      if (t[i].tag !== 0xa3 || i !== t.length - 1) fail("der", "unexpected field in tbsCertificate");
      const [seq, more] = kids(der, t[i]);
      if (more) fail("der", "bad extensions");
      const seen = new Set();
      for (const x of kids(der, expect(seq, 0x30, "extensions"))) {
        const f = kids(der, expect(x, 0x30, "an extension"));
        const id = oid(der, f[0]);
        if (seen.has(id)) fail("der", "duplicate extension");
        seen.add(id);
        let critical = false, k = 1;
        if (f[k] && f[k].tag === 0x01) critical = bool(der, f[k++]);
        const octets = expect(f[k++], 0x04, "an extension value");
        if (k !== f.length) fail("der", "bad extension");
        const inner = tlv(der, octets.body, octets.end);
        if (inner.end !== octets.end) fail("der", "bad extension value");
        extension(cert, der, id, critical, inner);
      }
    }
    return cert;
  }

  function extension(cert, der, id, critical, v) {
    switch (id) {
      case OID.basicConstraints: {
        const k = kids(der, expect(v, 0x30, "basic constraints"));
        let j = 0;
        if (k[j] && k[j].tag === 0x01) cert.isCA = bool(der, k[j++]);
        if (k[j]) cert.pathLen = int(der, k[j++]);
        if (j !== k.length) fail("der", "bad basic constraints");
        return;
      }
      case OID.keyUsage: {
        const b = bitString(der, v);
        cert.keyUsage = new Set();
        b.bytes.forEach((byte, n) => { for (let bit = 0; bit < 8; bit++) if (byte & (0x80 >> bit)) cert.keyUsage.add(n * 8 + bit); });
        return;
      }
      case OID.extKeyUsage:
        cert.eku = new Set(kids(der, expect(v, 0x30, "extended key usage")).map((e) => oid(der, e)));
        return;
      case OID.subjectAltName:
        for (const n of kids(der, expect(v, 0x30, "alternative names"))) {
          if (n.tag === 0x82) cert.dnsNames.push(String.fromCharCode(...der.subarray(n.body, n.end)));
        }
        return;
      case OID.nameConstraints:
        // Mozilla's intermediate carries non-critical name constraints (for TLS names); content signing does not
        // use them. A critical one is refused like any critical extension this code does not apply.
        if (critical) fail("critical-extension", "critical name constraints");
        return;
      default:
        if (critical) fail("critical-extension", `unknown critical extension ${id}`);
    }
  }

  /** PEM text -> DER certificates, in order. */
  function pemChain(text) {
    const out = [];
    const re = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/g;
    let m;
    while ((m = re.exec(String(text)))) {
      let bin;
      try { bin = atob(m[1].replace(/\s+/g, "")); } catch { fail("der", "bad PEM base64"); }
      out.push(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    }
    return out;
  }

  /** ECDSA-Sig-Value (DER SEQUENCE of r, s) -> raw r||s, what WebCrypto wants. */
  function rawEcdsa(sig, size) {
    const top = tlv(sig, 0, sig.length);
    if (top.tag !== 0x30 || top.end !== sig.length) fail("signature-encoding", "bad ECDSA signature");
    const rs = kids(sig, top);
    if (rs.length !== 2) fail("signature-encoding", "bad ECDSA signature");
    const out = new Uint8Array(size * 2);
    rs.forEach((e, n) => {
      expect(e, 0x02, "an integer");
      let b = sig.subarray(e.body, e.end);
      if (!b.length || b[0] & 0x80) fail("signature-encoding", "bad ECDSA integer");
      if (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) fail("signature-encoding", "non-minimal ECDSA integer");
      if (b[0] === 0) b = b.subarray(1);
      if (b.length > size) fail("signature-encoding", "ECDSA integer too long");
      out.set(b, n * size + size - b.length);
    });
    return out;
  }

  async function importKey(cert, hash) {
    const k = cert.key;
    const alg = k.kind === "ecdsa" ? { name: "ECDSA", namedCurve: k.curve } : { name: "RSASSA-PKCS1-v1_5", hash };
    try { return await crypto.subtle.importKey("spki", cert.spki, alg, false, ["verify"]); }
    catch (e) { return fail("algorithm", `public key not usable (${e && e.message})`); }
  }

  /** Does `issuer` sign `cert` (its tbsCertificate, with cert's signature algorithm)? */
  async function signs(issuer, cert) {
    const alg = SIG_ALGS[cert.sigAlg];
    if (!alg) fail("algorithm", `unsupported signature algorithm ${cert.sigAlg}`);
    if (alg.kind !== issuer.key.kind) fail("algorithm", "signature algorithm does not match the issuer's key");
    const key = await importKey(issuer, alg.hash);
    if (alg.kind === "ecdsa") {
      return crypto.subtle.verify({ name: "ECDSA", hash: alg.hash }, key, rawEcdsa(cert.signature, issuer.key.size), cert.tbs);
    }
    return crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, cert.signature, cert.tbs);
  }

  async function sha256Hex(bytes) {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Check a PEM chain (end-entity first) and return the end-entity's P-384 verify key. Checks: 2 to 5 certificates,
   * the last one is the pinned root (SHA-256 of its DER), every certificate valid at `now`, each one signed by the
   * next with names chaining, the issuers are CAs allowed to sign certificates (key usage, path length), extended key
   * usage allows code signing where present, the end-entity is not a CA, is named EE_NAME and has a P-384 key.
   */
  async function verifyChain(pem, { now = Date.now(), rootSha256 = ROOT_SHA256, eeName = EE_NAME } = {}) {
    const ders = pemChain(pem);
    if (ders.length < 2 || ders.length > MAX_CHAIN) fail("chain-length", `chain has ${ders.length} certificates`);
    const certs = ders.map(parseCertificate);
    const hashes = await Promise.all(ders.map(sha256Hex));
    if (hashes[hashes.length - 1] !== rootSha256) fail("root", "chain does not end in Mozilla's root");
    if (hashes.indexOf(rootSha256) !== hashes.length - 1) fail("root", "Mozilla's root appears before the end of the chain");
    for (let i = 0; i < certs.length; i++) {
      const c = certs[i];
      if (now < c.notBefore) fail("not-yet-valid", `certificate ${i} is not valid yet`);
      if (now > c.notAfter) fail("expired", `certificate ${i} has expired`);
      if (c.eku && !c.eku.has(OID.codeSigning) && !c.eku.has(OID.anyExtendedKeyUsage)) fail("usage", `certificate ${i} is not for code signing`);
      if (i === 0) continue;
      if (!c.isCA) fail("ca", `certificate ${i} is not a CA`);
      if (c.keyUsage && !c.keyUsage.has(5)) fail("usage", `certificate ${i} may not sign certificates`);
      if (c.pathLen !== null && i - 1 > c.pathLen) fail("ca", `certificate ${i} path length exceeded`);
    }
    for (let i = 0; i < certs.length - 1; i++) {
      if (!same(certs[i].issuer, certs[i + 1].subject)) fail("chain-name", `certificate ${i} was not issued by certificate ${i + 1}`);
      if (!(await signs(certs[i + 1], certs[i]))) fail("chain-signature", `certificate ${i} is not signed by certificate ${i + 1}`);
    }
    const ee = certs[0];
    if (ee.isCA) fail("ca", "end-entity certificate is a CA");
    if (ee.keyUsage && !ee.keyUsage.has(0)) fail("usage", "end-entity certificate may not sign");
    if (!ee.dnsNames.some((n) => n.toLowerCase() === eeName)) fail("name", `end-entity certificate is not for ${eeName}`);
    if (ee.key.kind !== "ecdsa" || ee.key.curve !== "P-384") fail("algorithm", "end-entity key is not P-384");
    return importKey(ee, "SHA-384");
  }

  function base64url(s) {
    if (typeof s !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(s)) fail("signature-encoding", "signature is not base64url");
    let bin;
    try { bin = atob(s.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/")); } catch { fail("signature-encoding", "signature is not base64url"); }
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }

  /** Is `x5u` a chain URL we fetch? Only https on X5U_ORIGIN, no credentials, port, query or fragment. */
  function chainUrlAllowed(x5u) {
    let u;
    try { u = new URL(x5u); } catch { return false; }
    return u.origin === X5U_ORIGIN && u.href === x5u && !u.username && !u.password && !u.search && !u.hash && u.pathname.length > 1;
  }

  /**
   * Verify a collection: `records` (the list as served), `timestamp` (the collection's last_modified, a number or
   * digit string), `signature` (the metadata's signature object), `chainPem` (the x5u file). Resolves true, or throws
   * SignatureError with a reason. Options for tests only: now, rootSha256, eeName.
   */
  async function verify({ records, timestamp, signature, chainPem, now, rootSha256, eeName }) {
    if (!Array.isArray(records)) fail("input", "no records");
    // signedBytes leaves tombstones out, as Mozilla does, so a list that carries one would have records nobody signed.
    // A full records list never has tombstones: refuse them, and anything that is not a record.
    for (const r of records) {
      if (!r || typeof r !== "object" || Array.isArray(r) || typeof r.id !== "string") fail("input", "a record is malformed");
      if ("deleted" in r) fail("input", "a record is marked deleted");
    }
    if (!/^\d{1,15}$/.test(String(timestamp))) fail("input", "bad timestamp");
    if (!signature || typeof signature !== "object") fail("input", "no signature");
    if (signature.mode !== "p384ecdsa") fail("mode", `unsupported signature mode ${signature.mode}`);
    if (!chainUrlAllowed(signature.x5u)) fail("x5u", "certificate chain is not on Mozilla's content-signature host");
    const sig = base64url(signature.signature);
    if (sig.length !== 96) fail("signature-encoding", `signature has ${sig.length} bytes, not 96`);
    const key = await verifyChain(chainPem, { now, rootSha256, eeName });
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-384" }, key, sig, signedBytes(records, timestamp));
    if (!ok) fail("signature", "signature does not match the list");
    return true;
  }

  return { ROOT_SHA256, EE_NAME, X5U_ORIGIN, SignatureError, canonicalJSON, signedBytes, parseCertificate, pemChain,
    rawEcdsa, verifyChain, chainUrlAllowed, verify };
})();

if (typeof module !== "undefined") module.exports = ContentSignature;
