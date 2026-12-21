// Address lookup (docs/specs/10-address-lookup.md).
//
// Takes any drop address (a drop URL, a key address ns1:FINGERPRINT@host or a
// name address local@domain), fetches the drop's descriptor itself (the
// command line has no fetch-only command) and verifies it with
// 'nightside inspect - --as descriptor', the bytes on standard input, so the
// descriptor is never written to a file. A fingerprint that differs from the
// one the address names is an error, and nothing else is shown.

"use strict";

const { domainToASCII } = require("node:url");
const doh = require("./doh");

const FP = /^[a-z2-7]{52}$/;
// Default time to live and replies of each profile (the protocol's profile table).
const PROFILES = {
  tip: { ttl: 90 * 86400, replies: true },
  secret: { ttl: 86400, replies: false },
  contact: { ttl: 30 * 86400, replies: true },
  file: { ttl: 7 * 86400, replies: false },
  report: { ttl: 14 * 86400, replies: false },
  hook: { ttl: 7 * 86400, replies: false },
  agent: { ttl: 7 * 86400, replies: true },
};

function hostOk(host) {
  return host.length <= 253 && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host);
}

/**
 * Tells the three address forms apart by their first characters (D1).
 * Returns { kind: "url", url } | { kind: "key", fingerprint, host } |
 * { kind: "name", address }, or throws a plain-language error.
 */
function parseAddress(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Type or paste an address to look up.");
  if (/\s/.test(raw)) throw new Error("An address has no spaces. Check that it was pasted whole.");
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error("That web address is not valid.");
    }
    if (u.username || u.password) throw new Error("A drop address has no user name in it.");
    return { kind: "url", url: u.href };
  }
  const s = raw.toLowerCase();
  if (s.startsWith("ns1:")) {
    const m = s.match(/^ns1:([a-z2-7]{52})@([^@]+)$/);
    if (!m) throw new Error("That key address is not valid. It looks like ns1: then 52 letters and digits, @ and a host.");
    const host = domainToASCII(m[2]);
    if (!host || !hostOk(host)) throw new Error("The host of that key address is not valid.");
    return { kind: "key", fingerprint: m[1], host, address: `ns1:${m[1]}@${host}` };
  }
  if ((s.match(/@/g) || []).length === 1) {
    const rn = doh.recordName(s);
    if (!rn) throw new Error("That name address is not valid. It looks like tips@example.com.");
    return { kind: "name", address: `${rn.local}@${rn.domain}` };
  }
  throw new Error("That is not a drop address. It starts with https://, or looks like tips@example.com, or ns1:...@example.com.");
}

