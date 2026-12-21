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
const { createDiskStore, createBlobStore, encryptStore, decryptStore, hasPlain } = require("../src/store");
const { openSealed, openMemory, hasSealed } = require("../src/sealed");
const { createGate } = require("../src/lock");
const crypto = require("node:crypto");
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
  v.set("receipt:x", ["harbourwitness", "two"]);
  v.lock();
  assert.throws(() => v.get("receipt:x"), /locked/);
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes("harbourwitness"));
  await assert.rejects(v.unlock("wrong passphrase!"), /Wrong passphrase/);
  assert.equal(v.isUnlocked(), false);
  await v.unlock("correct horse battery");
  assert.deepEqual(v.get("receipt:x"), ["harbourwitness", "two"]);
  await v.changePassphrase("correct horse battery", "another long passphrase");
  v.lock();
  await assert.rejects(v.unlock("correct horse battery"), /Wrong passphrase/);
  await v.unlock("another long passphrase");
  assert.deepEqual(v.get("receipt:x"), ["harbourwitness", "two"]);
});

// ---------- privacy core (specs 05 to 08) ----------

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.alloc(64, 7)]);
const SECRET = "the harbour minutes are in locker 12";

/** A message as the command line writes it into an out-dir. */
function writeFetched(dir, id, body = SECRET) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, "part-1"), body);
  fs.writeFileSync(path.join(dir, id, "part-2"), PNG);
  fs.writeFileSync(path.join(dir, id, "part-3"), "plain notes\n");
  fs.writeFileSync(path.join(dir, id, "reply-to"), "receipt facts");
}
const manifests = (id) =>
  new Map([[id, { id, from: "Ana", text: `/ message ${id}:\n`, parts: [{ index: 2, name: "photo.png" }, { index: 3, name: "notes.txt" }] }]]);

/** A disk store with two stored messages, in a fresh data folder. */
async function diskWithMessages(name) {
  const data = path.join(tmp, name);
  const disk = createDiskStore(data);
  disk.ensureInbox("abcdef", "Tips");
  for (const c of ["c", "d"]) {
    writeFetched(disk.stagingDir("abcdef"), ID(c), `${SECRET} ${c}`);
    await disk.absorb("abcdef", manifests(ID(c)));
  }
  disk.setFlags("abcdef", ID("c"), { starred: true });
  return data;
}

function allFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...allFiles(p));
    else out.push(p);
  }
  return out;
}

function digest(dir) {
  const h = crypto.createHash("sha256");
  for (const f of allFiles(dir).sort()) h.update(f).update(fs.readFileSync(f));
  return h.digest("hex");
}

const strip = (list) => list.map(({ _text, ...s }) => s);

test("encrypted store: round trip, and nothing on disk reads as a message, image or JSON", async () => {
  const data = await diskWithMessages("enc1");
  const before = strip(createDiskStore(data).list(["abcdef"]));
  const key = crypto.randomBytes(32);
  let blobs = openSealed(path.join(data, "inbox"), key);
  const seen = [];
  await encryptStore(data, blobs, (done, total) => seen.push(`${done}/${total}`));
  assert.deepEqual(seen, ["0/2", "1/2", "2/2"]);
  assert.equal(hasPlain(data), false);
  assert.equal(hasSealed(data), true);
  assert.equal(fs.existsSync(path.join(data, "staging")), false);
  for (const f of allFiles(data)) {
    const bytes = fs.readFileSync(f);
    assert.ok(!bytes.includes(Buffer.from("harbour")), `${f} holds message text`);
    assert.ok(!bytes.includes(PNG.subarray(0, 8)), `${f} holds an image`);
    assert.ok(!bytes.includes(Buffer.from("Tips")), `${f} holds the inbox name`);
    assert.throws(() => JSON.parse(bytes.toString("utf8")), `${f} reads as JSON`);
    assert.match(path.basename(f), /^([0-9a-f]{32}|index)$/);
  }
  const scratch = fs.mkdtempSync(path.join(tmp, "ram-"));
  const enc = createBlobStore({ kind: "encrypted", blobs, scratchRoot: scratch, dataDir: data });
  assert.deepEqual(strip(enc.list(["abcdef"])), before);
  assert.deepEqual(enc.knownInboxes(), [{ id: "abcdef", name: "Tips" }]);
  const m = await enc.load("abcdef", ID("c"));
  assert.equal(m.body, `${SECRET} c`);
  assert.equal(m.starred, true);
  assert.equal(m.attachments[0].size, PNG.length);
  assert.match(enc.imageDataUrl("abcdef", ID("c"), 2), /^data:image\/png;base64,/);
  assert.equal(enc.textPreview("abcdef", ID("c"), 3).text, "plain notes\n");
  // An opened copy goes to the RAM disk only, and goes on lock.
  const copy = await enc.exportCopy("abcdef", ID("c"), 2);
  assert.ok(copy.startsWith(scratch));
  enc.clearExports();
  assert.equal(fs.existsSync(copy), false);
  // The stores' own staging markers stop the CLI fetching stored messages again.
  assert.ok(fs.existsSync(path.join(enc.stagingDir("abcdef"), ID("c"), "stored")));
  blobs.close();

  // Reopened with the key, then converted back.
  blobs = openSealed(path.join(data, "inbox"), key);
  await decryptStore(data, blobs, () => {});
  assert.equal(hasSealed(data), false);
  const disk = createDiskStore(data);
  assert.deepEqual(strip(disk.list(["abcdef"])), before);
  assert.ok(fs.existsSync(path.join(data, "inbox", "abcdef", ID("c"), "files", "photo.png")));
  assert.ok(fs.existsSync(path.join(data, "staging", "abcdef", ID("d"), "stored")));
});

