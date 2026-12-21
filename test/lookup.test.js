"use strict";

// Spec 10, address lookup. Run with: npm test

const test = require("node:test");
const assert = require("node:assert");

const doh = require("../src/doh");
const { lookup, parseAddress } = require("../src/lookup");

const FP_A = "gy6s4zk543ffgavp6744smlcswm5bul6htuplkvsbrgrxhgjyxza";
const FP_B = "rr6gbckj44s6mx7eo5bwzfzaeykj4q43q2xi5fsqnzlib3wadfhq";

/** A DNS answer with TXT records, each a list of strings, using name compression. */
function dnsAnswer(qname, records, { rcode = 0, ad = false } = {}) {
  const q = doh.buildQuery(qname);
  const qEnd = q.length - 11; // without the OPT record
  const head = Buffer.from(q.subarray(0, 12));
  head.writeUInt16BE(0x8180 | (ad ? 0x20 : 0) | rcode, 2);
  head.writeUInt16BE(records.length, 6);
  head.writeUInt16BE(0, 10);
  const parts = [head, q.subarray(12, qEnd)];
  for (const strings of records) {
    const rdata = Buffer.concat(strings.map((s) => Buffer.concat([Buffer.from([Buffer.byteLength(s)]), Buffer.from(s)])));
    const rr = Buffer.alloc(12);
    rr.writeUInt16BE(0xc00c, 0); // pointer to the question name
    rr.writeUInt16BE(16, 2);
    rr.writeUInt16BE(1, 4);
    rr.writeUInt32BE(300, 6);
    rr.writeUInt16BE(rdata.length, 10);
    parts.push(rr, rdata);
  }
  return Buffer.concat(parts);
}

test("doh: the query asks for TXT only, with id 0 and the DNSSEC OK bit", () => {
  const q = doh.buildQuery("tips._nightside.example.com");
  assert.equal(q.readUInt16BE(0), 0, "id 0");
  assert.equal(q.readUInt16BE(4), 1);
  assert.equal(q.readUInt16BE(10), 1, "one OPT record");
  const qtype = q.readUInt16BE(q.length - 11 - 4);
  assert.equal(qtype, 16);
  assert.equal(q.readUInt16BE(q.length - 4) & 0x8000, 0x8000, "DO bit");
  assert.deepEqual(doh.recordName("Tips@Example.com"), { local: "tips", domain: "example.com", name: "tips._nightside.example.com" });
  assert.equal(doh.recordName("a@b@c"), null);
});

test("doh: TXT records are parsed, split strings joined, v=ns1 picked, k, d and o read", () => {
  const rec = `v=ns1; k=${FP_A}; d=https://drop.example.net/v1; o=http://exampleabcxyz.onion/v1`;
  const ans = dnsAnswer("tips._nightside.example.com", [["v=spf1 -all"], [rec.slice(0, 40), rec.slice(40)]], { ad: true });
  const p = doh.parseResponse(ans);
  assert.equal(p.rcode, 0);
  assert.equal(p.validated, true);
  assert.deepEqual(p.records, ["v=spf1 -all", rec]);
  assert.deepEqual(doh.parseRecord(p.records), { k: FP_A, d: "https://drop.example.net/v1", o: "http://exampleabcxyz.onion/v1" });
  assert.deepEqual(doh.parseRecord([`v=ns1;k=${FP_A};d=https://drop.example.net/;r=https://relay.example`]).o, null);
  assert.throws(() => doh.parseRecord(["v=spf1"]), /No Nightside record/);
  assert.throws(() => doh.parseRecord([rec, rec]), /more than one/);
  assert.throws(() => doh.parseRecord([`v=ns1; k=${FP_A}; k=${FP_B}; d=https://x.example`]), /twice/);
  assert.throws(() => doh.parseRecord([`k=${FP_A}; v=ns1; d=https://x.example`]), /No Nightside record|not valid/);
  assert.throws(() => doh.parseRecord(["v=ns1; k=short; d=https://x.example"]), /fingerprint/);
  assert.throws(() => doh.parseRecord([`v=ns1; k=${FP_A}`]), /nowhere/);
  assert.throws(() => doh.parseRecord([`v=ns1; k=${FP_A}; d=http://x.example`]), /https/);
  assert.throws(() => doh.parseRecord([`v=ns1; k=${FP_A}; d=https://x.example/?a=1`]), /not allowed/);
  assert.throws(() => doh.parseResponse(Buffer.from([0, 0, 1])), /not valid/);
});

