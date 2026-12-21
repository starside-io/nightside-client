"use strict";

// Spec 14, envelope inspector. Run with: npm test

const test = require("node:test");
const assert = require("node:assert");

const { tabsFor, kindOf, replyFacts } = require("../src/inspect");

const FP_A = "gy6s4zk543ffgavp6744smlcswm5bul6htuplkvsbrgrxhgjyxza";

test("inspector: each kind opens in its tab, and reply-to shows public facts only", () => {
  const env = "/ envelope /\n[\n  / header / {\n    / v / 1: 1\n  },\n  / part 0, manifest / [\n    h'34a5' / 73 bytes /\n  ]\n]\n";
  assert.equal(kindOf(env), "envelope");
  assert.deepEqual(
    tabsFor(env).map((t) => t.id),
    ["header", "manifest"],
  );
  assert.equal(kindOf("/ envelope, from an armor block /\n["), "envelope");
  assert.equal(tabsFor(`/ descriptor /\n{}\n/ fingerprint: ${FP_A} /`)[0].id, "descriptor");
  assert.equal(tabsFor(`/ key /\nkey file version 1\nfingerprint ${FP_A}`)[0].id, "key");
  const facts = replyFacts(`nightside reply target 1\nreceipt ${"t".repeat(52)}\nprofile contact\nsuite mlkem1024-p384\nkey ${"ab".repeat(600)}\n`, false);
  assert.match(facts, /profile: contact/);
  assert.match(facts, /reply public key: abab.*600 bytes/);
  assert.ok(replyFacts("something else") === null);
});

test("inspector: stored manifest and reply-to are read back from disk and sealed stores, never a part", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createDiskStore, createBlobStore } = require("../src/store");
  const { openMemory } = require("../src/sealed");
  const id = "m".repeat(52);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightside-inspect-test-"));
  try {
    const disk = createDiskStore(tmp);
    disk.ensureInbox("abcdef", "Tips");
    fs.mkdirSync(disk.messageDir("abcdef", id));
    fs.writeFileSync(path.join(disk.messageDir("abcdef", id), "manifest.txt"), "/ message /");
    fs.writeFileSync(path.join(disk.messageDir("abcdef", id), "part-1"), "secret body");
    assert.equal(disk.rawFile("abcdef", id, "manifest.txt").toString(), "/ message /");
    assert.equal(disk.rawFile("abcdef", id, "part-1"), null);
    assert.equal(disk.rawFile("abcdef", "../x", "manifest.txt"), null);
    const blobs = openMemory();
    const mem = createBlobStore({ kind: "memory", blobs, scratchRoot: null, dataDir: null });
    blobs.put(`abcdef/${id}/reply-to`, Buffer.from("nightside reply target 1\n"));
    blobs.put(`abcdef/${id}/part-1`, Buffer.from("secret body"));
    assert.match(mem.rawFile("abcdef", id, "reply-to").toString(), /reply target/);
    assert.equal(mem.rawFile("abcdef", id, "part-1"), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
