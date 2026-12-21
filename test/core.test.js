"use strict";

// Run with: npm test

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightside-client-test-"));
process.env.NIGHTSIDE_CLIENT_CONFIG = path.join(tmp, "cfg", "config.json");

const config = require("../src/config");
const { createDiskStore } = require("../src/store");
const { createVault } = require("../src/vault");
const safety = require("../src/safety");
const { createIndex } = require("../src/search");

const ID = (c) => c.repeat(52);

test("a version 1 settings file migrates to version 2 and keeps a copy", () => {
  fs.mkdirSync(path.dirname(config.configFile()), { recursive: true });
  fs.writeFileSync(
    config.configFile(),
    JSON.stringify({ source: "drop", dropUrl: "https://example.com/nightside/v1", keyFile: "/k/key.cbor", afterRead: "keep", doh: "https://dns.example/q", torProxy: "" }),
  );
  const { config: c, migrated } = config.load();
  assert.equal(migrated, true);
  assert.equal(c.version, 2);
  assert.equal(c.inboxes.length, 1);
  assert.equal(c.inboxes[0].name, "example.com");
  assert.match(c.inboxes[0].id, /^[a-z2-7]{6}$/);
  assert.equal(c.app.doh, "https://dns.example/q");
  assert.ok(fs.existsSync(path.join(path.dirname(config.configFile()), "config.v1.json")));
  assert.equal(config.load().migrated, false);
});

test("an empty version 1 file gives no inbox", () => {
  fs.writeFileSync(config.configFile(), JSON.stringify({ dropUrl: "", keyFile: "" }));
  assert.equal(config.load().config.inboxes.length, 0);
});

test("inbox validation explains what is wrong", () => {
  const base = { name: "Tips", source: "drop", dropUrl: "https://example.com/v1", keyFile: "/k/key.cbor" };
  assert.doesNotThrow(() => config.validateInbox(base));
  assert.doesNotThrow(() => config.validateInbox({ ...base, dropUrl: "tips@example.com" }));
  assert.throws(() => config.validateInbox({ ...base, name: "" }), /name/);
  assert.throws(() => config.validateInbox({ ...base, dropUrl: "http://example.com/v1" }), /https/);
  assert.throws(() => config.validateInbox({ ...base, dropUrl: "example" }), /does not look like/);
  assert.throws(() => config.validateInbox({ ...base, keyFile: "" }), /key file/);
  assert.throws(() => config.validateInbox({ ...base, autoCheckMinutes: 2 }), /at least 5/);
});

test("the same drop cannot be added twice, however it is written", () => {
  const inboxes = [{ id: "aaaaaa", name: "Tips", source: "drop", dropUrl: "https://Example.com/nightside/v1", folder: "" }];
  assert.equal(config.duplicateOf(inboxes, { id: "", source: "drop", dropUrl: "https://example.com/nightside/v1/" }).name, "Tips");
  assert.equal(config.duplicateOf(inboxes, { id: "aaaaaa", source: "drop", dropUrl: "https://example.com/nightside/v1" }), null);
  assert.equal(config.duplicateOf(inboxes, { id: "", source: "drop", dropUrl: "https://example.com/other/v1" }), null);
});

test("the store moves a version 1 layout under its inbox and keeps markers", () => {
  const data = path.join(tmp, "data");
  fs.mkdirSync(path.join(data, "inbox", ID("a")), { recursive: true });
  fs.writeFileSync(path.join(data, "inbox", ID("a"), "part-1"), "hello");
  fs.writeFileSync(path.join(data, "inbox", ID("a"), "meta.json"), JSON.stringify({ id: ID("a"), receivedAt: "2026-01-01T00:00:00Z", attachments: [] }));
  fs.mkdirSync(path.join(data, "staging", ID("a")), { recursive: true });
  fs.writeFileSync(path.join(data, "staging", ID("a"), "stored"), "x");
  const store = createDiskStore(data);
  assert.equal(store.migrateLegacy("abcdef", "Old drop"), 1);
  assert.ok(fs.existsSync(path.join(data, "inbox", "abcdef", ID("a"), "part-1")));
  assert.ok(fs.existsSync(path.join(data, "staging", "abcdef", ID("a"), "stored")));
  assert.equal(store.migrateLegacy("abcdef", "Old drop"), 0);
  const list = store.list(["abcdef"]);
  assert.equal(list.length, 1);
  assert.equal(list[0].preview, "hello");
  assert.deepEqual(store.knownInboxes(), [{ id: "abcdef", name: "Old drop" }]);
});

