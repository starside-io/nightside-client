// Vault (docs/specs/00-foundations.md, F3).
//
// One encrypted file for small secrets: receipt words, contacts, the store key.
// A random 256-bit data key encrypts the contents with AES-256-GCM. The data
// key is wrapped with a key derived from the passphrase by scrypt. Unlocked
// state lives in this process only.
//
// File format (JSON):
//   { v: 1, kdf: { name: "scrypt", N, r, p, salt },
//     wrap: { iv, tag, ct },          data key sealed with the passphrase key
//     body: { iv, tag, ct },          JSON of the entries, sealed with the data key
//     kc: "..." }                     optional: the data key wrapped by the macOS
//                                     Keychain (Electron safeStorage), for Touch ID (spec 06)
// All binary values are base64.
//
// The Keychain wrap is passed in as { encrypt(Buffer): Buffer, decrypt(Buffer): Buffer },
// so this file stays plain Node and can be tested without Electron.

"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const { writeFileAtomic } = require("./config");

const KDF = { N: 2 ** 17, r: 8, p: 1 };
const MIN_PASSPHRASE = 10;

const b64 = (buf) => Buffer.from(buf).toString("base64");
const unb64 = (s) => Buffer.from(String(s), "base64");

function derive(passphrase, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(passphrase).normalize("NFC"), salt, 32, { N: params.N, r: params.r, p: params.p, maxmem: 256 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv: b64(iv), tag: b64(c.getAuthTag()), ct: b64(ct) };
}

function open(key, box, aad) {
  const d = crypto.createDecipheriv("aes-256-gcm", key, unb64(box.iv));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(unb64(box.tag));
  return Buffer.concat([d.update(unb64(box.ct)), d.final()]);
}

function createVault(file, params = KDF) {
  let dataKey = null; // Buffer while unlocked
  let entries = null; // object while unlocked
  let kdf = null;
  let wrap = null;
  let kc = null; // Keychain wrap of the data key, base64, or null

  const exists = () => fs.existsSync(file);
  const isUnlocked = () => dataKey !== null;

  function persist() {
    const body = seal(dataKey, Buffer.from(JSON.stringify(entries)), "nightside-vault-body-v1");
    const doc = { v: 1, kdf, wrap, body };
    if (kc) doc.kc = kc;
    writeFileAtomic(file, JSON.stringify(doc));
  }

  async function create(passphrase) {
    if (exists()) throw new Error("A vault already exists.");
    if (String(passphrase).length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
    const salt = crypto.randomBytes(16);
    const pk = await derive(passphrase, salt, params);
    dataKey = crypto.randomBytes(32);
    kdf = { name: "scrypt", ...params, salt: b64(salt) };
    wrap = seal(pk, dataKey, "nightside-vault-key-v1");
    pk.fill(0);
    kc = null;
    entries = {};
    persist();
  }

  function readDoc() {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    if (doc.v !== 1 || !doc.kdf || doc.kdf.name !== "scrypt") throw new Error("This vault file is not one this app can read.");
    return doc;
  }

  /** The data key, if the passphrase is right. Changes nothing. */
  async function keyFrom(doc, passphrase) {
    const pk = await derive(passphrase, unb64(doc.kdf.salt), doc.kdf);
    try {
      return open(pk, doc.wrap, "nightside-vault-key-v1");
    } catch {
      throw new Error("Wrong passphrase.");
    } finally {
      pk.fill(0);
    }
  }

  function take(doc, key) {
    let body;
    try {
      body = JSON.parse(open(key, doc.body, "nightside-vault-body-v1").toString("utf8"));
    } catch {
      key.fill(0);
      throw new Error("The vault could not be opened.");
    }
    dataKey = key;
    entries = body;
    kdf = doc.kdf;
    wrap = doc.wrap;
    kc = typeof doc.kc === "string" ? doc.kc : null;
  }

  async function unlock(passphrase) {
    const doc = readDoc();
    take(doc, await keyFrom(doc, passphrase));
  }

  /** Checks a passphrase without changing the vault's state. */
  async function verify(passphrase) {
    const key = await keyFrom(readDoc(), passphrase);
    key.fill(0);
    return true;
  }

  const hasKeychain = () => {
    if (isUnlocked()) return kc !== null;
    try {
      return typeof readDoc().kc === "string";
    } catch {
      return false;
    }
  };

  /** Keeps a Keychain wrapped copy of the data key, so Touch ID can unlock. */
  function enableKeychain(keychain) {
    need();
    kc = b64(keychain.encrypt(Buffer.from(dataKey)));
    persist();
  }

  function disableKeychain() {
    need();
    kc = null;
    persist();
  }

  /** Unlocks with the Keychain copy (after Touch ID). Fails closed. */
  function unlockWithKeychain(keychain) {
    const doc = readDoc();
    if (typeof doc.kc !== "string") throw new Error("Touch ID is not set up for this vault.");
    let key;
    try {
      key = Buffer.from(keychain.decrypt(unb64(doc.kc)));
    } catch {
      throw new Error("The Keychain copy could not be read. Use your passphrase.");
    }
    if (key.length !== 32) throw new Error("The Keychain copy could not be read. Use your passphrase.");
    take(doc, key);
  }

  function lock() {
    if (dataKey) dataKey.fill(0);
    dataKey = null;
    entries = null;
  }

  function need() {
    if (!isUnlocked()) throw new Error("The vault is locked.");
  }

  function get(name) {
    need();
    return Object.prototype.hasOwnProperty.call(entries, name) ? entries[name] : undefined;
  }

  function set(name, value) {
    need();
    entries = { ...entries, [name]: value };
    persist();
  }

  function remove(name) {
    need();
    const { [name]: _gone, ...rest } = entries;
    entries = rest;
    persist();
  }

  async function changePassphrase(oldPass, newPass) {
    if (String(newPass).length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
    const doc = readDoc();
    const key = await keyFrom(doc, oldPass);
    const salt = crypto.randomBytes(16);
    const npk = await derive(newPass, salt, params);
    kdf = { name: "scrypt", ...params, salt: b64(salt) };
    wrap = seal(npk, key, "nightside-vault-key-v1");
    npk.fill(0);
    if (!isUnlocked()) {
      dataKey = key;
      entries = JSON.parse(open(key, doc.body, "nightside-vault-body-v1").toString("utf8"));
      kc = typeof doc.kc === "string" ? doc.kc : null;
    }
    persist();
  }

  return {
    exists,
    isUnlocked,
    create,
    unlock,
    verify,
    lock,
    get,
    set,
    remove,
    changePassphrase,
    hasKeychain,
    enableKeychain,
    disableKeychain,
    unlockWithKeychain,
  };
}

module.exports = { createVault, MIN_PASSPHRASE };
