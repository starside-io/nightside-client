"use strict";

// Specs 15, 16 and 17: compose, the sent box with receipt words, and replies.
// Run with: npm test

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightside-sending-test-"));

const compose = require("../src/compose");
const { createSentBox } = require("../src/sent");
const { createVault } = require("../src/vault");
const { createDiskStore, createBlobStore, encryptStore, decryptStore, hasPlain } = require("../src/store");
const { openSealed, openMemory } = require("../src/sealed");
const { errorLine } = require("../src/cli");
const crypto = require("node:crypto");

const FP = "er3njrzcgkrxzigdyexii4gsftbpzxkolwf6hbx4xzn6yvbyugjq";
const WORDS = "abdominal daycare bargraph phoney overjoyed clover prideful carnage decorator supermom";
const FAST = { N: 2 ** 10, r: 8, p: 1 };

// What 'nightside send' 1.1.0 prints on standard error for a message with a receipt.
const SEND_STDERR = [
  "nightside: warning: --insecure-plain-http-loopback is for tests only: requests to a loopback host go as plain http",
  "nightside: sending to https://127.0.0.1:8801/v1",
  "nightside: receipt phrase, shown only this once and stored nowhere: write it down, with the drop address below",
  "nightside:",
  `nightside:     ${WORDS}`,
  "nightside:",
  "nightside: drop address: https://127.0.0.1:8801/v1",
  "nightside: with both, 'nightside receipt --at https://127.0.0.1:8801/v1' tells you whether the owner has the message, and reads the owner's reply",
  "",
].join("\n");

/** Every file under a folder, with its bytes. */
function allFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push([p, fs.readFileSync(p)]);
    }
  };
  walk(dir);
  return out;
}

test("send: the words are taken out of the output before anything reads it", () => {
  const t = compose.takeWords(SEND_STDERR);
  assert.equal(t.words, WORDS);
  assert.equal(t.dropAddress, "https://127.0.0.1:8801/v1");
  for (const w of WORDS.split(" ")) assert.ok(!t.clean.includes(w), `"${w}" left in the output`);
  assert.match(t.clean, /sending to/);
  // The error line shown to the person can never be the words.
  assert.ok(!errorLine(t.clean).includes("abdominal"));
  // Several drops, one failure after the words, and a pending upload.
  const more = `${SEND_STDERR}nightside: https://b.example/v1: 503 full\nnightside: 1 of 2 addresses committed\nnightside: to finish, run 'nightside send --resume abcdefgh234'\n`;
  const m = compose.takeWords(more);
  assert.equal(m.words, WORDS);
  assert.equal(compose.committedLine(m.clean).line, "1 of 2 addresses took the message");
  assert.equal(compose.pendingId(m.clean), "abcdefgh234");
  assert.equal(compose.takeWords("nightside: sending\n").words, null);
});

