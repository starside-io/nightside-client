// Where the encrypted and memory stores keep their files (docs/specs/05, 07).
//
// Both hold "blobs": the bytes of one store file under its relative path, such
// as "k3v9q2/<msgId>/part-1". The store logic on top (store.js) is the same
// for both.
//
// Sealed blobs (encrypted store, spec 05):
//   inbox/<32 hex>   one file each, under a random name. Its bytes are
//                    iv (12) | tag (16) | AES-256-GCM ciphertext, under a key
//                    derived per file with HKDF from the store key and the
//                    file's relative path, so files cannot be swapped.
//   inbox/index      the sealed map from relative paths to random names.
// Nothing in the folder reads as a message, an image or JSON.
//
// Memory blobs (no-trace mode, spec 07): a Map in this process, nothing on disk.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const BLOB_RE = /^[0-9a-f]{32}$/;
const INDEX = "index";

function fileKey(storeKey, info) {
  return Buffer.from(crypto.hkdfSync("sha256", storeKey, Buffer.alloc(0), Buffer.from(info, "utf8"), 32));
}

function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

function unseal(key, box, aad) {
  if (box.length < 28) throw new Error("sealed file too short");
  const d = crypto.createDecipheriv("aes-256-gcm", key, box.subarray(0, 12));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(box.subarray(12, 28));
  return Buffer.concat([d.update(box.subarray(28)), d.final()]);
}

function writeAtomic(file, buf) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** True when an encrypted store exists in this data folder. */
function hasSealed(dataDir) {
  return fs.existsSync(path.join(dataDir, "inbox", INDEX));
}

/**
 * Opens (or starts) the sealed blobs of a data folder with the store key.
 * A wrong key throws before anything is changed.
 */
function openSealed(dir, storeKey) {
  if (!Buffer.isBuffer(storeKey) || storeKey.length !== 32) throw new Error("bad store key");
  const key = Buffer.from(storeKey);
  const indexKey = fileKey(key, "nightside-store-index-v1");
  const indexFile = path.join(dir, INDEX);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let files = {}; // rel -> blob name
  if (fs.existsSync(indexFile)) {
    let doc;
    try {
      doc = JSON.parse(unseal(indexKey, fs.readFileSync(indexFile), "index").toString("utf8"));
    } catch {
      throw new Error("The encrypted store could not be opened with this key.");
    }
    files = doc.files || {};
  }

  const persist = () => writeAtomic(indexFile, seal(indexKey, Buffer.from(JSON.stringify({ v: 1, files })), "index"));

  // Blobs written by a run that stopped before its index was saved, and
  // temporary files, are removed. Only names this module makes are touched.
  const used = new Set(Object.values(files));
  for (const n of fs.readdirSync(dir)) {
    if ((BLOB_RE.test(n) && !used.has(n)) || /^([0-9a-f]{32}|index)\.tmp-\d+$/.test(n)) fs.rmSync(path.join(dir, n), { force: true });
  }

  const blobPath = (rel) => (files[rel] ? path.join(dir, files[rel]) : null);

  return {
    kind: "sealed",
    dir,
    keys: () => Object.keys(files),
    has: (rel) => Object.prototype.hasOwnProperty.call(files, rel),
    get(rel) {
      const p = blobPath(rel);
      if (!p) return null;
      try {
        return unseal(fileKey(key, `nightside-store-file-v1:${rel}`), fs.readFileSync(p), rel);
      } catch {
        return null;
      }
    },
    size(rel) {
      const p = blobPath(rel);
      const st = p ? fs.statSync(p, { throwIfNoEntry: false }) : null;
      return st ? st.size - 28 : null;
    },
    /** Writes several files, then saves the index once. entries: [[rel, Buffer]]. */
    putMany(entries) {
      let added = false;
      for (const [rel, buf] of entries) {
        if (!files[rel]) {
          files[rel] = crypto.randomBytes(16).toString("hex");
          added = true;
        }
        writeAtomic(path.join(dir, files[rel]), seal(fileKey(key, `nightside-store-file-v1:${rel}`), Buffer.from(buf), rel));
      }
      if (added) persist();
    },
    put(rel, buf) {
      this.putMany([[rel, buf]]);
    },
    /** Forgets several files in the index first, then removes their blobs. */
    delMany(rels) {
      const gone = [];
      for (const rel of rels) {
        if (files[rel]) gone.push(files[rel]);
        delete files[rel];
      }
      if (!gone.length) return;
      persist();
      for (const n of gone) fs.rmSync(path.join(dir, n), { force: true });
    },
    /** Removes the index once the store is empty (after converting back). */
    dropIfEmpty() {
      if (Object.keys(files).length === 0) fs.rmSync(indexFile, { force: true });
    },
    close() {
      key.fill(0);
      indexKey.fill(0);
      files = {};
    },
  };
}

function openMemory() {
  let files = new Map();
  return {
    kind: "memory",
    dir: null,
    keys: () => [...files.keys()],
    has: (rel) => files.has(rel),
    get: (rel) => (files.has(rel) ? Buffer.from(files.get(rel)) : null),
    size: (rel) => (files.has(rel) ? files.get(rel).length : null),
    putMany(entries) {
      for (const [rel, buf] of entries) {
        const old = files.get(rel);
        if (old) old.fill(0);
        files.set(rel, Buffer.from(buf));
      }
    },
    put(rel, buf) {
      this.putMany([[rel, buf]]);
    },
    delMany(rels) {
      for (const rel of rels) {
        const old = files.get(rel);
        if (old) old.fill(0);
        files.delete(rel);
      }
    },
    dropIfEmpty() {},
    close() {
      for (const b of files.values()) b.fill(0);
      files = new Map();
    },
  };
}

module.exports = { openSealed, openMemory, hasSealed, seal, unseal, fileKey, BLOB_RE };
