// New drop wizard (docs/specs/20-new-drop-wizard.md).
//
// Makes a key and a signed descriptor for a new drop, in a folder of its own
// under ~/.nightside/<slug>/ (NIGHTSIDE_CLIENT_DROPS names another base
// folder, for tests). Every file is written by the command line: the key by
// 'nightside init', the descriptor by 'nightside descriptor'. The app only
// passes paths and never reads the key file. Nothing is overwritten.
//
// The first half is plain Node, so it can be tested on its own; register()
// at the end wires it to the window through IPC.

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const doh = require("./doh");
const { parseDescriptorText } = require("./lookup");

const PRESETS = require("./drop-presets.json");

// Folders under the base that belong to something else.
const RESERVED = new Set(["client"]);
const PROFILES = ["tip", "contact", "file"]; // what a drop takes today (spec/carriers/http.md, H11)
const DAY = 86400;

/** The folder that holds the drops' folders: ~/.nightside, or NIGHTSIDE_CLIENT_DROPS. */
function dropsBase(env = process.env, home = os.homedir()) {
  if (env.NIGHTSIDE_CLIENT_DROPS) return path.resolve(env.NIGHTSIDE_CLIENT_DROPS);
  // A test run must never write next to the person's real keys.
  if (env.NODE_TEST_CONTEXT) throw new Error("tests must set NIGHTSIDE_CLIENT_DROPS");
  return path.join(home, ".nightside");
}

/** A folder name from the drop's name: "Tip line" gives "tip-line". */
function slugify(name) {
  const s = String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || "drop";
}

/** Where a drop of this name goes, and whether that folder is free. */
function folderFor(base, name) {
  const slug = slugify(name);
  const dir = path.join(base, slug);
  const reserved = RESERVED.has(slug);
  return { slug, dir, reserved, exists: reserved || fs.existsSync(dir) };
}

/** The presets, checked, so a mistake in the data file shows at once. */
function presets(data = PRESETS) {
  const list = Array.isArray(data.presets) ? data.presets : [];
  for (const p of list) {
    if (!p.id || !p.title || !Array.isArray(p.profiles) || !Array.isArray(p.accept)) throw new Error(`preset ${p.id || "?"} is incomplete`);
    for (const pr of p.profiles) if (!PROFILES.includes(pr.name)) throw new Error(`preset ${p.id}: a drop does not take the profile ${pr.name}`);
    if (!p.custom && !p.accept.length) throw new Error(`preset ${p.id} accepts nothing`);
    if (!(p.limitCompact > 0 && p.limitMessage >= p.limitCompact)) throw new Error(`preset ${p.id}: bad limits`);
  }
  return { presets: list, customChoices: data.customChoices };
}

/** The drop's https address, cleaned, or a plain-language error. */
function httpAddress(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Enter the web address your drop will have, such as https://tips.example.com/v1.");
  if (/\s/.test(raw)) throw new Error("A web address has no spaces. Check that it was typed or pasted whole.");
  if (!/^https:\/\//i.test(raw)) throw new Error("The web address must start with https:// (with an s), so the connection is encrypted.");
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("That web address is not valid. It looks like https://tips.example.com/v1.");
  }
  if (u.username || u.password) throw new Error("A drop's web address has no user name or password in it.");
  if (u.search || u.hash) throw new Error("A drop's web address has no ? or # part.");
  if (/\.onion$/i.test(u.hostname)) throw new Error("This is an onion address. Put it in the onion field below instead.");
  if (u.pathname.startsWith("/.well-known")) throw new Error("Use the drop's own address, not the /.well-known part. For example https://tips.example.com/v1.");
  return u.href.replace(/\/+$/, "");
}

/** An optional onion address (Tor), cleaned, or "" when none was given. */
function onionAddress(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error("That onion address is not valid. It looks like http://, 56 letters and digits, then .onion.");
  }
  if (!/^https?:$/.test(u.protocol) || !/^[a-z2-7]{56}\.onion$/i.test(u.hostname)) {
    throw new Error("That onion address is not valid. It looks like http://, 56 letters and digits, then .onion.");
  }
  if (u.username || u.password || u.search || u.hash) throw new Error("An onion address has no user name, ? or # part.");
  return u.href.toLowerCase().replace(/\/+$/, "");
}

/**
 * The person's choices, made whole from the preset they picked. Returns
 * { presetId, http, onion, profiles: [{ name, ttl, archive }], accept,
 * limitCompact, limitMessage } or throws a plain-language error.
 */