test("send: the arguments carry the fingerprint and no message text; receipt words never go in an argument", async () => {
  const args = compose.sendArgs({
    to: "tips@example.com",
    fingerprint: FP,
    profile: "tip",
    from: "ana@example.com",
    files: ["/tmp/a.pdf"],
    stateDir: "/s",
    route: ["--tor-proxy", "socks5h://127.0.0.1:9150"],
  });
  assert.deepEqual(args.slice(0, 5), ["send", "--to", "tips@example.com", "--fingerprint", FP]);
  assert.ok(args.includes("--message") && args[args.indexOf("--message") + 1] === "-", "the text goes on standard input");
  assert.throws(() => compose.sendArgs({ to: "x@example.com", fingerprint: "" }), /fingerprint/);
  assert.throws(() => compose.sealArgs({ descriptor: "/d", out: "/o" }), /fingerprint/);

  // 'receipt' gets the words on standard input only.
  const calls = [];
  const run = async (argv, opts) => {
    calls.push({ argv, opts });
    return { code: 0, stdout: "status: held\nreply: none\n", stderr: "nightside: asking https://drop.example/v1\n" };
  };
  const a = await compose.askReceipt({ run, at: "https://drop.example/v1", fingerprint: FP, words: WORDS, outDir: "/scratch", errorLine });
  assert.equal(a.status, "held");
  assert.equal(calls.length, 1);
  const flat = calls[0].argv.join(" ");
  for (const w of WORDS.split(" ")) assert.ok(!flat.includes(w), `"${w}" is in the arguments`);
  assert.equal(calls[0].opts.stdin, `${WORDS}\n`);
  assert.ok(calls[0].argv.includes("--fingerprint"));

  // An error never carries a line that held the words.
  const bad = await compose.askReceipt({
    run: async () => ({ code: 1, stdout: "", stderr: `nightside: ${WORDS}\nnightside: replies were found and none verifies with the owner's signature\n` }),
    at: "https://drop.example/v1",
    fingerprint: FP,
    words: WORDS,
    outDir: "/scratch",
    errorLine,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.badReply, true);
  assert.ok(!bad.error.includes("abdominal"));
});

test("receipt: status lines and the reply's manifest are read", () => {
  assert.deepEqual(compose.parseReceipt("status: nothing known\nreply: none\n"), { status: "nothing known", reply: null });
  assert.deepEqual(compose.parseReceipt("status: acknowledged\nreply: none\n"), { status: "acknowledged", reply: null });
  const out = `status: held
/ reply from the owner, signature verified; part n is written to part-n in the output directory /
{
  / type / 1: "reply/v1",
  / body / 3: 1,
  / parts / 5: [
    / part 1 / {
      / kind / 1: 1 / text /,
      / size / 4: 29,
      / sha256 / 5: h'8e48'
    },
    / part 2 / {
      / kind / 1: 3 / file /,
      / name / 2: "att.txt",
      / size / 4: 9,
      / sha256 / 5: h'df35'
    }
  ]
}
`;
  const p = compose.parseReceipt(out);
  assert.equal(p.status, "held");
  assert.equal(p.reply.body, 1);
  assert.deepEqual(p.reply.parts, [
    { index: 1, kind: "text", name: null, size: 29 },
    { index: 2, kind: "file", name: "att.txt", size: 9 },
  ]);
});

test("replies: checking stops after a reply, at expiry and while a send waits; auto checks are 15 minutes apart", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const base = { receipts: true, status: "held", reply: null, expiresAt: compose.expiry("2026-12-20T12:00:00Z", 7 * 86400) };
  assert.equal(compose.stopReason(base, now), null);
  assert.equal(compose.stopReason({ ...base, reply: { text: "hi" } }, now), "replied");
  assert.equal(compose.stopReason({ ...base, expiresAt: "2026-12-22T11:59:59Z" }, now), "expired");
  assert.equal(compose.stopReason({ ...base, status: "pending" }, now), "pending");
  assert.equal(compose.stopReason({ ...base, receipts: false }, now), "no-receipt");
  assert.equal(compose.expiry("2026-12-20T12:00:00Z", 86400), "2026-12-21T12:00:00.000Z");
  assert.equal(compose.autoDue(0, now), true);
  assert.equal(compose.autoDue(now - 14 * 60 * 1000, now), false);
  assert.equal(compose.autoDue(now - 15 * 60 * 1000, now), true);
  assert.equal(compose.normalizeWords(` ${WORDS.toUpperCase()}  `), WORDS);
  assert.equal(compose.normalizeWords("one two three"), null);
  assert.equal(compose.normalizeWords(`${WORDS.split(" ").slice(0, 9).join(" ")} t-shirt`).split(" ").pop(), "t-shirt");
});