/** Where the descriptor of a drop URL or host is: /.well-known/nightside on its origin. */
function descriptorUrl(urlOrHost) {
  if (/^https?:\/\//i.test(urlOrHost)) return new URL("/.well-known/nightside", urlOrHost).href;
  const onion = /\.onion$/i.test(urlOrHost);
  return `${onion ? "http" : "https"}://${urlOrHost}/.well-known/nightside`;
}

const dec = (q) => {
  try {
    return JSON.parse(q);
  } catch {
    return q.replace(/^"|"$/g, "");
  }
};

/**
 * Reads the facts the app shows from 'nightside inspect --as descriptor'
 * output: fingerprint, signature result, carriers, limits, accepted types and
 * profiles. Unknown lines are ignored.
 */
function parseDescriptorText(text) {
  const out = { fingerprint: null, verified: false, signatures: "", carriers: [], limits: {}, accepts: [], profiles: [] };
  const lines = String(text).split("\n");
  let section = null;
  let carrier = null;
  let profile = null;
  for (const line of lines) {
    const fp = line.match(/^\/ fingerprint: ([a-z2-7]{52}) \/$/);
    if (fp) out.fingerprint = fp[1];
    const sig = line.match(/^\/ signatures: (.+) \/$/);
    if (sig) {
      out.signatures = sig[1];
      out.verified = sig[1] === "verify";
    }
    const top = line.match(/^ {2}\/ (\w+) \/ \d+: /);
    if (top) {
      section = top[1];
      carrier = null;
      profile = null;
    }
    if (section === "carriers") {
      const kind = line.match(/^\s*\/ kind \/ 1: (\d+) \/ (\w+) \//);
      if (kind) {
        carrier = { kind: kind[2], addrs: [] };
        out.carriers.push(carrier);
        continue;
      }
      const addr = line.match(/^\s*(".*")\s*,?\s*$/);
      if (addr && carrier) carrier.addrs.push(dec(addr[1]));
      const max = line.match(/^\s*\/ max \/ 3: (\d+)/);
      if (max && carrier) carrier.max = Number(max[1]);
    } else if (section === "limits") {
      const c = line.match(/^\s*\/ compact \/ 1: (\d+)/);
      if (c) out.limits.compact = Number(c[1]);
      const m = line.match(/^\s*\/ message \/ 2: (\d+)/);
      if (m) out.limits.message = Number(m[1]);
    } else if (section === "accepts") {
      const a = line.match(/^\s*(".*")\s*,?\s*$/);
      if (a) out.accepts.push(dec(a[1]));
    } else if (section === "profiles") {
      const p = line.match(/^\s{4}\/ (\w+) \/ \d+: \{/);
      if (p) {
        const base = PROFILES[p[1]] || { ttl: null, replies: false };
        profile = { name: p[1], ttl: base.ttl, archive: false, replies: base.replies };
        out.profiles.push(profile);
        continue;
      }
      const ttl = line.match(/^\s*\/ ttl \/ 1: (\d+)/);
      if (ttl && profile) profile.ttl = Number(ttl[1]);
      if (/^\s*\/ archive \/ 2: true/.test(line) && profile) profile.archive = true;
    }
  }
  out.receipts = out.profiles.some((p) => p.replies);
  return out;
}

/**
 * Looks up an address. deps: { fetch(url, route, opts), inspect(bytes) ->
 * { code, stdout, error }, route, doh (server URL), insecureLoopback }.
 * Resolves { ok: true, ... } or { ok: false, error: { title, detail }, step }.
 * A fingerprint mismatch is { ok: false, mismatch: true } and carries no
 * descriptor facts.
 */
async function lookup(input, deps) {
  const fail = (title, detail = "", extra = {}) => ({ ok: false, error: { title, detail, raw: "" }, ...extra });
  let addr;
  try {
    addr = parseAddress(input);
  } catch (err) {
    return fail(err.message, "", { step: "address" });
  }
  const route = deps.route || { tor: false };
  let expected = null;
  let url;
  let dns = null;
  if (addr.kind === "url") url = descriptorUrl(addr.url);
  else if (addr.kind === "key") {
    expected = addr.fingerprint;
    url = descriptorUrl(addr.host);
  } else {
    try {
      dns = await doh.lookupName(addr.address, deps.doh, route, deps.fetch);
    } catch (err) {
      if (err.code === "NEED_DOH") return fail("Name addresses need a secure DNS server.", "Pick one below. That server learns which name you looked up.", { step: "doh", needDoh: true });
      if (err.code === "TOR_DOWN") return fail(deps.torDownTitle || err.message, "", { step: "route", torDown: true });
      return fail(err.message, "", { step: "dns" });
    }
    expected = dns.k;
    // Onion first when Tor is on and the record names one (O4).
    const pick = route.tor && dns.o ? dns.o : dns.d;
    if (!pick) return fail("This name address only names an onion address.", "Turn on Tor under Settings, Network, to reach it.", { step: "dns" });
    url = descriptorUrl(pick);
  }
  let bytes;
  try {
    bytes = await deps.fetch(url, route, { accept: "application/cbor", maxBytes: 1024 * 1024, insecureLoopback: deps.insecureLoopback });
  } catch (err) {
    if (err.code === "TOR_DOWN") return fail(deps.torDownTitle || err.message, "", { step: "route", torDown: true });
    return fail("The drop's descriptor could not be fetched.", `${err.message} Check the address and your connection.`, { step: "fetch", url });
  }
  const r = await deps.inspect(bytes);
  if (r.code !== 0) return fail("This drop's descriptor could not be read.", "It may not be a Nightside drop.", { step: "verify", raw: r.error || "" });
  const d = parseDescriptorText(r.stdout);
  if (!d.fingerprint || !FP.test(d.fingerprint)) return fail("This drop's descriptor could not be read.", "", { step: "verify" });
  if (!d.verified) return fail("The descriptor's signatures do not verify.", "Someone may have changed it. Do not write to this drop.", { step: "verify", fingerprint: d.fingerprint });
  if (expected && expected !== d.fingerprint) {
    return fail(
      addr.kind === "name" ? "The drop's key is not the one its DNS record names." : "The drop's key is not the one in the key address.",
      "Do not write to this drop. Someone may be pretending to be its owner, or the address is out of date.",
      { step: "pin", mismatch: true, expected, found: d.fingerprint },
    );
  }
  return {
    ok: true,
    input: String(input).trim(),
    kind: addr.kind,
    address: addr.kind === "url" ? addr.url : addr.address,
    descriptorUrl: url,
    fingerprint: d.fingerprint,
    verified: true,
    dns: dns ? { name: dns.name, validated: dns.validated } : null,
    carriers: d.carriers,
    limits: d.limits,
    accepts: d.accepts,
    profiles: d.profiles,
    receipts: d.receipts,
    bytes,
  };
}

module.exports = { parseAddress, descriptorUrl, parseDescriptorText, lookup, PROFILES };
