// Contacts with fingerprint pinning (docs/specs/11-contacts.md).
//
// Saved drops of other people, pinned to the fingerprint seen the first time
// (trust on first use). A different fingerprint later is never accepted on
// its own: only acceptKey, which the person chooses after a loud warning,
// changes a pin, and it keeps the old one in the history with the date.
//
// Kept in the vault under "contacts" (contacts reveal who the person writes
// to). In no-trace mode (spec 07) the vault is only read: additions and
// changes last for the session (decision 3 of spec 11).

"use strict";

const crypto = require("node:crypto");
const { domainToASCII } = require("node:url");

const FP = /^[a-z2-7]{52}$/;
const MAX_CONTACTS = 5000;

/** The same drop written two ways compares equal. */
function canonical(address) {
  const s = String(address || "").trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return s.toLowerCase();
    }
  }
  const lower = s.toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at > 0) {
    const host = domainToASCII(lower.slice(at + 1)) || lower.slice(at + 1);
    return `${lower.slice(0, at)}@${host}`;
  }
  return lower;
}

/** The fingerprint a key address carries, or null. */
function keyAddressFingerprint(address) {
  const m = String(address || "").trim().toLowerCase().match(/^ns1:([a-z2-7]{52})@/);
  return m ? m[1] : null;
}

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max);
}

/**
 * vault: the vault (get/set/isUnlocked). sessionOnly: true in no-trace mode,
 * where nothing is written back. now: clock, for tests.
 */
function createContacts({ vault, sessionOnly = false, now = () => new Date() }) {
  let session = []; // the working copy in no-trace mode
  let seeded = false; // whether the saved contacts were read into it

  const readable = () => sessionOnly || vault.isUnlocked();

  function load() {
    if (sessionOnly) {
      if (!seeded && vault.isUnlocked()) {
        // The saved contacts, opened during this session, join the ones added so far.
        const saved = structuredClone(vault.get("contacts") || []);
        session = [...saved, ...session.filter((c) => !saved.some((s) => canonical(s.address) === canonical(c.address)))];
        seeded = true;
      }
      return session;
    }
    if (!vault.isUnlocked()) throw new Error("Your contacts are locked.");
    const list = vault.get("contacts");
    return Array.isArray(list) ? list : [];
  }

  function save(list) {
    if (sessionOnly) session = list;
    else vault.set("contacts", list);
  }

  const find = (list, address) => list.find((c) => canonical(c.address) === canonical(address)) || null;

  function list() {
    return load()
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Saves a new contact pinned to fingerprint. The address must not be saved
   * already (a different key for a saved address goes through acceptKey).
   */
  function add({ name, address, fingerprint, notes }) {
    const all = load();
    const addr = cleanText(address, 400);
    const fp = String(fingerprint || "").trim().toLowerCase();
    if (!addr) throw new Error("Enter the drop address.");
    if (!FP.test(fp)) throw new Error("A fingerprint is 52 characters: letters a to z and digits 2 to 7.");
    const inAddress = keyAddressFingerprint(addr);
    if (inAddress && inAddress !== fp) throw new Error("This key address names another fingerprint than the one given.");
    const existing = find(all, addr);
    if (existing) {
      if (existing.fingerprint === fp) throw new Error(`This address is already saved as "${existing.name}".`);
      const e = new Error(`This address is saved as "${existing.name}" with another key.`);
      e.code = "KEY_CHANGED";
      throw e;
    }
    if (all.length >= MAX_CONTACTS) throw new Error("That is more contacts than the app keeps.");
    const c = {
      id: crypto.randomBytes(6).toString("hex"),
      name: cleanText(name, 120) || addr,
      address: addr,
      fingerprint: fp,
      notes: cleanText(notes, 4000),
      addedAt: now().toISOString(),
      lastUsedAt: null,
      history: [],
    };
    save([...all, c]);
    return c;
  }

  function update(id, { name, notes }) {
    const all = load();
    const i = all.findIndex((c) => c.id === id);
    if (i === -1) throw new Error("This contact no longer exists.");
    const next = { ...all[i] };
    if (name !== undefined) next.name = cleanText(name, 120) || next.address;
    if (notes !== undefined) next.notes = cleanText(notes, 4000);
    const copy = all.slice();
    copy[i] = next;
    save(copy);
    return next;
  }

  function remove(id) {
    const all = load();
    if (!all.some((c) => c.id === id)) return false;
    save(all.filter((c) => c.id !== id));
    return true;
  }

  /**
   * Compares what a lookup found with the saved contact for that address.
   * Returns { status: "none" | "match" | "changed" | "locked", contact }.
   * Never changes the pin.
   */
  function check(address, fingerprint) {
    if (!readable()) return { status: "locked", contact: null };
    const c = find(load(), address);
    if (!c) return { status: "none", contact: null };
    return { status: c.fingerprint === String(fingerprint).toLowerCase() ? "match" : "changed", contact: c };
  }

  /** Marks a contact as used now (a lookup that matched its pin). */
  function touch(id) {
    const all = load();
    const i = all.findIndex((c) => c.id === id);
    if (i === -1) return;
    const copy = all.slice();
    copy[i] = { ...all[i], lastUsedAt: now().toISOString() };
    save(copy);
  }

  /**
   * The person chose Accept new key: the pin becomes fingerprint, and the old
   * one goes to the history with the date it was replaced.
   */
  function acceptKey(id, fingerprint) {
    const fp = String(fingerprint || "").trim().toLowerCase();
    if (!FP.test(fp)) throw new Error("A fingerprint is 52 characters: letters a to z and digits 2 to 7.");
    const all = load();
    const i = all.findIndex((c) => c.id === id);
    if (i === -1) throw new Error("This contact no longer exists.");
    const c = all[i];
    if (c.fingerprint === fp) return c;
    const next = { ...c, fingerprint: fp, history: [...(c.history || []), { fingerprint: c.fingerprint, replacedAt: now().toISOString() }] };
    const copy = all.slice();
    copy[i] = next;
    save(copy);
    return next;
  }

  /** Name, address and fingerprint of every contact: no notes, no history. */
  function exportList() {
    return { nightsideContacts: 1, contacts: load().map((c) => ({ name: c.name, address: c.address, fingerprint: c.fingerprint })) };
  }

  /**
   * Adds the contacts of an exported file. A contact already saved with the
   * same key is skipped; one saved with another key is not changed (a pin
   * changes only through acceptKey). Returns { added, same, conflicts, invalid }.
   */
  function importList(doc) {
    const items = Array.isArray(doc) ? doc : doc && Array.isArray(doc.contacts) ? doc.contacts : null;
    if (!items) throw new Error("This file is not a Nightside contacts file.");
    const out = { added: 0, same: 0, conflicts: [], invalid: 0 };
    for (const it of items.slice(0, MAX_CONTACTS)) {
      try {
        add({ name: it && it.name, address: it && it.address, fingerprint: it && it.fingerprint, notes: "" });
        out.added++;
      } catch (err) {
        if (err.code === "KEY_CHANGED") out.conflicts.push(cleanText(it.name, 120) || cleanText(it.address, 400));
        else if (/already saved/.test(err.message)) out.same++;
        else out.invalid++;
      }
    }
    return out;
  }

  return { readable, list, add, update, remove, check, touch, acceptKey, exportList, importList, sessionOnly };
}

module.exports = { createContacts, canonical, keyAddressFingerprint };