test("flags: archive marks read, and states persist", () => {
  const store = createDiskStore(path.join(tmp, "data"));
  const f = store.setFlags("abcdef", ID("a"), { archived: true, starred: true });
  assert.deepEqual(f, { read: true, starred: true, done: false, archived: true });
  const s = store.list(["abcdef"])[0];
  assert.equal(s.archived, true);
  assert.equal(s.starred, true);
});

test("safety: real type comes from the bytes, not the name", () => {
  const dir = path.join(tmp, "files");
  fs.mkdirSync(dir, { recursive: true });
  const w = (n, b) => (fs.writeFileSync(path.join(dir, n), b), path.join(dir, n));
  assert.equal(safety.inspectFile(w("a.png", Buffer.from("89504e470d0a1a0a0000", "hex")), "a.png").kind, "image");
  const fakePdf = safety.inspectFile(w("invoice.pdf", Buffer.from("504b030414000000", "hex")), "invoice.pdf");
  assert.equal(fakePdf.kind, "archive");
  assert.equal(fakePdf.risky, true);
  assert.equal(fakePdf.mismatch, true);
  assert.equal(safety.inspectFile(w("run.txt", "#!/bin/sh\necho hi\n"), "run.txt").risky, true);
  assert.equal(safety.inspectFile(w("notes.txt", "just some notes\n"), "notes.txt").risky, false);
  assert.equal(safety.inspectFile(w("x.command", "echo"), "x.command").risky, true);
  assert.equal(safety.inspectFile(w("m.exe", Buffer.from("4d5a9000", "hex")), "m.exe").kind, "program");
});

test("search matches every term, folds case and accents", () => {
  const idx = createIndex();
  idx.rebuild([
    { inboxId: "abcdef", id: ID("a"), _text: "Ana\nLe café est fermé" },
    { inboxId: "abcdef", id: ID("b"), _text: "Ben\nThe harbour report" },
  ]);
  assert.deepEqual([...idx.match("CAFE ana")], [`abcdef/${ID("a")}`]);
  assert.deepEqual([...idx.match("harb")], [`abcdef/${ID("b")}`]);
  assert.equal(idx.match("nothing here").size, 0);
  assert.equal(idx.match("   "), null);
});

test("search answers 5,000 messages quickly", () => {
  const idx = createIndex();
  const words = ["harbour", "council", "budget", "leak", "minister", "contract", "river", "police", "school", "hospital"];
  const rows = [];
  for (let i = 0; i < 5000; i++) {
    const text = Array.from({ length: 200 }, (_, k) => words[(i * 7 + k * 3) % words.length]).join(" ");
    rows.push({ inboxId: "abcdef", id: String(i).padStart(52, "a").replace(/[0-9]/g, "b"), _text: text });
  }
  idx.rebuild(rows);
  const t = process.hrtime.bigint();
  idx.match("minister contr");
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  assert.ok(ms < 50, `took ${ms} ms`);
});

test("vault: create, lock, unlock, wrong passphrase fails closed", async () => {
  const file = path.join(tmp, "vault.bin");
  const params = { N: 2 ** 10, r: 8, p: 1 };
  const v = createVault(file, params);
  await assert.rejects(v.create("short"), /at least/);
  await v.create("correct horse battery");
  v.set("receipt:x", ["one", "two"]);
  v.lock();
  assert.throws(() => v.get("receipt:x"), /locked/);
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes("one"));
  await assert.rejects(v.unlock("wrong passphrase!"), /Wrong passphrase/);
  assert.equal(v.isUnlocked(), false);
  await v.unlock("correct horse battery");
  assert.deepEqual(v.get("receipt:x"), ["one", "two"]);
  await v.changePassphrase("correct horse battery", "another long passphrase");
  v.lock();
  await assert.rejects(v.unlock("correct horse battery"), /Wrong passphrase/);
  await v.unlock("another long passphrase");
  assert.deepEqual(v.get("receipt:x"), ["one", "two"]);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
