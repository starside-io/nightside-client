// Offline search (docs/specs/03-search.md).
//
// Kept in memory in the main process, rebuilt from the store when messages
// change, and never written to disk.

"use strict";

/** Lowercase, accents folded, spaces collapsed. */
function fold(s) {
  return String(s || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function terms(query) {
  return fold(query)
    .split(" ")
    .map((t) => t.trim())
    .filter((t) => t.length >= 1);
}

function createIndex() {
  let docs = new Map(); // ref -> folded text

  return {
    /** Replaces the index with the given store summaries (with _text). */
    rebuild(summaries) {
      const next = new Map();
      for (const s of summaries) next.set(`${s.inboxId}/${s.id}`, fold(s._text));
      docs = next;
    },
    /** Refs whose text holds every term of the query. */
    match(query) {
      const ts = terms(query);
      if (!ts.length) return null;
      const out = new Set();
      for (const [ref, text] of docs) {
        if (ts.every((t) => text.includes(t))) out.add(ref);
      }
      return out;
    },
    size: () => docs.size,
  };
}

module.exports = { createIndex, fold, terms };