/** Lookup dependencies with a stubbed network and command line. */
function lookupDeps({ fingerprint = FP_A, record, verified = true, route = { tor: false } } = {}) {
  const asked = [];
  return {
    asked,
    route,
    doh: "https://dns.example/dns-query",
    fetch: async (url, r) => {
      asked.push(url);
      if (url.startsWith("https://dns.example/")) return dnsAnswer("tips._nightside.example.com", [[record]]);
      return Buffer.from("descriptor bytes");
    },
    inspect: async () => ({
      code: 0,
      stdout: `/ descriptor /\n{\n  / carriers / 5: [\n    {\n      / kind / 1: 1 / http /,\n      / addrs / 2: [\n        "https://drop.example.net/v1"\n      ]\n    }\n  ],\n  / limits / 6: {\n    / compact / 1: 262144,\n    / message / 2: 1048576\n  },\n  / accepts / 7: [\n    "tip/v1"\n  ],\n  / profiles / 8: {\n    / tip / 1: {\n      / ttl / 1: 604800\n    }\n  }\n}\n/ fingerprint: ${fingerprint} /\n/ signatures: ${verified ? "verify" : "do not verify"} /\n`,
    }),
  };
}

test("lookup: the three address forms resolve to a verified descriptor", async () => {
  const url = await lookup("https://drop.example.net/v1", lookupDeps());
  assert.equal(url.ok, true);
  assert.equal(url.fingerprint, FP_A);
  assert.deepEqual(url.accepts, ["tip/v1"]);
  assert.equal(url.limits.message, 1048576);
  assert.deepEqual(url.profiles, [{ name: "tip", ttl: 604800, archive: false, replies: true }]);
  assert.equal(url.receipts, true);
  const key = await lookup(`ns1:${FP_A}@drop.example.net`, lookupDeps());
  assert.equal(key.ok, true);
  const nd = lookupDeps({ record: `v=ns1; k=${FP_A}; d=https://drop.example.net/v1` });
  const name = await lookup("tips@example.com", nd);
  assert.equal(name.ok, true);
  assert.equal(name.dns.name, "tips._nightside.example.com");
  assert.equal(nd.asked[1], "https://drop.example.net/.well-known/nightside");
  // Onion first when Tor is on.
  const td = lookupDeps({ record: `v=ns1; k=${FP_A}; d=https://drop.example.net/v1; o=http://exampleabcxyz.onion/v1`, route: { tor: true, proxy: "socks5h://127.0.0.1:9150" } });
  await lookup("tips@example.com", td);
  assert.equal(td.asked[1], "http://exampleabcxyz.onion/.well-known/nightside");
  // No DoH server: asks for one.
  const none = await lookup("tips@example.com", { ...lookupDeps(), doh: "" });
  assert.equal(none.needDoh, true);
  assert.throws(() => parseAddress("notanaddress"), /not a drop address/);
  assert.throws(() => parseAddress("not an address"), /no spaces/);
});

test("lookup: a fingerprint that differs from the address is refused, and nothing more is shown", async () => {
  const key = await lookup(`ns1:${FP_B}@drop.example.net`, lookupDeps({ fingerprint: FP_A }));
  assert.equal(key.ok, false);
  assert.equal(key.mismatch, true);
  assert.equal(key.carriers, undefined);
  assert.equal(key.accepts, undefined);
  const name = await lookup("tips@example.com", lookupDeps({ fingerprint: FP_A, record: `v=ns1; k=${FP_B}; d=https://drop.example.net/v1` }));
  assert.equal(name.ok, false);
  assert.equal(name.mismatch, true);
  assert.match(name.error.title, /DNS record/);
  const bad = await lookup("https://drop.example.net/v1", lookupDeps({ verified: false }));
  assert.equal(bad.ok, false);
  assert.match(bad.error.title, /signatures do not verify/);
});