test("encrypted store: a wrong key reveals nothing and leaves the store untouched", async () => {
  const data = await diskWithMessages("enc2");
  const key = crypto.randomBytes(32);
  const blobs = openSealed(path.join(data, "inbox"), key);
  await encryptStore(data, blobs);
  blobs.close();
  const before = digest(data);
  assert.throws(() => openSealed(path.join(data, "inbox"), crypto.randomBytes(32)), /could not be opened/);
  assert.equal(digest(data), before);
  // Files cannot be swapped: each one is sealed under its own path.
  const ok = openSealed(path.join(data, "inbox"), key);
  const names = fs.readdirSync(path.join(data, "inbox")).filter((n) => n !== "index");
  const [a, b] = names;
  const ba = fs.readFileSync(path.join(data, "inbox", a));
  fs.writeFileSync(path.join(data, "inbox", a), fs.readFileSync(path.join(data, "inbox", b)));
  const store = createBlobStore({ kind: "encrypted", blobs: ok, scratchRoot: null, dataDir: data });
  const bodies = store.list(["abcdef"]).map((s) => s.preview);
  assert.ok(bodies.every((p) => p === "" || p.startsWith(SECRET)));
  fs.writeFileSync(path.join(data, "inbox", a), ba);
});

test("encrypted store: converting is resumable, a crash loses no message", async () => {
  const data = await diskWithMessages("enc3");
  const key = crypto.randomBytes(32);
  const blobs = openSealed(path.join(data, "inbox"), key);
  // The first message is sealed, then the run dies before its plain folder is removed.
  const crashing = { ...blobs, putMany: (e) => { blobs.putMany(e); throw new Error("crash"); } };
  await assert.rejects(encryptStore(data, crashing), /crash/);
  assert.equal(hasPlain(data), true);
  assert.equal(createDiskStore(data).list(["abcdef"]).length, 2); // still readable in plain form
  blobs.close();
  const again = openSealed(path.join(data, "inbox"), key);
  await encryptStore(data, again);
  const store = createBlobStore({ kind: "encrypted", blobs: again, scratchRoot: null, dataDir: data });
  assert.equal(store.list(["abcdef"]).length, 2);
  assert.equal(hasPlain(data), false);

  // Back the other way, crashing after the first message is written in plain form.
  const crashDel = { ...again, keys: again.keys, get: again.get, delMany: () => { throw new Error("crash"); } };
  await assert.rejects(decryptStore(data, crashDel), /crash/);
  await decryptStore(data, again);
  assert.equal(createDiskStore(data).list(["abcdef"]).length, 2);
  assert.equal(hasSealed(data), false);
});

test("memory store: absorbs from the RAM disk, keeps nothing on disk, burns for good", async () => {
  const scratch = fs.mkdtempSync(path.join(tmp, "ram-"));
  const store = createBlobStore({ kind: "memory", blobs: openMemory(), scratchRoot: scratch });
  store.ensureInbox("abcdef", "Tips");
  writeFetched(store.stagingDir("abcdef"), ID("e"));
  const added = await store.absorb("abcdef", manifests(ID("e")));
  assert.deepEqual(added, [ID("e")]);
  // Only the 'stored' marker stays on the RAM disk.
  assert.deepEqual(allFiles(scratch).map((f) => path.relative(scratch, f)), [path.join("staging", "abcdef", ID("e"), "stored")]);
  const m = await store.load("abcdef", ID("e"));
  assert.equal(m.body, SECRET);
  assert.equal(m.from, "Ana");
  assert.deepEqual(m.attachments.map((a) => [a.name, a.kind]), [["photo.png", "image"], ["notes.txt", "text"]]);
  store.setFlags("abcdef", ID("e"), { archived: true });
  assert.equal(store.list(["abcdef"])[0].read, true);
  const r = await store.replyDir("abcdef", ID("e"));
  assert.equal(fs.readFileSync(path.join(r.dir, "reply-to"), "utf8"), "receipt facts");
  await r.cleanup();
  store.writeReply("abcdef", ID("e"), { text: "thanks" });
  assert.equal(store.list(["abcdef"])[0].replied, true);
  assert.equal(await store.deleteMessage("abcdef", ID("e")), true);
  assert.equal(await store.load("abcdef", ID("e")), null);
  assert.equal(store.list(["abcdef"]).length, 0);
  assert.ok(fs.existsSync(path.join(scratch, "staging", "abcdef", ID("e"), "stored")));
  // Fetched again by mistake, a burned message is not stored again.
  fs.rmSync(path.join(scratch, "staging", "abcdef", ID("e")), { recursive: true });
  writeFetched(path.join(scratch, "staging", "abcdef"), ID("e"));
  assert.deepEqual(await store.absorb("abcdef", new Map()), []);
  store.close();
});

