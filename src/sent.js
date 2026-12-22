// Sent box (docs/specs/16-sent-box.md): every message sent from the app, and
// its receipt words.
//
// The list (recipient, date, first line, status, the kept copy and the
// owner's reply) lives in the store backend, so it follows the encrypted
// store (05) and no-trace mode (07). The receipt words never do: they are
// kept in the vault under "receipts", one entry per sent message. In no-trace
// mode they are kept in this process's memory only, and are gone when the
// app quits, restarts or locks (owner decision). They are never written
// anywhere else and never logged.

"use strict";

const crypto = require("node:crypto");

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function newId() {
  const bytes = crypto.randomBytes(16);
  let out = "";
  for (const b of bytes) out += ID_ALPHABET[b & 31];
  return out;
}

/**
 * store(): the current store (null while locked). vault: the vault.
 * sessionOnly: true in no-trace mode.
 */
function createSentBox({ store, vault, sessionOnly = false }) {
  // Words held in memory: every word in no-trace mode, and, in the other
  // modes, words that arrived while the vault could not take them.
  const memory = new Map();

  const st = () => {
    const s = store();
    if (!s) throw new Error("Nightside is locked.");
    return s;
  };

  function get(id) {
    let buf;
    try {
      buf = st().sentGet(id, "record.json");
    } catch {
      return null;
    }
    if (!buf) return null;
    try {
      return JSON.parse(buf.toString("utf8"));
    } catch {
      return null;
    }
  }

  function put(rec) {
    st().sentPut(rec.id, "record.json", Buffer.from(JSON.stringify(rec)));
    return rec;
  }

  /** Every sent message, newest first. */
  function list() {
    return st()
      .sentIds()
      .map(get)
      .filter(Boolean)
      .sort((a, b) => String(b.sentAt).localeCompare(String(a.sentAt)));
  }

  function vaultWords() {
    if (!vault.isUnlocked()) return null;
    const w = vault.get("receipts");
    return w && typeof w === "object" ? w : {};
  }

  /**
   * What must happen before words can be kept: null when they can be kept
   * now, "create" when no passphrase is set yet, "unlock" when the vault is
   * closed. In no-trace mode words go to memory, so nothing is needed.
   */
  function vaultNeed() {
    if (sessionOnly || vault.isUnlocked()) return null;
    return vault.exists() ? "unlock" : "create";
  }

  /** Keeps the words of a sent message. Returns where: "vault" or "memory". */
  function keepWords(id, words) {
    if (!sessionOnly && vault.isUnlocked()) {
      vault.set("receipts", { ...vaultWords(), [id]: words });
      return "vault";
    }
    memory.set(id, words);
    return "memory";
  }

  /** The words of a sent message, or null (none, locked, or lost with a restart). */
  function words(id) {
    if (memory.has(id)) return memory.get(id);
    const w = vaultWords();
    return w && typeof w[id] === "string" ? w[id] : null;
  }

  /** Whether the words are here: true, false, or null when the vault is locked. */
  function hasWords(id) {
    if (memory.has(id)) return true;
    const w = vaultWords();
    if (!w) return sessionOnly ? false : null;
    return typeof w[id] === "string";
  }

  function forgetWords(id) {
    memory.delete(id);
    const w = vaultWords();
    if (w && Object.prototype.hasOwnProperty.call(w, id)) {
      const { [id]: _gone, ...rest } = w;
      vault.set("receipts", rest);
    }
  }

  async function remove(id) {
    forgetWords(id);
    await st().sentDelete(id);
  }

  /** Forgets the words held in memory (no-trace mode ends with a lock or quit). */
  function clearMemory() {
    memory.clear();
  }

  return { newId, get, put, list, remove, vaultNeed, keepWords, words, hasWords, forgetWords, clearMemory, sessionOnly };
}

module.exports = { createSentBox, newId };
