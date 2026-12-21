"use strict";

// Spec 11, contacts with fingerprint pinning. Run with: npm test

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightside-contacts-test-"));

const { createContacts } = require("../src/contacts");
const { createVault } = require("../src/vault");

const FP_A = "gy6s4zk543ffgavp6744smlcswm5bul6htuplkvsbrgrxhgjyxza";
const FP_B = "rr6gbckj44s6mx7eo5bwzfzaeykj4q43q2xi5fsqnzlib3wadfhq";

test("contacts: kept in the vault, pinned on first use; a change is never accepted on its own", async () => {
  const file = path.join(tmp, "contacts-vault.bin");
  const vault = createVault(file, { N: 2 ** 10, r: 8, p: 1 });
  await vault.create("correct horse battery");
  const contacts = createContacts({ vault });
  const c = contacts.add({ name: "Ana at the Gazette", address: "tips@gazette.example", fingerprint: FP_A, notes: "met in Lisbon" });
  assert.equal(contacts.check("TIPS@gazette.example", FP_A).status, "match");
  const changed = contacts.check("tips@gazette.example", FP_B);
  assert.equal(changed.status, "changed");
  assert.equal(contacts.list()[0].fingerprint, FP_A, "checking never changes the pin");
  assert.throws(() => contacts.add({ name: "x", address: "tips@gazette.example", fingerprint: FP_B }), (e) => e.code === "KEY_CHANGED");
  assert.equal(contacts.list()[0].fingerprint, FP_A);
  // Importing a different key for a saved address does not change the pin either.
  const imp = contacts.importList({ contacts: [{ name: "Ana", address: "tips@gazette.example", fingerprint: FP_B }, { name: "Bo", address: `ns1:${FP_B}@bo.example`, fingerprint: FP_B }] });
  assert.equal(imp.added, 1);
  assert.equal(imp.conflicts.length, 1);
  assert.equal(contacts.check("tips@gazette.example", FP_A).status, "match");
  // Only Accept new key changes it, and the old one goes to the history.
  const after = contacts.acceptKey(c.id, FP_B);
  assert.equal(after.fingerprint, FP_B);
  assert.equal(after.history[0].fingerprint, FP_A);
  assert.ok(after.history[0].replacedAt);
  // A key address carries its own pin.
  assert.throws(() => contacts.add({ name: "x", address: `ns1:${FP_A}@x.example`, fingerprint: FP_B }), /another fingerprint/);
  // Export has no notes.
  assert.ok(!JSON.stringify(contacts.exportList()).includes("Lisbon"));
  // Unreadable on disk without the vault.
  vault.lock();
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes("Gazette") && !raw.includes("gazette") && !raw.includes(FP_A));
  assert.throws(() => contacts.list(), /locked/);
  assert.equal(contacts.check("tips@gazette.example", FP_A).status, "locked");
  await vault.unlock("correct horse battery");
  assert.equal(contacts.list().length, 2);
});

test("contacts: in no-trace mode changes last for the session and the vault is not written", async () => {
  const file = path.join(tmp, "contacts-vault-2.bin");
  const vault = createVault(file, { N: 2 ** 10, r: 8, p: 1 });
  await vault.create("correct horse battery");
  createContacts({ vault }).add({ name: "Saved", address: "https://saved.example/v1", fingerprint: FP_A });
  const before = fs.readFileSync(file);
  const session = createContacts({ vault, sessionOnly: true });
  assert.equal(session.list().length, 1);
  session.add({ name: "Session only", address: "https://session.example/v1", fingerprint: FP_B });
  assert.equal(session.list().length, 2);
  assert.deepEqual(fs.readFileSync(file), before, "nothing written");
  // Without the vault open, session contacts still work.
  vault.lock();
  const locked = createContacts({ vault, sessionOnly: true });
  locked.add({ name: "Temp", address: "https://temp.example/v1", fingerprint: FP_A });
  assert.equal(locked.list().length, 1);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