function resolveChoices(input, data = PRESETS) {
  const i = input || {};
  const { presets: list, customChoices } = presets(data);
  const preset = list.find((p) => p.id === i.presetId);
  if (!preset) throw new Error("Choose what kind of drop this is.");
  const out = { presetId: preset.id, http: httpAddress(i.http), onion: onionAddress(i.onion), profiles: [], accept: [], limitCompact: preset.limitCompact, limitMessage: preset.limitMessage };
  if (!preset.custom) {
    out.profiles = preset.profiles.map((p) => ({ name: p.name, ttl: p.ttlDays ? p.ttlDays * DAY : null, archive: Boolean(p.archive) }));
    out.accept = preset.accept.slice();
    return out;
  }
  const c = i.custom || {};
  const picked = Array.isArray(c.profiles) ? c.profiles : [];
  const maxDays = (customChoices && customChoices.maxTtlDays) || 365;
  for (const name of PROFILES) {
    const p = picked.find((x) => x && x.name === name);
    if (!p) continue;
    const days = Number(p.ttlDays);
    if (!Number.isInteger(days) || days < 1 || days > maxDays) throw new Error(`Keep for: a whole number of days from 1 to ${maxDays}.`);
    // Only tips may be kept after reading (spec/schema.md, decision 37).
    out.profiles.push({ name, ttl: days * DAY, archive: name === "tip" && Boolean(p.archive) });
  }
  if (!out.profiles.length) throw new Error("Choose at least one kind of message the drop takes.");
  const sizes = ((customChoices && customChoices.sizes) || []).map((s) => s.bytes);
  const size = Number(c.limitMessage);
  if (!sizes.includes(size)) throw new Error("Choose the largest message the drop takes.");
  out.limitMessage = size;
  const types = String(c.accept || "")
    .split(/[\s,]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  for (const t of types) if (!/^[a-z0-9][a-z0-9.-]{0,40}\/v[0-9]{1,3}$/.test(t)) throw new Error(`"${t}" is not a message type. A type looks like tip/v1: a name, a slash, then v and a number.`);
  out.accept = types.length ? [...new Set(types)] : out.profiles.map((p) => `${p.name}/v1`);
  return out;
}

/** The arguments of 'nightside descriptor' for these choices. */
function descriptorArgs(out, keyFile, choice) {
  const args = ["descriptor", "--out", out, "--key", keyFile, "--carrier", `http=${choice.http}`];
  if (choice.onion) args.push("--carrier", `onion=${choice.onion}`);
  args.push("--limit-compact", String(choice.limitCompact), "--limit-message", String(choice.limitMessage));
  for (const t of choice.accept) args.push("--accept", t);
  for (const p of choice.profiles) {
    args.push("--profile", p.name);
    if (p.ttl) args.push("--profile-ttl", String(p.ttl));
    if (p.archive) args.push("--profile-archive");
  }
  return args;
}

/** The fingerprint 'nightside init' printed. */
function parseInit(stdout) {
  const m = String(stdout || "").match(/^fingerprint ([a-z2-7]{52})$/m);
  return m ? m[1] : null;
}

/**
 * The TXT record 'nightside descriptor --print-dns' printed:
 *   LOCAL._nightside.DOMAIN.  3600  IN  TXT  "v=ns1; k=...; d=..."
 * Text over 255 bytes comes as several quoted strings.
 */
function parseDnsRecord(stdout) {
  const line = String(stdout || "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /\bTXT\b/.test(l));
  if (!line) return null;
  const m = line.match(/^(\S+)\s+(\d+)\s+IN\s+TXT\s+(.+)$/);
  if (!m) return null;
  const strings = [...m[3].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1].replace(/\\(.)/g, "$1"));
  if (!strings.length) return null;
  const text = strings.join("");
  const fields = {};
  for (const part of text.split(";")) {
    const kv = part.trim().match(/^([a-z0-9]+)=(.*)$/i);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  if (fields.v !== "ns1" || !/^[a-z2-7]{52}$/.test(fields.k || "")) return null;
  return { name: m[1], ttl: Number(m[2]), type: "TXT", strings, text, fields };
}

/**
 * The record with its name filled in from the name address the person wants
 * (tips@example.com gives tips._nightside.example.com). Without an address,
 * the name keeps LOCAL and DOMAIN for the person to fill in.
 */
function fillDnsRecord(rec, nameAddress) {
  const raw = String(nameAddress || "").trim();
  if (!raw) return { ...rec, address: "", host: rec.name.replace(/\.$/, ""), domain: "" };
  const rn = doh.recordName(raw);
  if (!rn) throw new Error("That name address is not valid. It looks like tips@example.com: a short name, @, then a domain you own.");
  return { ...rec, address: `${rn.local}@${rn.domain}`, name: `${rn.name}.`, host: rn.name, domain: rn.domain };
}

/** The record's text as a DNS provider's form wants it: plain, or quoted strings when it is split. */
function dnsValue(rec) {
  return rec.strings.length === 1 ? rec.strings[0] : rec.strings.map((s) => `"${s}"`).join(" ");
}

/** Where the descriptor must be served: /.well-known/nightside on each address's origin. */
function descriptorUrls(choice) {
  return [choice.http, choice.onion].filter(Boolean).map((a) => new URL("/.well-known/nightside", a).href);
}

/** The command line's error, in words the person can act on. */
function plainError(raw, what) {
  const r = String(raw || "");
  if (/already exists|never overwritten/i.test(r)) return { title: "A file with that name is already there, and Nightside never replaces it.", detail: "Go back and choose another name for the drop.", raw: r };
  if (/permission denied|read-only/i.test(r)) return { title: `The ${what} could not be written.`, detail: "This account cannot write to that folder. Check that your user folder is not full or locked.", raw: r };
  if (/address|carrier|url/i.test(r)) return { title: "The Nightside tools did not accept a web address.", detail: "Go back to the address step and check what you typed.", raw: r };
  return { title: `The ${what} could not be made.`, detail: "The Nightside tools reported the error below. Nothing was overwritten.", raw: r };
}

/**
 * The wizard's work, with the command line runner passed in.
 * deps: { run(args, opts), base() }.
 */
function createNewDrop(deps) {
  const base = deps.base || (() => dropsBase());

  /** Makes the key with 'nightside init'. Refuses a folder that exists. */
  async function makeKey(name) {
    const clean = String(name || "").trim().slice(0, 80);
    if (!clean) throw new Error("Give the drop a name first.");
    const root = base();
    const f = folderFor(root, clean);
    if (f.reserved) throw new Error(`The name "${clean}" is kept for the app's own settings. Choose another name.`);
    if (f.exists) throw new Error(`There is already a folder for "${clean}" (${f.slug}). Nightside never replaces it, so choose another name.`);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const r = await deps.run(["init", "--dir", f.dir], { timeoutMs: 60000 });
    if (r.code !== 0) {
      const e = new Error("key");
      e.plain = plainError(r.error || r.stderr, "key");
      throw e;
    }
    const fingerprint = parseInit(r.stdout);
    const keyFile = path.join(f.dir, "key.cbor");
    if (!fingerprint || !fs.existsSync(keyFile)) {
      const e = new Error("key");
      e.plain = { title: "The key could not be made.", detail: "The Nightside tools did not say where they wrote it.", raw: r.stdout + r.stderr };
      throw e;
    }
    return { name: clean, slug: f.slug, dir: f.dir, keyFile, fingerprint, descriptor: null };
  }

  /**
   * Signs the descriptor into the drop's folder with 'nightside descriptor'.
   * Signing again in the same wizard replaces the descriptor this wizard
   * signed: the new one is written beside it under a fresh name, then moved
   * over it. A descriptor this wizard did not sign is never replaced.
   */
  async function sign(draft, choice) {
    const file = path.join(draft.dir, "descriptor.cbor");
    const mine = draft.descriptor && fs.existsSync(file);
    if (fs.existsSync(file) && !mine) throw new Error("A signed address card is already in this drop's folder, and Nightside never replaces it. Start again with another name.");
    const out = mine ? path.join(draft.dir, `descriptor.next-${crypto.randomBytes(4).toString("hex")}.cbor`) : file;
    const r = await deps.run(descriptorArgs(out, draft.keyFile, choice), { timeoutMs: 60000 });
    if (r.code !== 0) {
      fs.rmSync(out, { force: true });
      const e = new Error("descriptor");
      e.plain = plainError(r.error || r.stderr, "signed address card");
      throw e;
    }
    if (mine) fs.renameSync(out, file);
    // Read back what was signed, as the lookup reads a drop's descriptor.
    const shown = await deps.run(["inspect", file, "--as", "descriptor"], { timeoutMs: 30000 });
    const facts = shown.code === 0 ? parseDescriptorText(shown.stdout) : null;
    if (!facts || !facts.verified || facts.fingerprint !== draft.fingerprint) {
      const e = new Error("descriptor");
      e.plain = { title: "The signed address card did not check out.", detail: "Its signatures or its key are not the ones just made. Start again with another name.", raw: shown.stdout + shown.stderr };
      throw e;
    }
    draft.descriptor = file;
    draft.choice = choice;
    return { file, facts };
  }

  /** The DNS record of a name address, from 'nightside descriptor --print-dns'. */
  async function dnsRecord(draft, nameAddress) {
    if (!draft.descriptor) throw new Error("Sign the address card first.");
    const r = await deps.run(["descriptor", "--print-dns", draft.descriptor], { timeoutMs: 30000 });
    const rec = r.code === 0 ? parseDnsRecord(r.stdout) : null;
    if (!rec) {
      const e = new Error("dns");
      e.plain = { title: "The DNS record could not be made.", detail: "The Nightside tools reported the error below.", raw: r.error || r.stdout + r.stderr };
      throw e;
    }
    const full = fillDnsRecord(rec, nameAddress);
    return { ...full, value: dnsValue(full) };
  }

  return { makeKey, sign, dnsRecord };
}

// ---------- the window's side ----------

const DOC_PAGES = {
  drop: "drop/",
  quickStart: "quick-start/#3-run-a-drop",
  addresses: "addresses/#name-address",
  severalDrops: "several-drops/",
};

/**
 * Wires the wizard to the window. The page gets tokens and words to show;
 * paths stay here, except the key file's, which the add inbox wizard (01)
 * takes as it takes a picked key.
 * deps: { ipcMain, run, shell, describeKey, docsUrl, platform }.
 */
function register(deps) {
  const nd = createNewDrop({ run: deps.run });
  const drafts = new Map(); // token -> draft
  const home = os.homedir();
  const shown = (p) => (deps.platform && deps.platform.isWin ? p : p.replace(home, "~"));
  const plainFail = (err) => ({ ok: false, error: err.plain || { title: err.message, detail: "", raw: "" } });
  const handle = (channel, fn) =>
    deps.ipcMain.handle(channel, async (_e, ...args) => {
      try {
        return await fn(...args);
      } catch (err) {
        return plainFail(err);
      }
    });
  const draftOf = (token) => {
    const d = drafts.get(String(token || ""));
    if (!d) throw new Error("This drop is no longer being set up here. Start the wizard again.");
    return d;
  };

  handle("newdrop:presets", () => {
    const base = dropsBase();
    return { ok: true, ...presets(), base: shown(base), synced: deps.platform.syncedFolder(path.join(base, "x"), home) };
  });
  handle("newdrop:folder", (name) => {
    const f = folderFor(dropsBase(), String(name || "").trim() || "drop");
    return { ok: true, slug: f.slug, folder: shown(f.dir), exists: f.exists, reserved: f.reserved };
  });
  handle("newdrop:makeKey", async (name) => {
    const d = await nd.makeKey(name);
    const token = crypto.randomBytes(12).toString("hex");
    drafts.set(token, d);
    const info = deps.describeKey(d.keyFile);
    return { ok: true, token, slug: d.slug, folder: shown(d.dir), keyName: path.basename(d.keyFile), fingerprint: d.fingerprint, synced: info.synced };
  });
  handle("newdrop:sign", async (token, input) => {
    const d = draftOf(token);
    let choice;
    try {
      choice = resolveChoices(input);
    } catch (err) {
      return { ok: false, step: "where", error: { title: err.message, detail: "", raw: "" } };
    }
    const r = await nd.sign(d, choice);
    return { ok: true, fileName: path.basename(r.file), folder: shown(d.dir), facts: r.facts, descriptorUrls: descriptorUrls(choice), choice };
  });
  handle("newdrop:dns", async (token, nameAddress) => {
    const rec = await nd.dnsRecord(draftOf(token), nameAddress);
    return { ok: true, record: { name: rec.name, host: rec.host, ttl: rec.ttl, type: rec.type, value: rec.value, address: rec.address, domain: rec.domain } };
  });
  handle("newdrop:reveal", (token, what) => {
    const d = draftOf(token);
    // Shows the file in Finder or File Explorer; its bytes are never read here.
    deps.shell.showItemInFolder(what === "key" ? d.keyFile : d.descriptor || d.keyFile);
    return { ok: true };
  });
  handle("newdrop:docs", (page) => {
    const p = DOC_PAGES[String(page)];
    if (p) deps.shell.openExternal(`${deps.docsUrl}${p}`);
    return { ok: Boolean(p) };
  });
  // What the add inbox wizard is prefilled with.
  handle("newdrop:inbox", (token) => {
    const d = draftOf(token);
    if (!d.descriptor) throw new Error("Sign the address card first.");
    return { ok: true, name: d.name, dropUrl: d.choice.http, key: deps.describeKey(d.keyFile) };
  });
  handle("newdrop:forget", (token) => {
    drafts.delete(String(token || ""));
    return { ok: true };
  });
}

module.exports = {
  dropsBase,
  slugify,
  folderFor,
  presets,
  httpAddress,
  onionAddress,
  resolveChoices,
  descriptorArgs,
  parseInit,
  parseDnsRecord,
  fillDnsRecord,
  dnsValue,
  descriptorUrls,
  createNewDrop,
  register,
  RESERVED,
  DOC_PAGES,
};
