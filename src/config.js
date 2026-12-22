// Settings, version 2 (docs/specs/00-foundations.md, F1).
//
// ~/.nightside/client/config.json, or the file named by NIGHTSIDE_CLIENT_CONFIG.
// It holds app settings and a list of inboxes, and never a secret.

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

function configFile() {
  if (process.env.NIGHTSIDE_CLIENT_CONFIG) return process.env.NIGHTSIDE_CLIENT_CONFIG;
  // A test run must never read or write the person's real settings.
  if (process.env.NODE_TEST_CONTEXT) throw new Error("tests must set NIGHTSIDE_CLIENT_CONFIG");
  return path.join(os.homedir(), ".nightside", "client", "config.json");
}

const APP_DEFAULTS = {
  storage: "disk",
  lock: { enabled: false, touchId: false, idleMinutes: 0 },
  tor: { proxy: "", always: false },
  doh: "",
  // The sent box (spec 16): keep the text and files of what is sent.
  sent: { keepCopy: true },
};

// disk: plain files (default). encrypted: sealed files (spec 05). memory: no-trace mode (spec 07).
const STORAGE = ["disk", "encrypted", "memory"];
const IDLE_MINUTES = [0, 1, 5, 15, 60];

const INBOX_DEFAULTS = {
  id: "",
  name: "",
  source: "drop",
  dropUrl: "",
  folder: "",
  keyFile: "",
  afterRead: "keep",
  ackFailed: false,
  via: "auto",
  checkOnLaunch: true,
  autoCheckMinutes: 0,
};

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function newInboxId(taken = new Set()) {
  for (;;) {
    const bytes = crypto.randomBytes(6);
    const id = [...bytes].map((b) => ID_ALPHABET[b & 31]).join("");
    if (!taken.has(id)) return id;
  }
}

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A readable default name for an inbox, from its address. */
function nameFromAddress(source, dropUrl, folder) {
  if (source === "folder") return path.basename(folder || "") || "Folder";
  const at = String(dropUrl).match(/^[^@\s/]+@([^@\s/]+)$/);
  if (at) return at[1];
  const key = String(dropUrl).match(/^ns1:[a-z2-7]+@(.+)$/i);
  if (key) return key[1];
  try {
    return new URL(dropUrl).hostname || "My drop";
  } catch {
    return "My drop";
  }
}

function pick(defaults, raw) {
  const out = {};
  for (const [k, v] of Object.entries(defaults)) {
    const r = raw && raw[k];
    if (v && typeof v === "object") out[k] = pick(v, r);
    else out[k] = typeof r === typeof v ? r : v;
  }
  return out;
}

/** Turns a version 1 file (one drop, flat) into version 2. */
function migrateV1(raw) {
  const inbox = pick(INBOX_DEFAULTS, raw);
  inbox.id = newInboxId();
  inbox.name = nameFromAddress(inbox.source, inbox.dropUrl, inbox.folder);
  const app = pick(APP_DEFAULTS, {});
  if (typeof raw.doh === "string") app.doh = raw.doh;
  if (typeof raw.torProxy === "string") app.tor.proxy = raw.torProxy;
  const configured = inbox.keyFile && (inbox.source === "drop" ? inbox.dropUrl : inbox.folder);
  return { version: 2, app, inboxes: configured ? [inbox] : [] };
}

function normalize(raw) {
  const app = pick(APP_DEFAULTS, raw.app || {});
  // Tor (spec 09, decision 4): a proxy address from before the switch existed keeps Tor on.
  if (app.tor.proxy) app.tor.always = true;
  const seen = new Set();
  const inboxes = [];
  for (const r of Array.isArray(raw.inboxes) ? raw.inboxes : []) {
    const ib = pick(INBOX_DEFAULTS, r);
    if (!/^[a-z2-7]{6}$/.test(ib.id) || seen.has(ib.id)) ib.id = newInboxId(seen);
    seen.add(ib.id);
    if (!ib.name) ib.name = nameFromAddress(ib.source, ib.dropUrl, ib.folder);
    inboxes.push(ib);
  }
  return { version: 2, app, inboxes };
}

