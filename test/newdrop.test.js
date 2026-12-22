"use strict";

// New drop wizard (spec 20): presets to command line arguments, folder names,
// refusing to overwrite, and the DNS record.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "nightside-newdrop-"));
process.env.NIGHTSIDE_CLIENT_DROPS = base;

const nd = require("../src/newdrop");
const cli = require("../src/cli");

const FP = "nnsjmgvfnjui3dkggrtxh6tut4koxjdybri7v2lnrmovwjammoia";
const ONION = `http://${"a".repeat(56)}.onion/v1`;

test("the base folder comes from NIGHTSIDE_CLIENT_DROPS, and a test without it refuses", () => {
  assert.equal(nd.dropsBase(), path.resolve(base));
  assert.equal(nd.dropsBase({}, "/Users/you"), path.join("/Users/you", ".nightside"));
  assert.throws(() => nd.dropsBase({ NODE_TEST_CONTEXT: "child" }, "/Users/you"), /NIGHTSIDE_CLIENT_DROPS/);
});

test("slugs are short, plain folder names", () => {
  assert.equal(nd.slugify("Tip line"), "tip-line");
  assert.equal(nd.slugify("  Café Rédaction / Été 2026 "), "cafe-redaction-ete-2026");
  assert.equal(nd.slugify("../../etc"), "etc");
  assert.equal(nd.slugify("???"), "drop");
  assert.equal(nd.slugify("x".repeat(100)).length, 40);
  assert.equal(nd.slugify(`${"a".repeat(39)} b`), "a".repeat(39));
});

test("a folder that exists, or the settings folder, is taken", () => {
  fs.mkdirSync(path.join(base, "taken"), { recursive: true });
  assert.equal(nd.folderFor(base, "Taken").exists, true);
  assert.equal(nd.folderFor(base, "Fresh one").exists, false);
  const c = nd.folderFor(base, "Client");
  assert.equal(c.reserved, true);
  assert.equal(c.exists, true);
});

test("every preset in the data file is complete", () => {
  const { presets } = nd.presets();
  assert.deepEqual(presets.map((p) => p.id), ["contact", "tip", "file", "custom"]);
  assert.throws(() => nd.presets({ presets: [{ id: "x", title: "X", profiles: [{ name: "secret" }], accept: ["x/v1"], limitCompact: 1, limitMessage: 1 }] }), /does not take/);
});

test("presets become descriptor arguments", () => {
  const contact = nd.resolveChoices({ presetId: "contact", http: "https://tips.example.com/v1/" });
  assert.deepEqual(nd.descriptorArgs("/d/descriptor.cbor", "/d/key.cbor", contact), [
    "descriptor", "--out", "/d/descriptor.cbor", "--key", "/d/key.cbor",
    "--carrier", "http=https://tips.example.com/v1",
    "--limit-compact", "262144", "--limit-message", "10485760",
    "--accept", "contact/v1",
    "--profile", "contact", "--profile-ttl", "2592000",
  ]);
  const tip = nd.resolveChoices({ presetId: "tip", http: "https://tips.example.com/v1", onion: ONION });
  const args = nd.descriptorArgs("o", "k", tip);
  assert.deepEqual(args.slice(5, 9), ["--carrier", "http=https://tips.example.com/v1", "--carrier", `onion=${ONION}`]);
  assert.deepEqual(args.slice(-5), ["--profile", "tip", "--profile-ttl", String(90 * 86400), "--profile-archive"]);
  const file = nd.resolveChoices({ presetId: "file", http: "https://files.example.com/v1" });
  assert.equal(file.limitMessage, 524288000);
  assert.deepEqual(file.accept, ["file/v1"]);
});

test("custom choices: archive only on tips, types from the profiles, limits from the list", () => {
  const c = nd.resolveChoices({
    presetId: "custom",
    http: "https://drop.example.com/v1",
    custom: { profiles: [{ name: "contact", ttlDays: 10, archive: true }, { name: "tip", ttlDays: 60, archive: true }], limitMessage: 104857600, accept: "" },
  });
  assert.deepEqual(c.profiles, [
    { name: "tip", ttl: 60 * 86400, archive: true },
    { name: "contact", ttl: 10 * 86400, archive: false },
  ]);
  assert.deepEqual(c.accept, ["tip/v1", "contact/v1"]);
  assert.equal(c.limitMessage, 104857600);
  const typed = nd.resolveChoices({ presetId: "custom", http: "https://drop.example.com/v1", custom: { profiles: [{ name: "file", ttlDays: 3 }], limitMessage: 10485760, accept: "Report/v2, report/v2 audio/v1" } });
  assert.deepEqual(typed.accept, ["report/v2", "audio/v1"]);
  const bad = (custom) => () => nd.resolveChoices({ presetId: "custom", http: "https://drop.example.com/v1", custom });
  assert.throws(bad({ profiles: [], limitMessage: 10485760 }), /at least one/);
  assert.throws(bad({ profiles: [{ name: "tip", ttlDays: 0 }], limitMessage: 10485760 }), /whole number of days/);
  assert.throws(bad({ profiles: [{ name: "tip", ttlDays: 9 }], limitMessage: 12345 }), /largest message/);
  assert.throws(bad({ profiles: [{ name: "tip", ttlDays: 9 }], limitMessage: 10485760, accept: "tips" }), /not a message type/);
});

