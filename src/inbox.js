// Inbox logic in plain Node (no Electron), so it can be tested on its own.
//
// Settings live in ~/.nightside/client/config.json (or the file named by
// NIGHTSIDE_CLIENT_CONFIG), next to the key files the CLI makes.
//
// Layout of the data directory:
//   staging/             out-dir of 'nightside inbox'; complete messages are
//                        moved out after every run, partial downloads stay
//   inbox/<id>/          one fetched message: the CLI's files (part-n,
//                        reply-to), manifest.txt, meta.json, files/ (named
//                        copies of the attached files) and reply.json once
//                        a reply was sent
//   outgoing/            reply text handed to the CLI, removed after use
//
// The key file is never read here: only its path is passed to the CLI.

"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const os = require("node:os");

/** The settings file. Nothing personal is built into the app: it all lives here. */
function configFile() {
  return process.env.NIGHTSIDE_CLIENT_CONFIG || path.join(os.homedir(), ".nightside", "client", "config.json");
}

const DEFAULT_CONFIG = {
  // Where messages come from: "drop" (an address) or "folder" (a folder carrier).
  source: "drop",
  // The drop: an https URL, a key address, a name address or a descriptor file.
  dropUrl: "",
  // The folder senders write into, when source is "folder".
  folder: "",
  // The owner key file, made by 'nightside init'.
  keyFile: "",
  // After a message is stored here: "keep" leaves it on the drop until it
  // expires, "delete" acknowledges it, which removes it from the drop.
  afterRead: "keep",
  // Also delete messages that failed to open (only with afterRead "delete").
  ackFailed: false,
  // DNS over HTTPS resolver for name addresses, empty for the CLI default.
  doh: "",
  // Tor SOCKS proxy, such as socks5h://127.0.0.1:9050, empty for none.
  torProxy: "",
  // Route: "auto", "onion" or "http".
  via: "auto",
  checkOnLaunch: true,
  // Check again every N minutes, 0 for never.
  autoCheckMinutes: 0,
};

const ID_RE = /^[a-z2-7]{52}$/;

function cliPath() {
  const pkg = `@starside-io/nightside-cli-${process.platform}-${process.arch}`;
  const dir = path.dirname(require.resolve(`${pkg}/package.json`));
  const exe = process.platform === "win32" ? "nightside.exe" : "nightside";
  return path.join(dir, "bin", exe);
}

function isLoopback(url) {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Extra arguments for a local test drop without TLS, only when asked for. */
function testArgs(dropUrl) {
  if (process.env.NIGHTSIDE_CLIENT_INSECURE_LOOPBACK === "1" && isLoopback(dropUrl)) {
    return ["--insecure-plain-http-loopback"];
  }
  return [];
}

/** The CLI's own error line, without the "nightside: " prefix. */
function errorLine(stderr, fallback) {
  const lines = String(stderr || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("nightside:") && !l.startsWith("nightside: warning:"));
  const last = lines[lines.length - 1];
  if (last) return last.replace(/^nightside:\s*/, "");
  return fallback || "the command line failed without a message";
}

function runCli(args) {
  return new Promise((resolve) => {
    execFile(
      cliPath(),
      args,
      { timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({
          code,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: code === 0 ? null : errorLine(stderr, err && err.message),
        });
      },
    );
  });
}

// ---------- config ----------

function readConfig() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(configFile(), "utf8")) || {};
  } catch {
    raw = {};
  }
  const cfg = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
    if (typeof raw[k] === typeof v && (typeof v !== "string" || raw[k] !== "" || v === "")) cfg[k] = raw[k];
  }
  return cfg;
}

function oneOf(value, allowed, name) {
  if (!allowed.includes(value)) throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
  return value;
}

