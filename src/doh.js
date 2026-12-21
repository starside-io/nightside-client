// Name addresses through DNS over HTTPS (docs/specs/10-address-lookup.md;
// the protocol's spec/discovery.md, D3 and D5).
//
// The query is a DNS message sent by GET (RFC 8484) to the server in the
// app's settings, never to the system resolver: id 0, TXT only, with the
// DNSSEC OK bit so a validating server can report a bogus answer. The answer
// is parsed here; the TXT strings of one record are joined in order.

"use strict";

const { domainToASCII } = require("node:url");

const TXT = 16;
const OPT = 41;

/** The DNS message for a TXT query of name. */
function buildQuery(name) {
  const labels = String(name).replace(/\.$/, "").split(".");
  const parts = [Buffer.from([0, 0, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 1])];
  for (const l of labels) {
    const b = Buffer.from(l, "ascii");
    if (!b.length || b.length > 63) throw new Error("A part of the name is empty or too long.");
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0, 0, TXT, 0, 1]));
  // OPT record: root name, type 41, UDP size 4096, DO bit set, no options.
  parts.push(Buffer.from([0, 0, OPT, 0x10, 0x00, 0, 0, 0x80, 0, 0, 0]));
  return Buffer.concat(parts);
}

function skipName(buf, off) {
  for (let guard = 0; guard < 128; guard++) {
    if (off >= buf.length) throw new Error("The DNS answer is cut short.");
    const len = buf[off];
    if (len === 0) return off + 1;
    if ((len & 0xc0) === 0xc0) return off + 2;
    if (len & 0xc0) throw new Error("The DNS answer is not valid.");
    off += 1 + len;
  }
  throw new Error("The DNS answer is not valid.");
}

/**
 * Parses a DNS answer. Returns { rcode, validated, records }, where records
 * holds the text of each TXT record of the answer section, its strings
 * joined with nothing in between.
 */
function parseResponse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error("The DNS answer is not valid.");
  const flags = buf.readUInt16BE(2);
  if (!(flags & 0x8000)) throw new Error("The DNS answer is not valid.");
  const rcode = flags & 0x0f;
  const validated = Boolean(flags & 0x0020);
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd; i++) off = skipName(buf, off) + 4;
  const records = [];
  for (let i = 0; i < an; i++) {
    off = skipName(buf, off);
    if (off + 10 > buf.length) throw new Error("The DNS answer is cut short.");
    const type = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 8);
    off += 10;
    if (off + len > buf.length) throw new Error("The DNS answer is cut short.");
    if (type === TXT) {
      const strings = [];
      let p = off;
      while (p < off + len) {
        const n = buf[p];
        if (p + 1 + n > off + len) throw new Error("The DNS answer is not valid.");
        strings.push(buf.subarray(p + 1, p + 1 + n));
        p += 1 + n;
      }
      records.push(Buffer.concat(strings).toString("latin1"));
    }
    off += len;
  }
  return { rcode, validated, records };
}

const B32_52 = /^[a-z2-7]{52}$/;

function cleanUrl(value, tag) {
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`The record's ${tag} is not a valid address.`);
  }
  if (u.search || u.hash || u.username || u.password) throw new Error(`The record's ${tag} address has parts that are not allowed.`);
  return u;
}

/**
 * Picks and parses the one Nightside record among the TXT records of a name
 * (D3): records not starting with v=ns1 are ignored; none or more than one
 * is an error. Returns { k, d, o }.
 */
function parseRecord(records) {
  const ours = records.filter((t) => /^v\s*=\s*ns1/.test(t));
  if (ours.length === 0) throw new Error("No Nightside record was found for this name address.");
  if (ours.length > 1) throw new Error("This name address has more than one Nightside record, so it cannot be trusted.");
  const text = ours[0];
  if (text.length > 1024 || /[^\x20-\x7e]/.test(text)) throw new Error("The Nightside record of this name address is not valid.");
  const tags = new Map();
  const pieces = text.split(";").map((p) => p.trim());
  if (pieces[pieces.length - 1] === "") pieces.pop();
  pieces.forEach((piece, i) => {
    const m = piece.match(/^([A-Za-z][A-Za-z0-9_]*)[ \t]*=[ \t]*([\x21-\x3a\x3c-\x7e]+)$/);
    if (!m) throw new Error("The Nightside record of this name address is not valid.");
    if (i === 0 && !(m[1] === "v" && m[2] === "ns1")) throw new Error("The Nightside record of this name address is not valid.");
    if (tags.has(m[1])) throw new Error("The Nightside record of this name address is not valid: a tag appears twice.");
    tags.set(m[1], m[2]);
  });
  const k = tags.get("k");
  if (!k || !B32_52.test(k)) throw new Error("The Nightside record has no valid fingerprint.");
  let d = null;
  let o = null;
  if (tags.has("d")) {
    const u = cleanUrl(tags.get("d"), "d");
    if (u.protocol !== "https:") throw new Error("The record's d address must start with https://");
    d = u.href;
  }
  if (tags.has("o")) {
    const u = cleanUrl(tags.get("o"), "o");
    if (!/^https?:$/.test(u.protocol) || !/\.onion$/i.test(u.hostname)) throw new Error("The record's o address must be an onion address.");
    o = u.href;
  }
  if (!d && !o) throw new Error("The Nightside record says nowhere to find the drop.");
  return { k, d, o };
}

/** local@domain as the record name local._nightside.domain (D3, D4). Null when not a name address. */
function recordName(address) {
  const s = String(address || "").trim().toLowerCase();
  const at = s.split("@");
  if (at.length !== 2) return null;
  const [local, domainRaw] = at;
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(local)) return null;
  const domain = domainToASCII(domainRaw);
  if (!domain || !domain.includes(".")) return null;
  return { local, domain, name: `${local}._nightside.${domain}` };
}

/**
 * Looks up the Nightside record of a name address at a DNS over HTTPS server.
 * fetch(url, route, opts) gets the bytes (net.fetchBytes, so the Tor rule holds).
 * Returns { k, d, o, validated, name }.
 */
async function lookupName(address, server, route, fetch) {
  const rn = recordName(address);
  if (!rn) throw new Error("That is not a valid name address.");
  if (!/^https:\/\//i.test(String(server || ""))) {
    const e = new Error("Name addresses need a DNS over HTTPS server.");
    e.code = "NEED_DOH";
    throw e;
  }
  const url = new URL(server);
  url.searchParams.set("dns", buildQuery(rn.name).toString("base64url"));
  const answer = parseResponse(await fetch(url.href, route, { accept: "application/dns-message", maxBytes: 65535, timeoutMs: 20000 }));
  if (answer.rcode === 2) throw new Error("The DNS server could not give a trusted answer for this name (this can be a DNSSEC failure).");
  if (answer.rcode === 3) throw new Error("No Nightside record was found for this name address.");
  if (answer.rcode !== 0) throw new Error(`The DNS server refused the lookup (code ${answer.rcode}).`);
  return { ...parseRecord(answer.records), validated: answer.validated, name: rn.name };
}

module.exports = { buildQuery, parseResponse, parseRecord, recordName, lookupName };