/**
 * Reads the settings, migrating a version 1 file in place (the old file is
 * kept as config.v1.json). A missing or unreadable file gives empty settings.
 * Returns { config, migrated }.
 */
function load() {
  const file = configFile();
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object") return { config: normalize({}), migrated: false };
  if (raw.version === 2) return { config: normalize(raw), migrated: false };
  const config = migrateV1(raw);
  fs.copyFileSync(file, path.join(path.dirname(file), "config.v1.json"));
  save(config);
  return { config, migrated: true };
}

function save(config) {
  writeFileAtomic(configFile(), `${JSON.stringify(config, null, 2)}\n`);
}

function isLoopback(url) {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
}

function oneOf(value, allowed, message) {
  if (!allowed.includes(value)) throw new Error(message);
  return value;
}

const str = (v) => String(v == null ? "" : v).trim();

/**
 * Checks one inbox and returns a clean copy. Errors are written for the person
 * reading them, not for a developer.
 */
function validateInbox(input) {
  const ib = {
    id: str(input.id),
    name: str(input.name).slice(0, 80),
    source: oneOf(str(input.source) || "drop", ["drop", "folder"], "Choose where messages come from."),
    dropUrl: str(input.dropUrl),
    folder: str(input.folder),
    keyFile: str(input.keyFile),
    afterRead: oneOf(str(input.afterRead) || "keep", ["keep", "delete"], "Choose what happens on the drop after reading."),
    ackFailed: Boolean(input.ackFailed),
    via: oneOf(str(input.via) || "auto", ["auto", "onion", "http"], "Choose a route."),
    checkOnLaunch: input.checkOnLaunch === undefined ? true : Boolean(input.checkOnLaunch),
    autoCheckMinutes: Number(input.autoCheckMinutes) || 0,
  };
  if (!ib.name) throw new Error("Give this inbox a name, so you can tell it apart from others.");
  if (ib.source === "drop") {
    if (!ib.dropUrl) throw new Error("Enter the address of your drop.");
    if (/\s/.test(ib.dropUrl)) throw new Error("The drop address cannot contain spaces.");
    const looksLike =
      /^https?:\/\//i.test(ib.dropUrl) || /^ns1:[a-z2-7]{52}@\S+$/i.test(ib.dropUrl) || /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/.test(ib.dropUrl) || path.isAbsolute(ib.dropUrl);
    if (!looksLike) {
      throw new Error("That does not look like a drop address. It starts with https://, or looks like contact@example.com, or ns1:...@example.com.");
    }
    if (/^http:\/\//i.test(ib.dropUrl)) {
      let host = "";
      try {
        host = new URL(ib.dropUrl).hostname;
      } catch {
        host = "";
      }
      if (!host.endsWith(".onion") && !isLoopback(ib.dropUrl)) {
        throw new Error("The address must start with https:// (plain http is only allowed for onion addresses).");
      }
    }
  } else if (!path.isAbsolute(ib.folder)) {
    throw new Error("Choose the folder that senders write into.");
  }
  if (!ib.keyFile) throw new Error("Choose your key file.");
  if (!path.isAbsolute(ib.keyFile)) throw new Error("Choose the key file with the Choose button.");
  if (!Number.isInteger(ib.autoCheckMinutes) || ib.autoCheckMinutes < 0 || ib.autoCheckMinutes > 1440) {
    throw new Error("Check every: a whole number of minutes from 0 to 1440.");
  }
  if (ib.autoCheckMinutes > 0 && ib.autoCheckMinutes < 5) {
    throw new Error("Check every: at least 5 minutes, so the drop is not asked too often.");
  }
  if (ib.afterRead === "keep") ib.ackFailed = false;
  return ib;
}