function writeConfig(cfg) {
  const str = (v) => String(v == null ? "" : v).trim();
  const clean = {
    source: oneOf(str(cfg.source) || "drop", ["drop", "folder"], "Source"),
    dropUrl: str(cfg.dropUrl),
    folder: str(cfg.folder),
    keyFile: str(cfg.keyFile),
    afterRead: oneOf(str(cfg.afterRead) || "keep", ["keep", "delete"], "After reading"),
    ackFailed: Boolean(cfg.ackFailed),
    doh: str(cfg.doh),
    torProxy: str(cfg.torProxy),
    via: oneOf(str(cfg.via) || "auto", ["auto", "onion", "http"], "Route"),
    checkOnLaunch: Boolean(cfg.checkOnLaunch),
    autoCheckMinutes: Number(cfg.autoCheckMinutes) || 0,
  };
  if (clean.source === "drop" && !clean.dropUrl) throw new Error("Enter the drop address");
  if (/^http:\/\//i.test(clean.dropUrl)) {
    let host = "";
    try {
      host = new URL(clean.dropUrl).hostname;
    } catch {
      host = "";
    }
    if (!host.endsWith(".onion") && !isLoopback(clean.dropUrl)) {
      throw new Error("A plain http drop address must be an onion address: use https://");
    }
  }
  if (clean.source === "folder" && !path.isAbsolute(clean.folder)) throw new Error("Choose the folder senders write into");
  if (!clean.keyFile) throw new Error("Choose your key file");
  if (!path.isAbsolute(clean.keyFile)) throw new Error("The key file path must be absolute");
  if (clean.doh && !/^https:\/\//i.test(clean.doh)) throw new Error("The DNS over HTTPS resolver must start with https://");
  if (clean.torProxy && !/^socks5h:\/\/[^/\s]+:\d+\/?$/i.test(clean.torProxy)) {
    throw new Error("The Tor proxy must look like socks5h://127.0.0.1:9050");
  }
  if (clean.via === "onion" && !clean.torProxy) throw new Error("Routing through onion addresses needs a Tor proxy");
  if (!Number.isInteger(clean.autoCheckMinutes) || clean.autoCheckMinutes < 0 || clean.autoCheckMinutes > 1440) {
    throw new Error("Check every: a whole number of minutes from 0 to 1440");
  }
  if (clean.autoCheckMinutes > 0 && clean.autoCheckMinutes < 5) {
    throw new Error("Check every: at least 5 minutes, to stay within the drop's limits");
  }
  if (clean.afterRead === "keep") clean.ackFailed = false;
  fs.mkdirSync(path.dirname(configFile()), { recursive: true, mode: 0o700 });
  writeFileAtomic(configFile(), JSON.stringify(clean, null, 2));
  return clean;
}

/** Route options shared by inbox and reply. */
function routeArgs(cfg) {
  const args = [];
  if (cfg.doh) args.push("--doh", cfg.doh);
  if (cfg.torProxy) args.push("--tor-proxy", cfg.torProxy);
  if (cfg.via !== "auto") args.push("--via", cfg.via);
  return args;
}

function writeFileAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------- manifest parsing ----------

/**
 * Splits the CLI's printed manifests (inspect format) by message id and pulls
 * out the sender details and the parts. Unknown lines are ignored.
 */
function parseManifests(stdout) {
  const out = new Map();
  let current = null;
  let part = null;
  for (const line of String(stdout).split("\n")) {
    const head = line.match(/^\/ message ([a-z2-7]{52}):/);
    if (head) {
      current = { id: head[1], from: null, parts: [], text: `${line}\n` };
      out.set(current.id, current);
      part = null;
      continue;
    }
    if (!current) continue;
    current.text += `${line}\n`;
    const from = line.match(/^\s*\/ from \/ 2: (".*")\s*,?\s*$/);
    if (from && !part) {
      current.from = decodeString(from[1]);
      continue;
    }
    const p = line.match(/^\s*\/ part (\d+) \/ \{/);
    if (p) {
      part = { index: Number(p[1]), kind: null, name: null, size: null };
      current.parts.push(part);
      continue;
    }
    if (part) {
      const kind = line.match(/^\s*\/ kind \/ 1: \d+ \/ (\w+) \//);
      if (kind) part.kind = kind[1];
      const name = line.match(/^\s*\/ name \/ 2: (".*")\s*,?\s*$/);
      if (name) part.name = decodeString(name[1]);
      const size = line.match(/^\s*\/ size \/ 4: (\d+)/);
      if (size) part.size = Number(size[1]);
    }
  }
  return out;
}

function decodeString(quoted) {
  try {
    return JSON.parse(quoted);
  } catch {
    return quoted.slice(1, -1);
  }
}

/** A file name safe to create: no path, no control characters, not hidden. */
function safeName(name, fallback) {
  let n = String(name || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:]/g, "_")
    .trim()
    .replace(/^\.+/, "");
  if (!n) n = fallback;
  return n.slice(0, 200);
}

// ---------- store ----------

function dirs(dataDir) {
  return {
    staging: path.join(dataDir, "staging"),
    inbox: path.join(dataDir, "inbox"),
    outgoing: path.join(dataDir, "outgoing"),
  };
}

function ensureDirs(dataDir) {
  for (const d of Object.values(dirs(dataDir))) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

/**
 * Moves every complete message out of staging into the inbox, writing its
 * meta.json and named file copies. A message already in the inbox is left in
 * staging (nothing is deleted). Returns the ids moved.
 */
async function absorbStaging(dataDir, manifests) {
  const { staging, inbox } = dirs(dataDir);
  const moved = [];
  const entries = await fsp.readdir(staging, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory() || !ID_RE.test(e.name)) continue; // skips <id>.partial
    const src = path.join(staging, e.name);
    const files = await fsp.readdir(src);
    if (!files.includes("part-1")) continue;
    const dest = path.join(inbox, e.name);
    if (fs.existsSync(dest)) continue;
    const manifest = manifests.get(e.name) || null;
    await prepareMessage(src, e.name, manifest, files);
    await fsp.rename(src, dest);
    // Leave a marker in staging: the CLI sees the message as stored and does
    // not fetch it again while it stays on the drop.
    await fsp.mkdir(src, { mode: 0o700 });
    await fsp.writeFile(path.join(src, "stored"), `${dest}\n`, { mode: 0o600 });
    moved.push(e.name);
  }
  return moved;
}

async function prepareMessage(dir, id, manifest, files) {
  if (manifest) await fsp.writeFile(path.join(dir, "manifest.txt"), manifest.text, { mode: 0o600 });
  const partFiles = files
    .map((f) => f.match(/^part-(\d+)$/))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
  const attachments = [];
  const used = new Set();
  const filesDir = path.join(dir, "files");
  for (const n of partFiles) {
    if (n === 1) continue;
    const info = manifest ? manifest.parts.find((p) => p.index === n) : null;
    let name = safeName(info && info.name, `part-${n}`);
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    let k = 2;
    while (used.has(name.toLowerCase())) name = `${base} (${k++})${ext}`;
    used.add(name.toLowerCase());
    await fsp.mkdir(filesDir, { recursive: true, mode: 0o700 });
    await fsp.copyFile(path.join(dir, `part-${n}`), path.join(filesDir, name));
    await fsp.chmod(path.join(filesDir, name), 0o600);
    attachments.push({ part: n, name, originalName: info && info.name ? info.name : null });
  }
  const meta = {
    id,
    receivedAt: new Date().toISOString(),
    from: manifest ? manifest.from : null,
    attachments,
    canReply: files.includes("reply-to"),
  };
  writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function loadMessage(dataDir, id) {
  if (!ID_RE.test(id)) return null;
  const dir = path.join(dirs(dataDir).inbox, id);
  if (!fs.existsSync(dir)) return null;
  let meta = readJson(path.join(dir, "meta.json"));
  if (!meta) {
    const st = fs.statSync(dir);
    meta = { id, receivedAt: st.mtime.toISOString(), from: null, attachments: [], canReply: fs.existsSync(path.join(dir, "reply-to")) };
  }
  let body = "";
  try {
    body = fs.readFileSync(path.join(dir, "part-1"), "utf8");
  } catch {
    body = "";
  }
  const reply = readJson(path.join(dir, "reply.json"));
  const attachments = (meta.attachments || []).map((a) => {
    const file = path.join(dir, "files", a.name);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return { ...a, size: st ? st.size : null, image: Boolean(st && st.size <= MAX_PREVIEW && sniffImage(file)) };
  });
  return { ...meta, attachments, body, reply };
}

function listMessages(dataDir) {
  ensureDirs(dataDir);
  const { inbox } = dirs(dataDir);
  const out = [];
  for (const id of fs.readdirSync(inbox)) {
    const m = loadMessage(dataDir, id);
    if (!m) continue;
    const firstLine = m.body.split("\n").find((l) => l.trim()) || "";
    out.push({
      id: m.id,
      receivedAt: m.receivedAt,
      from: m.from,
      preview: firstLine.trim().slice(0, 160),
      attachmentCount: m.attachments.length,
      replied: Boolean(m.reply),
      read: Boolean(m.read),
    });
  }
  out.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : a.receivedAt > b.receivedAt ? -1 : 0));
  return out;
}

const IMAGE_TYPES = [
  ["image/png", [0x89, 0x50, 0x4e, 0x47]],
  ["image/jpeg", [0xff, 0xd8, 0xff]],
  ["image/gif", [0x47, 0x49, 0x46, 0x38]],
  ["image/webp", [0x52, 0x49, 0x46, 0x46], [0x57, 0x45, 0x42, 0x50]],
];

/** The image type of a file from its first bytes, or null. Never trusts the name. */
function sniffImage(file) {
  let head;
  try {
    const fd = fs.openSync(file, "r");
    head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    fs.closeSync(fd);
  } catch {
    return null;
  }
  for (const [type, magic, extra] of IMAGE_TYPES) {
    if (!magic.every((b, i) => head[i] === b)) continue;
    if (extra && !extra.every((b, i) => head[8 + i] === b)) continue;
    return type;
  }
  return null;
}

const MAX_PREVIEW = 25 * 1024 * 1024;

/** A data URL of an attached image, for the preview, or null. */
function imageDataUrl(dataDir, id, part) {
  const p = attachmentPath(dataDir, id, part);
  if (!p) return null;
  const type = sniffImage(p);
  if (!type) return null;
  const st = fs.statSync(p, { throwIfNoEntry: false });
  if (!st || st.size > MAX_PREVIEW) return null;
  return `data:${type};base64,${fs.readFileSync(p).toString("base64")}`;
}

/** Marks a message as read; the dock badge counts the others. */
function markRead(dataDir, id) {
  if (!ID_RE.test(id)) return false;
  const file = path.join(dirs(dataDir).inbox, id, "meta.json");
  const meta = readJson(file);
  if (!meta || meta.read) return Boolean(meta);
  writeFileAtomic(file, JSON.stringify({ ...meta, read: true }, null, 2));
  return true;
}

function attachmentPath(dataDir, id, part) {
  const m = loadMessage(dataDir, id);
  if (!m) return null;
  const a = m.attachments.find((x) => x.part === part);
  if (!a) return null;
  return path.join(dirs(dataDir).inbox, id, "files", a.name);
}

// ---------- actions ----------

/** Fetch every message into staging, then move them into the inbox. */
async function checkInbox(dataDir) {
  ensureDirs(dataDir);
  const cfg = readConfig();
  if (!fs.existsSync(cfg.keyFile)) return { ok: false, error: `key file not found: ${cfg.keyFile}`, added: [] };
  // Absorb anything a crashed earlier run left behind first.
  await absorbStaging(dataDir, new Map());
  const where = cfg.source === "folder" ? ["--folder", cfg.folder] : ["--at", cfg.dropUrl, ...routeArgs(cfg)];
  const after = cfg.afterRead === "keep" ? ["--no-ack"] : cfg.ackFailed && cfg.source === "drop" ? ["--ack-failed"] : [];
  const r = await runCli([
    "inbox",
    ...where,
    "--out-dir",
    dirs(dataDir).staging,
    "--key",
    cfg.keyFile,
    ...after,
    ...testArgs(cfg.dropUrl),
  ]);
  // Move whatever was written, even when the run ended with an error.
  const added = await absorbStaging(dataDir, parseManifests(r.stdout));
  return { ok: r.code === 0, error: r.error, added };
}

/** How many messages wait on the drop, without fetching any. */
async function listWaiting(dataDir) {
  const cfg = readConfig();
  if (cfg.source !== "drop") return { ok: false, error: "listing needs a drop address, not a folder" };
  if (!fs.existsSync(cfg.keyFile)) return { ok: false, error: `key file not found: ${cfg.keyFile}` };
  const r = await runCli(["inbox", "--at", cfg.dropUrl, ...routeArgs(cfg), "--key", cfg.keyFile, "--list", ...testArgs(cfg.dropUrl)]);
  if (r.code !== 0) return { ok: false, error: r.error };
  const ids = [...r.stdout.matchAll(/^([a-z2-7]{52})\b/gm)].map((m) => m[1]);
  const stored = new Set(fs.existsSync(dirs(dataDir).inbox) ? fs.readdirSync(dirs(dataDir).inbox) : []);
  return { ok: true, total: ids.length, unread: ids.filter((id) => !stored.has(id)).length };
}

async function sendReply(dataDir, id, text, files = []) {
  const m = loadMessage(dataDir, id);
  if (!m) return { ok: false, error: "message not found" };
  if (m.reply) return { ok: false, error: "this message was already answered" };
  if (!m.canReply) return { ok: false, error: "this message cannot be answered: the sender asked for no reply" };
  if (!readConfig().dropUrl) return { ok: false, error: "replies need a drop address in Settings" };
  for (const f of files) {
    if (!path.isAbsolute(f) || !fs.statSync(f, { throwIfNoEntry: false })?.isFile()) return { ok: false, error: `not a file: ${f}` };
  }
  const body = String(text || "");
  if (!body.trim()) return { ok: false, error: "the reply is empty" };
  ensureDirs(dataDir);
  const cfg = readConfig();
  const msgFile = path.join(dirs(dataDir).outgoing, `${id}.txt`);
  await fsp.writeFile(msgFile, body, { mode: 0o600 });
  try {
    const r = await runCli([
      "reply",
      "--at",
      cfg.dropUrl,
      "--to-message",
      path.join(dirs(dataDir).inbox, id),
      "--key",
      cfg.keyFile,
      "--message",
      msgFile,
      ...files.flatMap((f) => ["--file", f]),
      ...routeArgs(cfg),
      ...testArgs(cfg.dropUrl),
    ]);
    if (r.code !== 0) return { ok: false, error: r.error };
    const record = {
      sentAt: new Date().toISOString(),
      text: body,
      files: files.map((f) => path.basename(f)),
      envelopeId: r.stdout.trim().split("\n").pop() || null,
    };
    writeFileAtomic(path.join(dirs(dataDir).inbox, id, "reply.json"), JSON.stringify(record, null, 2));
    return { ok: true, reply: record };
  } finally {
    await fsp.rm(msgFile, { force: true });
  }
}

module.exports = {
  DEFAULT_CONFIG,
  configFile,
  readConfig,
  writeConfig,
  parseManifests,
  safeName,
  listMessages,
  loadMessage,
  attachmentPath,
  imageDataUrl,
  markRead,
  checkInbox,
  listWaiting,
  sendReply,
  routeArgs,
  cliPath,
  errorLine,
};