test("addresses are checked in plain words", () => {
  const r = (http, onion) => () => nd.resolveChoices({ presetId: "contact", http, onion });
  assert.throws(r(""), /Enter the web address/);
  assert.throws(r("http://tips.example.com/v1"), /https:\/\//);
  assert.throws(r("https://user:pw@tips.example.com/v1"), /user name/);
  assert.throws(r("https://tips.example.com/v1?x=1"), /\? or #/);
  assert.throws(r("https://tips.example.com/.well-known/nightside"), /well-known/);
  assert.throws(r("https://tips.example.com/v1", "http://short.onion"), /onion address is not valid/);
  assert.throws(r(`https://${"a".repeat(56)}.onion/v1`), /onion field/);
  assert.equal(nd.onionAddress(`${"B".repeat(56)}.onion/v1`), `http://${"b".repeat(56)}.onion/v1`);
  assert.throws(() => nd.resolveChoices({ presetId: "nope", http: "https://x.example.com" }), /Choose what kind/);
});

test("the descriptor is served at /.well-known/nightside of each address's origin", () => {
  assert.deepEqual(nd.descriptorUrls({ http: "https://example.com/nightside/v1", onion: ONION }), [
    "https://example.com/.well-known/nightside",
    `http://${"a".repeat(56)}.onion/.well-known/nightside`,
  ]);
});

test("the DNS record is read, named after the name address and copied plain", () => {
  const out = `LOCAL._nightside.DOMAIN.  3600  IN  TXT  "v=ns1; k=${FP}; d=https://tips.example.com/v1"\n`;
  const rec = nd.parseDnsRecord(out);
  assert.equal(rec.name, "LOCAL._nightside.DOMAIN.");
  assert.equal(rec.ttl, 3600);
  assert.deepEqual(rec.fields, { v: "ns1", k: FP, d: "https://tips.example.com/v1" });
  const named = nd.fillDnsRecord(rec, "Tips@Example.com");
  assert.equal(named.name, "tips._nightside.example.com.");
  assert.equal(named.host, "tips._nightside.example.com");
  assert.equal(named.address, "tips@example.com");
  assert.equal(nd.dnsValue(named), `v=ns1; k=${FP}; d=https://tips.example.com/v1`);
  assert.equal(nd.fillDnsRecord(rec, "").host, "LOCAL._nightside.DOMAIN");
  assert.throws(() => nd.fillDnsRecord(rec, "not an address"), /not valid/);

  const split = nd.parseDnsRecord(`LOCAL._nightside.DOMAIN.  3600  IN  TXT  "v=ns1; k=${FP}; d=https://a.example.com/v1; o=http://x" "yz.onion/v1"`);
  assert.equal(split.fields.o, "http://xyz.onion/v1");
  assert.equal(nd.dnsValue(split), `"v=ns1; k=${FP}; d=https://a.example.com/v1; o=http://x" "yz.onion/v1"`);

  assert.equal(nd.parseDnsRecord("nothing here"), null);
  assert.equal(nd.parseDnsRecord('X.  3600  IN  TXT  "v=ns2; k=abc"'), null);
});

test("making a key refuses a folder that exists and never runs the command line for it", async () => {
  const calls = [];
  const fake = nd.createNewDrop({ run: async (args) => (calls.push(args), { code: 0, stdout: "", stderr: "" }), base: () => base });
  await assert.rejects(fake.makeKey("Taken"), /already a folder/);
  await assert.rejects(fake.makeKey("client"), /kept for the app/);
  await assert.rejects(fake.makeKey("  "), /name/);
  assert.equal(calls.length, 0);
});

test("with the real command line: key, signed descriptor, DNS record, and no overwrite", async () => {
  const real = nd.createNewDrop({ run: cli.run, base: () => base });
  const draft = await real.makeKey("Newsroom tips");
  assert.equal(draft.dir, path.join(base, "newsroom-tips"));
  assert.match(draft.fingerprint, /^[a-z2-7]{52}$/);
  assert.equal(fs.statSync(draft.keyFile).mode & 0o777, 0o600);
  await assert.rejects(real.makeKey("Newsroom tips"), /already a folder/);

  const choice = nd.resolveChoices({ presetId: "tip", http: "https://tips.example.com/v1" });
  const signed = await real.sign(draft, choice);
  assert.equal(signed.facts.fingerprint, draft.fingerprint);
  assert.deepEqual(signed.facts.accepts, ["tip/v1"]);
  assert.equal(signed.facts.profiles[0].archive, true);
  assert.equal(signed.facts.profiles[0].ttl, 90 * 86400);

  // Signing again in the same wizard replaces only its own descriptor.
  const again = await real.sign(draft, nd.resolveChoices({ presetId: "contact", http: "https://tips.example.com/v1" }));
  assert.deepEqual(again.facts.accepts, ["contact/v1"]);
  assert.deepEqual(fs.readdirSync(draft.dir).sort(), ["descriptor.cbor", "key.cbor"]);

  // A descriptor this wizard did not sign is never replaced.
  const other = { ...draft, descriptor: null };
  await assert.rejects(real.sign(other, choice), /never replaces/);

  const rec = await real.dnsRecord(draft, "tips@example.com");
  assert.equal(rec.name, "tips._nightside.example.com.");
  assert.equal(rec.fields.k, draft.fingerprint);
  assert.equal(rec.fields.d, "https://tips.example.com/v1");
});

test.after(() => fs.rmSync(base, { recursive: true, force: true }));