function validateApp(input, inboxes = []) {
  const app = pick(APP_DEFAULTS, input || {});
  app.doh = str(app.doh);
  app.tor.proxy = str(app.tor.proxy);
  app.storage = oneOf(app.storage, STORAGE, "Choose how messages are kept on this Mac.");
  if (app.doh && !/^https:\/\//i.test(app.doh)) throw new Error("The DNS over HTTPS server must start with https://");
  if (app.tor.proxy && !/^socks5h:\/\/[^/\s]+:\d+\/?$/i.test(app.tor.proxy)) {
    throw new Error("The Tor address must look like socks5h://127.0.0.1:9050");
  }
  app.tor.always = Boolean(app.tor.always || app.tor.proxy);
  if (!app.tor.always && inboxes.some((ib) => ib.via === "onion")) {
    throw new Error("An inbox routes through onion addresses only, which needs Tor. Change its route first, under Settings, Inboxes.");
  }
  app.lock.idleMinutes = oneOf(Number(app.lock.idleMinutes) || 0, IDLE_MINUTES, "Lock after: choose off, 1, 5, 15 or 60 minutes.");
  app.lock.enabled = Boolean(app.lock.enabled);
  app.lock.touchId = Boolean(app.lock.touchId);
  // An encrypted store needs the passphrase at every launch, so the lock is on (spec 06).
  if (app.storage === "encrypted") app.lock.enabled = true;
  if (!app.lock.enabled) app.lock.touchId = false;
  app.sent.keepCopy = app.sent.keepCopy !== false;
  return app;
}

/** The same drop written two ways compares equal: case of the host, a trailing slash. */
function sameAddress(a, b) {
  const norm = (s) => {
    const t = String(s || "").trim().replace(/\/+$/, "");
    try {
      const u = new URL(t);
      return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return t.toLowerCase();
    }
  };
  return norm(a) === norm(b);
}

/** Another inbox that already reads the same drop or folder, or null. */
function duplicateOf(inboxes, ib) {
  return (
    inboxes.find(
      (x) =>
        x.id !== ib.id &&
        x.source === ib.source &&
        (ib.source === "drop" ? sameAddress(x.dropUrl, ib.dropUrl) : path.resolve(x.folder) === path.resolve(ib.folder)),
    ) || null
  );
}

/** Adds or replaces an inbox (by id) and saves. Returns the saved inbox. */
function putInbox(config, input) {
  const ib = validateInbox(input);
  const dup = duplicateOf(config.inboxes, ib);
  if (dup) throw new Error(`You already have this ${ib.source === "drop" ? "drop" : "folder"} as "${dup.name}".`);
  const taken = new Set(config.inboxes.map((x) => x.id));
  const i = config.inboxes.findIndex((x) => x.id === ib.id);
  if (i === -1) ib.id = newInboxId(taken);
  if (ib.via === "onion" && !(config.app.tor.always || config.app.tor.proxy)) throw new Error("Routing through onion addresses needs Tor. Turn it on under Settings, Network.");
  const next = { ...config, inboxes: config.inboxes.slice() };
  if (i === -1) next.inboxes.push(ib);
  else next.inboxes[i] = ib;
  save(next);
  return { config: next, inbox: ib };
}

function removeInbox(config, id) {
  const next = { ...config, inboxes: config.inboxes.filter((x) => x.id !== id) };
  save(next);
  return next;
}

function setApp(config, input) {
  const next = { ...config, app: validateApp(input, config.inboxes) };
  save(next);
  return next;
}

module.exports = {
  APP_DEFAULTS,
  STORAGE,
  IDLE_MINUTES,
  INBOX_DEFAULTS,
  configFile,
  load,
  save,
  validateInbox,
  validateApp,
  putInbox,
  duplicateOf,
  sameAddress,
  removeInbox,
  setApp,
  newInboxId,
  nameFromAddress,
  isLoopback,
  writeFileAtomic,
};
