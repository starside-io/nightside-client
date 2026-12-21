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
//     body: { iv, tag, ct } }         JSON of the entries, sealed with the data key
// All binary values are base64.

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

  const exists = () => fs.existsSync(file);
  const isUnlocked = () => dataKey !== null;

  function persist() {
    const body = seal(dataKey, Buffer.from(JSON.stringify(entries)), "nightside-vault-body-v1");
    writeFileAtomic(file, JSON.stringify({ v: 1, kdf, wrap, body }));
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
    entries = {};
    persist();
  }

  async function unlock(passphrase) {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    if (doc.v !== 1 || !doc.kdf || doc.kdf.name !== "scrypt") throw new Error("This vault file is not one this app can read.");
    const pk = await derive(passphrase, unb64(doc.kdf.salt), doc.kdf);
    let key;
    try {
      key = open(pk, doc.wrap, "nightside-vault-key-v1");
    } catch {
      throw new Error("Wrong passphrase.");
    } finally {
      pk.fill(0);
    }
    const body = JSON.parse(open(key, doc.body, "nightside-vault-body-v1").toString("utf8"));
    dataKey = key;
    entries = body;
    kdf = doc.kdf;
    wrap = doc.wrap;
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
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const pk = await derive(oldPass, unb64(doc.kdf.salt), doc.kdf);
    let key;
    try {
      key = open(pk, doc.wrap, "nightside-vault-key-v1");
    } catch {
      throw new Error("Wrong passphrase.");
    }
    const salt = crypto.randomBytes(16);
    const npk = await derive(newPass, salt, params);
    kdf = { name: "scrypt", ...params, salt: b64(salt) };
    wrap = seal(npk, key, "nightside-vault-key-v1");
    npk.fill(0);
    if (!isUnlocked()) {
      dataKey = key;
      entries = JSON.parse(open(key, doc.body, "nightside-vault-body-v1").toString("utf8"));
    }
    persist();
  }

  return { exists, isUnlocked, create, unlock, lock, get, set, remove, changePassphrase };
}

module.exports = { createVault, MIN_PASSPHRASE };