test("memory store: without a RAM disk it refuses to check rather than use the disk", async () => {
  const store = createBlobStore({ kind: "memory", blobs: openMemory(), scratchRoot: null });
  assert.throws(() => store.stagingDir("abcdef"), (e) => e.code === "NO_RAMDISK");
  assert.deepEqual(await store.absorb("abcdef", new Map()), []);
});

test("disk store: burn removes the message and keeps it from being fetched again", async () => {
  const data = await diskWithMessages("burn1");
  const disk = createDiskStore(data);
  assert.equal(await disk.deleteMessage("abcdef", ID("c")), true);
  assert.equal(fs.existsSync(path.join(data, "inbox", "abcdef", ID("c"))), false);
  assert.ok(fs.existsSync(path.join(data, "staging", "abcdef", ID("c"), "stored")));
  assert.equal(disk.list(["abcdef"]).length, 1);
  // Encrypting keeps the burned id, so it is still not fetched again.
  const blobs = openSealed(path.join(data, "inbox"), crypto.randomBytes(32));
  await encryptStore(data, blobs);
  const scratch = fs.mkdtempSync(path.join(tmp, "ram-"));
  const enc = createBlobStore({ kind: "encrypted", blobs, scratchRoot: scratch, dataDir: data });
  assert.ok(fs.existsSync(path.join(enc.stagingDir("abcdef"), ID("c"), "stored")));
});

test("vault: Touch ID copy in the Keychain unlocks, and is removed when turned off", async () => {
  const file = path.join(tmp, "vault-kc.bin");
  const pad = crypto.randomBytes(32);
  const keychain = { encrypt: (b) => Buffer.from(b.map((x, i) => x ^ pad[i])), decrypt: (b) => Buffer.from(b.map((x, i) => x ^ pad[i])) };
  const v = createVault(file, { N: 2 ** 10, r: 8, p: 1 });
  await v.create("correct horse battery");
  v.set("storeKey", "k");
  assert.equal(v.hasKeychain(), false);
  v.enableKeychain(keychain);
  v.lock();
  assert.equal(v.hasKeychain(), true);
  assert.ok(await v.verify("correct horse battery"));
  assert.equal(v.isUnlocked(), false);
  await assert.rejects(v.verify("not the passphrase"), /Wrong passphrase/);
  const wrong = { decrypt: () => crypto.randomBytes(32) };
  assert.throws(() => v.unlockWithKeychain(wrong), /could not be opened/);
  assert.equal(v.isUnlocked(), false);
  v.unlockWithKeychain(keychain);
  assert.equal(v.get("storeKey"), "k");
  // The passphrase still works, and changing it keeps the Keychain copy.
  await v.changePassphrase("correct horse battery", "another long passphrase");
  v.lock();
  v.unlockWithKeychain(keychain);
  v.disableKeychain();
  v.lock();
  assert.throws(() => v.unlockWithKeychain(keychain), /not set up/);
  await v.unlock("another long passphrase");
  assert.equal(v.get("storeKey"), "k");
});

test("lock: from the fifth wrong passphrase on, a growing wait", () => {
  let now = 1000;
  const file = path.join(tmp, "attempts.json");
  const g = createGate(file, () => now);
  for (let i = 0; i < 4; i++) assert.equal(g.fail(), 0);
  assert.equal(g.fail(), 5000);
  assert.equal(g.waitMs(), 5000);
  now += 5000;
  assert.equal(g.waitMs(), 0);
  assert.equal(g.fail(), 30000);
  assert.equal(g.fail(), 120000);
  assert.equal(g.fail(), 120000);
  // Kept across a restart.
  assert.equal(createGate(file, () => now).waitMs(), 120000);
  g.succeed();
  assert.equal(createGate(file, () => now).failures(), 0);
});

test("settings: storage and lock values are checked", () => {
  assert.equal(config.validateApp({ storage: "encrypted" }).lock.enabled, true);
  assert.equal(config.validateApp({ storage: "memory" }).storage, "memory");
  assert.throws(() => config.validateApp({ storage: "cloud" }), /Choose how/);
  assert.throws(() => config.validateApp({ lock: { idleMinutes: 7 } }), /Lock after/);
  assert.equal(config.validateApp({ lock: { enabled: false, touchId: true } }).lock.touchId, false);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("DNS failures are explained by server name", () => {
  const { friendly } = require("../src/cli");
  assert.match(friendly("the DNS over HTTPS server https://dns.quad9.net answered status 505 to the lookup of x").title, /dns\.quad9\.net cannot be used/);
  assert.match(friendly("cannot reach https://dns.mullvad.net: timeout: connect").title, /dns\.mullvad\.net did not answer/);
  assert.match(friendly("no v=ns1 TXT record at a._nightside.b.c: the name address does not resolve").title, /no Nightside record/);
  assert.equal(friendly("cannot reach https://example.com: timeout: connect").title, "The drop could not be reached.");
});