test("sent box: words are kept in the vault only, never in the store or anywhere else on disk", async () => {
  const data = path.join(tmp, "disk");
  const store = createDiskStore(data);
  store.ensure();
  const vault = createVault(path.join(data, "vault.bin"), FAST);
  await vault.create("correct horse battery");
  const box = createSentBox({ store: () => store, vault });
  assert.equal(box.vaultNeed(), null);
  const id = box.newId();
  assert.match(id, /^[a-z2-7]{16}$/);
  box.put({ id, to: "https://drop.example/v1", sentAt: new Date().toISOString(), text: "hello", receipts: true });
  assert.equal(box.keepWords(id, WORDS), "vault");
  store.sentPut(id, "file-1", Buffer.from("attached"));
  assert.equal(box.words(id), WORDS);
  assert.equal(box.list()[0].id, id);
  for (const [file, buf] of allFiles(data)) {
    const text = buf.toString("latin1");
    for (const w of ["abdominal", "supermom"]) assert.ok(!text.includes(w), `${file} holds a receipt word`);
  }
  // Locked: the words are not readable, and a send would ask for the passphrase.
  vault.lock();
  assert.equal(box.words(id), null);
  assert.equal(box.hasWords(id), null);
  assert.equal(box.vaultNeed(), "unlock");
  await vault.unlock("correct horse battery");
  assert.equal(box.words(id), WORDS);
  await box.remove(id);
  assert.equal(box.words(id), null);
  assert.equal(box.list().length, 0);
  // No vault yet: the first send that gives words asks to set a passphrase.
  const none = createSentBox({ store: () => store, vault: createVault(path.join(tmp, "none.bin"), FAST) });
  assert.equal(none.vaultNeed(), "create");
});

test("sent box: in no-trace mode words stay in memory, the vault file is never written, and they go with the app", async () => {
  const file = path.join(tmp, "notrace-vault.bin");
  const vault = createVault(file, FAST);
  await vault.create("correct horse battery");
  const before = fs.readFileSync(file);
  const store = createBlobStore({ kind: "memory", blobs: openMemory(), scratchRoot: null, dataDir: null });
  const box = createSentBox({ store: () => store, vault, sessionOnly: true });
  assert.equal(box.vaultNeed(), null, "no passphrase is needed to send");
  const id = box.newId();
  box.put({ id, to: "https://drop.example/v1", sentAt: new Date().toISOString(), receipts: true });
  assert.equal(box.keepWords(id, WORDS), "memory");
  assert.equal(box.words(id), WORDS);
  assert.ok(fs.readFileSync(file).equals(before), "the vault file was written");
  assert.equal(vault.get("receipts"), undefined);
  // Locking ends the session, and a restart starts with nothing.
  box.clearMemory();
  assert.equal(box.words(id), null);
  assert.equal(box.hasWords(id), false);
  const restarted = createSentBox({ store: () => store, vault, sessionOnly: true });
  assert.equal(restarted.words(id), null);
});

test("sent box: follows the store into encryption and back, without the words", async () => {
  const data = path.join(tmp, "convert");
  const disk = createDiskStore(data);
  disk.ensure();
  const vault = createVault(path.join(data, "vault.bin"), FAST);
  await vault.create("correct horse battery");
  const box = createSentBox({ store: () => disk, vault });
  const id = box.newId();
  box.put({ id, to: "tips@example.com", sentAt: "2026-12-22T10:00:00.000Z", text: "Meet at the usual place", receipts: true });
  disk.sentPut(id, "reply-part-2", Buffer.from("the owner's file"));
  box.keepWords(id, WORDS);
  assert.ok(hasPlain(data));
  const key = crypto.randomBytes(32);
  const blobs = openSealed(path.join(data, "inbox"), key);
  await encryptStore(data, blobs, () => {});
  assert.ok(!fs.existsSync(path.join(data, "sent", id)), "the plain folder is gone");
  for (const [file, buf] of allFiles(path.join(data, "inbox"))) assert.ok(!buf.toString("latin1").includes("usual place"), `${file} is readable`);
  const sealed = createBlobStore({ kind: "encrypted", blobs, scratchRoot: null, dataDir: data });
  const sbox = createSentBox({ store: () => sealed, vault });
  assert.equal(sbox.get(id).text, "Meet at the usual place");
  assert.equal(sealed.sentGet(id, "reply-part-2").toString(), "the owner's file");
  assert.equal(sbox.words(id), WORDS);
  await decryptStore(data, blobs, () => {});
  const back = createSentBox({ store: () => createDiskStore(data), vault });
  assert.equal(back.get(id).text, "Meet at the usual place");
  assert.throws(() => disk.sentPut("../x", "record.json", Buffer.from("")), /bad sent id/);
  assert.throws(() => disk.sentPut(id, "../../x", Buffer.from("")), /bad sent file name/);
});
