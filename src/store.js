// Storage layer (docs/specs/00-foundations.md, F2), disk backend.
//
// Layout of the data directory:
//   inbox/<inboxId>/info.json        the inbox's name, kept so messages of a
//                                    removed inbox can still be shown by name
//   inbox/<inboxId>/<msgId>/         one message: the CLI's files (part-n,
//                                    reply-to), manifest.txt, meta.json, files/
//                                    (named copies of the attached files) and
//                                    reply.json once a reply was sent
//   staging/<inboxId>/               out-dir of 'nightside inbox' for that inbox;
//                                    complete messages are moved out after each
//                                    run and a 'stored' marker is left behind,
//                                    so the CLI does not fetch them again
//   outgoing/                        reply text handed to the CLI, removed after use
//   sent/<sentId>/                   one sent message (spec 16): record.json,
//                                    the kept copies of its files (file-n) and
//                                    the parts of the owner's reply (reply-part-n).
//                                    Receipt words are never here: only in the vault.
//   uploads/                         the command line's --state-dir for sends
//                                    that wait to be resumed (sealed bytes only)
//
// The encrypted (spec 05) and memory (spec 07) backends keep this interface:
// see createBlobStore below. Their plain scratch folder (staging, outgoing,
// open copies) is a RAM disk.

"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { writeFileAtomic } = require("./config");
const safety = require("./safety");

const MSG_RE = /^[a-z2-7]{52}$/;
const INBOX_RE = /^[a-z2-7]{6}$/;
const MAX_PREVIEW = 25 * 1024 * 1024;
const MAX_TEXT_PREVIEW = 512 * 1024;
// Files the inspector may read back (spec 14): public facts, never a part.
const RAW_FILES = ["manifest.txt", "reply-to"];
// Sent box (spec 16): an id per sent message, and the names of its files.
const SENT_RE = /^[a-z2-7]{16}$/;
const SENT_NAME_RE = /^(record\.json|file-\d{1,3}|reply-part-\d{1,3})$/;

function checkSent(id, name) {
  if (!SENT_RE.test(String(id))) throw new Error("bad sent id");
  if (name !== undefined && !SENT_NAME_RE.test(String(name))) throw new Error("bad sent file name");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** A file name safe to create: no path, no control characters, not hidden. */
function safeName(name, fallback) {
  let n = String(name || "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\\/:]/g, "_")
    .trim()
    .replace(/^\.+/, "");
  if (!n) n = fallback;
  return n.slice(0, 200);
}

/** The attached files of a message: [{ part, name, info }], names made safe and unique. */
function planAttachments(manifest, files) {
  const partNumbers = files
    .map((f) => f.match(/^part-(\d+)$/))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
  const out = [];
  const used = new Set();
  for (const n of partNumbers) {
    if (n === 1) continue;
    const info = manifest ? manifest.parts.find((p) => p.index === n) : null;
    let name = safeName(info && info.name, `part-${n}`);
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    let k = 2;
    while (used.has(name.toLowerCase())) name = `${base} (${k++})${ext}`;
    used.add(name.toLowerCase());
    out.push({ part: n, name, info });
  }
  return out;
}

function imageType(head) {
  if (head.length < 12) return null;
  if (head[0] === 0x89 && head.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function createDiskStore(dataDir) {
  const root = {
    inbox: path.join(dataDir, "inbox"),
    staging: path.join(dataDir, "staging"),
    outgoing: path.join(dataDir, "outgoing"),
    sent: path.join(dataDir, "sent"),
  };

  function ensure() {
    for (const d of Object.values(root)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  const inboxDir = (inboxId) => {
    if (!INBOX_RE.test(inboxId)) throw new Error("bad inbox id");
    return path.join(root.inbox, inboxId);
  };
  const messageDir = (inboxId, id) => {
    if (!MSG_RE.test(id)) throw new Error("bad message id");
    return path.join(inboxDir(inboxId), id);
  };

  function stagingDir(inboxId) {
    const d = path.join(root.staging, inboxId);
    if (!INBOX_RE.test(inboxId)) throw new Error("bad inbox id");
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  function outgoingDir() {
    ensure();
    return root.outgoing;
  }

  /** Records the inbox's name next to its messages. */
  function ensureInbox(inboxId, name) {
    ensure();
    const dir = inboxDir(inboxId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = readJson(path.join(dir, "info.json"));
    if (!info || info.name !== name) writeFileAtomic(path.join(dir, "info.json"), JSON.stringify({ name }, null, 2));
  }

  /**
   * Moves a version 1 store (messages straight under inbox/ and staging/) under
   * the given inbox. Safe to run again: it only moves what is still at the top.
   * Returns how many messages moved.
   */
  function migrateLegacy(inboxId, name) {
    ensure();
    let moved = 0;
    const top = fs.readdirSync(root.inbox).filter((n) => MSG_RE.test(n));
    const st = fs.readdirSync(root.staging).filter((n) => MSG_RE.test(n) || /^[a-z2-7]{52}\.partial$/.test(n));
    if (!top.length && !st.length) return 0;
    ensureInbox(inboxId, name);
    for (const n of top) {
      const dest = path.join(inboxDir(inboxId), n);
      if (fs.existsSync(dest)) continue;
      fs.renameSync(path.join(root.inbox, n), dest);
      moved++;
    }
    const sdir = stagingDir(inboxId);
    for (const n of st) {
      const dest = path.join(sdir, n);
      if (!fs.existsSync(dest)) fs.renameSync(path.join(root.staging, n), dest);
    }
    return moved;
  }

  /** Inboxes that have a folder on disk: [{ id, name }]. */
  function knownInboxes() {
    ensure();
    return fs
      .readdirSync(root.inbox)
      .filter((n) => INBOX_RE.test(n))
      .map((id) => ({ id, name: (readJson(path.join(root.inbox, id, "info.json")) || {}).name || "Removed inbox" }));
  }

  async function describeAttachment(dir, a) {
    const file = path.join(dir, "files", a.name);
    const info = safety.inspectFile(file, a.originalName || a.name);
    let sha256 = a.sha256 || null;
    if (!sha256) {
      try {
        sha256 = await safety.sha256File(file);
      } catch {
        sha256 = null;
      }
    }
    return { ...a, kind: info.kind, label: info.label, risky: info.risky, reason: info.reason, mismatch: info.mismatch, sha256 };
  }

  async function prepareMessage(dir, id, manifest, files) {
    if (manifest) await fsp.writeFile(path.join(dir, "manifest.txt"), manifest.text, { mode: 0o600 });
    const attachments = [];
    const filesDir = path.join(dir, "files");
    for (const { part: n, name, info } of planAttachments(manifest, files)) {
      await fsp.mkdir(filesDir, { recursive: true, mode: 0o700 });
      const dest = path.join(filesDir, name);
      await fsp.copyFile(path.join(dir, `part-${n}`), dest);
      await fsp.chmod(dest, 0o600);
      await safety.quarantine(dest);
      attachments.push(await describeAttachment(dir, { part: n, name, originalName: info && info.name ? info.name : null }));
    }
    const meta = {
      id,
      receivedAt: new Date().toISOString(),
      from: manifest ? manifest.from : null,
      attachments,
      canReply: files.includes("reply-to"),
      read: false,
      starred: false,
      done: false,
      archived: false,
    };
    writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  }

  /**
   * Moves every complete message out of the inbox's staging folder. A message
   * already stored is left alone. Returns the ids moved.
   */
  async function absorb(inboxId, manifests) {
    const staging = stagingDir(inboxId);
    fs.mkdirSync(inboxDir(inboxId), { recursive: true, mode: 0o700 });
    const moved = [];
    for (const e of await fsp.readdir(staging, { withFileTypes: true })) {
      if (!e.isDirectory() || !MSG_RE.test(e.name)) continue; // skips <id>.partial
      const src = path.join(staging, e.name);
      const files = await fsp.readdir(src);
      if (!files.includes("part-1")) continue;
      const dest = messageDir(inboxId, e.name);
      if (fs.existsSync(dest)) continue;
      await prepareMessage(src, e.name, manifests.get(e.name) || null, files);
      await fsp.rename(src, dest);
      await fsp.mkdir(src, { mode: 0o700 });
      await fsp.writeFile(path.join(src, "stored"), `${dest}\n`, { mode: 0o600 });
      moved.push(e.name);
    }
    return moved;
  }

  function readMeta(dir, id) {
    let meta = readJson(path.join(dir, "meta.json"));
    if (!meta) {
      const st = fs.statSync(dir);
      meta = { id, receivedAt: st.mtime.toISOString(), from: null, attachments: [], canReply: fs.existsSync(path.join(dir, "reply-to")) };
    }
    return meta;
  }

  function readBody(dir) {
    try {
      return fs.readFileSync(path.join(dir, "part-1"), "utf8");
    } catch {
      return "";
    }
  }

  /** One message with its body and attachment details, or null. */
  async function load(inboxId, id) {
    let dir;
    try {
      dir = messageDir(inboxId, id);
    } catch {
      return null;
    }
    if (!fs.existsSync(dir)) return null;
    const meta = readMeta(dir, id);
    let changed = false;
    const attachments = [];
    for (const a of meta.attachments || []) {
      // Messages stored before attachment safety get their details once.
      const d = a.kind && a.sha256 ? a : await describeAttachment(dir, a);
      if (d !== a) changed = true;
      const st = fs.statSync(path.join(dir, "files", d.name), { throwIfNoEntry: false });
      attachments.push({ ...d, size: st ? st.size : null, preview: Boolean(st && d.kind === "image" && st.size <= MAX_PREVIEW) });
    }
    if (changed) writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify({ ...meta, attachments: attachments.map(({ size, preview, ...a }) => a) }, null, 2));
    return {
      ...meta,
      inboxId,
      read: Boolean(meta.read),
      starred: Boolean(meta.starred),
      done: Boolean(meta.done),
      archived: Boolean(meta.archived),
      attachments,
      body: readBody(dir),
      reply: readJson(path.join(dir, "reply.json")),
    };
  }

  /** Summaries of every message in the given inboxes, newest first. */
  function list(inboxIds) {
    ensure();
    const out = [];
    for (const inboxId of inboxIds) {
      let dir;
      try {
        dir = inboxDir(inboxId);
      } catch {
        continue;
      }
      if (!fs.existsSync(dir)) continue;
      for (const id of fs.readdirSync(dir)) {
        if (!MSG_RE.test(id)) continue;
        const mdir = path.join(dir, id);
        const meta = readMeta(mdir, id);
        const body = readBody(mdir);
        const reply = readJson(path.join(mdir, "reply.json"));
        out.push({
          inboxId,
          id,
          receivedAt: meta.receivedAt,
          from: meta.from,
          preview: (body.split("\n").find((l) => l.trim()) || "").trim().slice(0, 160),
          attachmentCount: (meta.attachments || []).length,
          riskyCount: (meta.attachments || []).filter((a) => a.risky).length,
          replied: Boolean(reply),
          read: Boolean(meta.read),
          starred: Boolean(meta.starred),
          done: Boolean(meta.done),
          archived: Boolean(meta.archived),
          // For search: kept in the main process, not sent to the list.
          _text: [meta.from || "", body, ...(meta.attachments || []).map((a) => a.originalName || a.name), reply ? reply.text : ""].join("\n"),
        });
      }
    }
    out.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : a.receivedAt > b.receivedAt ? -1 : 0));
    return out;
  }

  /** Sets read, starred, done or archived. Archiving also marks read. */
  function setFlags(inboxId, id, flags) {
    const dir = messageDir(inboxId, id);
    const meta = readJson(path.join(dir, "meta.json"));
    if (!meta) return null;
    const next = { ...meta };
    for (const k of ["read", "starred", "done", "archived"]) if (typeof flags[k] === "boolean") next[k] = flags[k];
    if (flags.archived === true) next.read = true;
    writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify(next, null, 2));
    return { read: Boolean(next.read), starred: Boolean(next.starred), done: Boolean(next.done), archived: Boolean(next.archived) };
  }

  function attachmentPath(inboxId, id, part) {
    let dir;
    try {
      dir = messageDir(inboxId, id);
    } catch {
      return null;
    }
    const meta = readJson(path.join(dir, "meta.json"));
    const a = meta && (meta.attachments || []).find((x) => x.part === part);
    return a ? path.join(dir, "files", a.name) : null;
  }

  function attachmentInfo(inboxId, id, part) {
    let dir;
    try {
      dir = messageDir(inboxId, id);
    } catch {
      return null;
    }
    const meta = readJson(path.join(dir, "meta.json"));
    return (meta && (meta.attachments || []).find((x) => x.part === part)) || null;
  }

  function imageDataUrl(inboxId, id, part) {
    const p = attachmentPath(inboxId, id, part);
    if (!p) return null;
    const head = Buffer.alloc(12);
    try {
      const fd = fs.openSync(p, "r");
      fs.readSync(fd, head, 0, 12, 0);
      fs.closeSync(fd);
    } catch {
      return null;
    }
    let type = null;
    if (head[0] === 0x89 && head.toString("latin1", 1, 4) === "PNG") type = "image/png";
    else if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) type = "image/jpeg";
    else if (head.toString("latin1", 0, 4) === "GIF8") type = "image/gif";
    else if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") type = "image/webp";
    if (!type) return null;
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (!st || st.size > MAX_PREVIEW) return null;
    return `data:${type};base64,${fs.readFileSync(p).toString("base64")}`;
  }

  /** The start of a plain text attachment, for the in-app preview. */
  function textPreview(inboxId, id, part) {
    const info = attachmentInfo(inboxId, id, part);
    const p = attachmentPath(inboxId, id, part);
    if (!info || !p || info.kind !== "text") return null;
    const fd = fs.openSync(p, "r");
    try {
      const buf = Buffer.alloc(MAX_TEXT_PREVIEW);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const st = fs.fstatSync(fd);
      return { text: buf.subarray(0, n).toString("utf8"), truncated: st.size > n };
    } finally {
      fs.closeSync(fd);
    }
  }

  function writeReply(inboxId, id, record) {
    writeFileAtomic(path.join(messageDir(inboxId, id), "reply.json"), JSON.stringify(record, null, 2));
  }

  /** Deletes every stored message of an inbox, and its staging markers. */
  async function deleteInbox(inboxId) {
    await fsp.rm(inboxDir(inboxId), { recursive: true, force: true });
    await fsp.rm(path.join(root.staging, inboxId), { recursive: true, force: true });
  }

  function storedIds(inboxId) {
    try {
      return new Set(fs.readdirSync(inboxDir(inboxId)).filter((n) => MSG_RE.test(n)));
    } catch {
      return new Set();
    }
  }

  /**
   * Burns one message on this Mac (spec 08): its folder, named copies and
   * meta. The staging marker stays, so the command line does not fetch it again.
   */
  async function deleteMessage(inboxId, id) {
    const dir = messageDir(inboxId, id);
    if (!fs.existsSync(dir)) return false;
    const marker = path.join(stagingDir(inboxId), id);
    await fsp.mkdir(marker, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(path.join(marker, "stored"))) await fsp.writeFile(path.join(marker, "stored"), "burned\n", { mode: 0o600 });
    await fsp.rm(dir, { recursive: true, force: true });
    return true;
  }


  // ---------- sent box (spec 16) ----------

  const sentDir = (id) => {
    checkSent(id);
    return path.join(root.sent, id);
  };
  function sentIds() {
    ensure();
    return fs.readdirSync(root.sent).filter((n) => SENT_RE.test(n));
  }
  function sentGet(id, name) {
    checkSent(id, name);
    try {
      return fs.readFileSync(path.join(sentDir(id), name));
    } catch {
      return null;
    }
  }
  function sentPut(id, name, buf) {
    checkSent(id, name);
    writeFileAtomic(path.join(sentDir(id), name), buf);
  }
  async function sentDelete(id) {
    await fsp.rm(sentDir(id), { recursive: true, force: true });
  }
  /** A named copy of a kept file or reply part, for Finder or Preview. */
  async function sentExport(id, name, displayName) {
    const buf = sentGet(id, name);
    if (!buf) return null;
    const dir = path.join(sentDir(id), "open");
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, safeName(displayName, name));
    await fsp.writeFile(file, buf, { mode: 0o600 });
    await safety.quarantine(file);
    return file;
  }
  /** A fresh folder for the command line's output (reply parts), removed after use. */
  async function sentScratch() {
    ensure();
    const dir = path.join(root.outgoing, crypto.randomUUID());
    await fsp.mkdir(dir, { mode: 0o700 });
    return { dir, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
  }
  /** The command line's --state-dir for sends that wait to be resumed. */
  function uploadsDir() {
    const d = path.join(dataDir, "uploads");
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  const pendingFile = path.join(dataDir, "pending-acks.json");
  const pendingAcks = () => readJson(pendingFile) || [];
  function setPendingAcks(list) {
    if (list.length) writeFileAtomic(pendingFile, JSON.stringify(list));
    else fs.rmSync(pendingFile, { force: true });
  }

  /** The stored manifest or reply-to of a message, for the inspector (spec 14). */
  function rawFile(inboxId, id, name) {
    if (!RAW_FILES.includes(name)) return null;
    try {
      return fs.readFileSync(path.join(messageDir(inboxId, id), name));
    } catch {
      return null;
    }
  }

  return {
    kind: "disk",
    sentIds,
    sentGet,
    sentPut,
    sentDelete,
    sentExport,
    sentScratch,
    uploadsDir,
    rawFile,
    scratch: () => dataDir,
    replyDir: async (inboxId, id) => ({ dir: messageDir(inboxId, id), cleanup: async () => {} }),
    exportCopy: async (inboxId, id, part) => attachmentPath(inboxId, id, part),
    clearExports: () => {},
    deleteMessage,
    pendingAcks,
    setPendingAcks,
    root,
    ensure,
    ensureInbox,
    migrateLegacy,
    knownInboxes,
    stagingDir,
    outgoingDir,
    messageDir,
    absorb,
    load,
    list,
    setFlags,
    attachmentPath,
    attachmentInfo,
    imageDataUrl,
    textPreview,
    writeReply,
    deleteInbox,
    storedIds,
  };
}

// ---------- encrypted and memory backends ----------

const noScratch = () => {
  const e = new Error("The private scratch space for plain files could not be made.");
  e.code = "NO_RAMDISK";
  return e;
};

/**
 * The store on top of blobs (sealed.js): the encrypted store (spec 05) or the
 * memory store (spec 07). Same interface as the disk store. Plain files exist
 * only in scratchRoot, a RAM disk: the command line's staging folders, reply
 * folders and the copies opened in Preview. With no RAM disk (scratchRoot
 * null) checking, replying and opening refuse rather than touch the SSD.
 */
function createBlobStore({ kind, blobs, scratchRoot, dataDir }) {
  const getJson = (rel) => {
    const b = blobs.get(rel);
    if (!b) return null;
    try {
      return JSON.parse(b.toString("utf8"));
    } catch {
      return null;
    }
  };
  const putJson = (rel, v) => blobs.put(rel, Buffer.from(JSON.stringify(v)));
  const checkIds = (inboxId, id) => {
    if (!INBOX_RE.test(inboxId)) throw new Error("bad inbox id");
    if (id !== undefined && !MSG_RE.test(id)) throw new Error("bad message id");
  };
  const base = (inboxId, id) => `${inboxId}/${id}`;
  const needScratch = () => {
    if (!scratchRoot) throw noScratch();
    return scratchRoot;
  };

  function messagesOf(inboxId) {
    const out = new Set();
    for (const k of blobs.keys()) {
      const m = k.match(/^([a-z2-7]{6})\/([a-z2-7]{52})\//);
      if (m && m[1] === inboxId) out.add(m[2]);
    }
    return out;
  }

  const burned = () => getJson("_burned") || {};

  function ensureInbox(inboxId, name) {
    checkIds(inboxId);
    const info = getJson(`${inboxId}/info.json`);
    if (!info || info.name !== name) putJson(`${inboxId}/info.json`, { name });
  }

  function knownInboxes() {
    const out = [];
    for (const k of blobs.keys()) {
      const m = k.match(/^([a-z2-7]{6})\/info\.json$/);
      if (m) out.push({ id: m[1], name: (getJson(k) || {}).name || "Removed inbox" });
    }
    return out;
  }

  /**
   * The command line's out-dir for an inbox, on the RAM disk. A new one gets a
   * 'stored' marker for every message already kept or burned, so the command
   * line does not fetch them again.
   */
  function stagingDir(inboxId) {
    checkIds(inboxId);
    const d = path.join(needScratch(), "staging", inboxId);
    if (!fs.existsSync(d)) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      for (const id of [...messagesOf(inboxId), ...(burned()[inboxId] || [])]) {
        fs.mkdirSync(path.join(d, id), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(d, id, "stored"), "stored\n", { mode: 0o600 });
      }
    }
    return d;
  }

  function outgoingDir() {
    const d = path.join(needScratch(), "outgoing");
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  async function absorb(inboxId, manifests) {
    if (!scratchRoot) return [];
    const staging = stagingDir(inboxId);
    const gone = new Set(burned()[inboxId] || []);
    const moved = [];
    for (const e of await fsp.readdir(staging, { withFileTypes: true })) {
      if (!e.isDirectory() || !MSG_RE.test(e.name)) continue;
      const src = path.join(staging, e.name);
      const files = await fsp.readdir(src);
      if (!files.includes("part-1")) continue;
      const b = base(inboxId, e.name);
      if (!blobs.has(`${b}/meta.json`) && !gone.has(e.name)) {
        const manifest = manifests.get(e.name) || null;
        const attachments = [];
        for (const { part, name, info } of planAttachments(manifest, files)) {
          const p = path.join(src, `part-${part}`);
          const originalName = info && info.name ? info.name : null;
          const d = safety.inspectFile(p, originalName || name);
          let sha256 = null;
          try {
            sha256 = await safety.sha256File(p);
          } catch {
            sha256 = null;
          }
          attachments.push({ part, name, originalName, kind: d.kind, label: d.label, risky: d.risky, reason: d.reason, mismatch: d.mismatch, sha256 });
        }
        const meta = {
          id: e.name,
          receivedAt: new Date().toISOString(),
          from: manifest ? manifest.from : null,
          attachments,
          canReply: files.includes("reply-to"),
          read: false,
          starred: false,
          done: false,
          archived: false,
        };
        const entries = [];
        for (const f of files) {
          if (f !== "reply-to" && !/^part-\d+$/.test(f)) continue;
          entries.push([`${b}/${f}`, await fsp.readFile(path.join(src, f))]);
        }
        if (manifest) entries.push([`${b}/manifest.txt`, Buffer.from(manifest.text)]);
        entries.push([`${b}/meta.json`, Buffer.from(JSON.stringify(meta))]);
        blobs.putMany(entries);
        for (const [, buf] of entries) buf.fill(0);
        moved.push(e.name);
      }
      await fsp.rm(src, { recursive: true, force: true });
      await fsp.mkdir(src, { mode: 0o700 });
      await fsp.writeFile(path.join(src, "stored"), "stored\n", { mode: 0o600 });
    }
    return moved;
  }

  function readMeta(inboxId, id) {
    const b = base(inboxId, id);
    return getJson(`${b}/meta.json`) || { id, receivedAt: new Date(0).toISOString(), from: null, attachments: [], canReply: blobs.has(`${b}/reply-to`) };
  }

  const readBody = (inboxId, id) => {
    const buf = blobs.get(`${base(inboxId, id)}/part-1`);
    return buf ? buf.toString("utf8") : "";
  };

  async function load(inboxId, id) {
    try {
      checkIds(inboxId, id);
    } catch {
      return null;
    }
    const b = base(inboxId, id);
    if (!blobs.has(`${b}/meta.json`) && !blobs.has(`${b}/part-1`)) return null;
    const meta = readMeta(inboxId, id);
    const attachments = (meta.attachments || []).map((a) => {
      const size = blobs.size(`${b}/part-${a.part}`);
      return { ...a, size, preview: Boolean(size !== null && a.kind === "image" && size <= MAX_PREVIEW) };
    });
    return {
      ...meta,
      inboxId,
      read: Boolean(meta.read),
      starred: Boolean(meta.starred),
      done: Boolean(meta.done),
      archived: Boolean(meta.archived),
      attachments,
      body: readBody(inboxId, id),
      reply: getJson(`${b}/reply.json`),
    };
  }

  function list(inboxIds) {
    const out = [];
    for (const inboxId of inboxIds) {
      if (!INBOX_RE.test(inboxId)) continue;
      for (const id of messagesOf(inboxId)) {
        const meta = readMeta(inboxId, id);
        const body = readBody(inboxId, id);
        const reply = getJson(`${base(inboxId, id)}/reply.json`);
        out.push({
          inboxId,
          id,
          receivedAt: meta.receivedAt,
          from: meta.from,
          preview: (body.split("\n").find((l) => l.trim()) || "").trim().slice(0, 160),
          attachmentCount: (meta.attachments || []).length,
          riskyCount: (meta.attachments || []).filter((a) => a.risky).length,
          replied: Boolean(reply),
          read: Boolean(meta.read),
          starred: Boolean(meta.starred),
          done: Boolean(meta.done),
          archived: Boolean(meta.archived),
          _text: [meta.from || "", body, ...(meta.attachments || []).map((a) => a.originalName || a.name), reply ? reply.text : ""].join("\n"),
        });
      }
    }
    out.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : a.receivedAt > b.receivedAt ? -1 : 0));
    return out;
  }

  function setFlags(inboxId, id, flags) {
    checkIds(inboxId, id);
    const meta = getJson(`${base(inboxId, id)}/meta.json`);
    if (!meta) return null;
    const next = { ...meta };
    for (const k of ["read", "starred", "done", "archived"]) if (typeof flags[k] === "boolean") next[k] = flags[k];
    if (flags.archived === true) next.read = true;
    putJson(`${base(inboxId, id)}/meta.json`, next);
    return { read: Boolean(next.read), starred: Boolean(next.starred), done: Boolean(next.done), archived: Boolean(next.archived) };
  }

  function attachmentInfo(inboxId, id, part) {
    try {
      checkIds(inboxId, id);
    } catch {
      return null;
    }
    const meta = getJson(`${base(inboxId, id)}/meta.json`);
    return (meta && (meta.attachments || []).find((x) => x.part === part)) || null;
  }

  function partBytes(inboxId, id, part) {
    const info = attachmentInfo(inboxId, id, part);
    return info ? blobs.get(`${base(inboxId, id)}/part-${part}`) : null;
  }

  function imageDataUrl(inboxId, id, part) {
    const buf = partBytes(inboxId, id, part);
    if (!buf || buf.length > MAX_PREVIEW) return null;
    const type = imageType(buf.subarray(0, 12));
    return type ? `data:${type};base64,${buf.toString("base64")}` : null;
  }

  function textPreview(inboxId, id, part) {
    const info = attachmentInfo(inboxId, id, part);
    if (!info || info.kind !== "text") return null;
    const buf = partBytes(inboxId, id, part);
    if (!buf) return null;
    return { text: buf.subarray(0, MAX_TEXT_PREVIEW).toString("utf8"), truncated: buf.length > MAX_TEXT_PREVIEW };
  }

  /** A plain copy on the RAM disk, for Preview or Finder. Removed on lock. */
  async function exportCopy(inboxId, id, part) {
    const info = attachmentInfo(inboxId, id, part);
    const buf = partBytes(inboxId, id, part);
    if (!info || !buf) return null;
    const dir = path.join(needScratch(), "open", crypto.randomUUID());
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, safeName(info.name, `part-${part}`));
    await fsp.writeFile(file, buf, { mode: 0o600 });
    buf.fill(0);
    await safety.quarantine(file);
    return file;
  }

  function clearExports() {
    if (scratchRoot) fs.rmSync(path.join(scratchRoot, "open"), { recursive: true, force: true });
  }

  /** The reply-to file in a folder of its own on the RAM disk, for 'nightside reply'. */
  async function replyDir(inboxId, id) {
    checkIds(inboxId, id);
    const buf = blobs.get(`${base(inboxId, id)}/reply-to`);
    if (!buf) throw new Error("this message cannot be answered");
    const dir = path.join(outgoingDir(), crypto.randomUUID());
    await fsp.mkdir(dir, { mode: 0o700 });
    await fsp.writeFile(path.join(dir, "reply-to"), buf, { mode: 0o600 });
    return { dir, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
  }

  function writeReply(inboxId, id, record) {
    checkIds(inboxId, id);
    putJson(`${base(inboxId, id)}/reply.json`, record);
  }

  async function deleteInbox(inboxId) {
    checkIds(inboxId);
    blobs.delMany(blobs.keys().filter((k) => k.startsWith(`${inboxId}/`)));
    const b = burned();
    if (b[inboxId]) {
      delete b[inboxId];
      putJson("_burned", b);
    }
    if (scratchRoot) await fsp.rm(path.join(scratchRoot, "staging", inboxId), { recursive: true, force: true });
  }

  /** Burns one message (spec 08). Its id is kept, so it is not fetched again. */
  async function deleteMessage(inboxId, id) {
    checkIds(inboxId, id);
    const rels = blobs.keys().filter((k) => k.startsWith(`${base(inboxId, id)}/`));
    if (!rels.length) return false;
    const b = burned();
    b[inboxId] = [...new Set([...(b[inboxId] || []), id])];
    putJson("_burned", b);
    blobs.delMany(rels);
    if (scratchRoot) {
      const marker = path.join(scratchRoot, "staging", inboxId, id);
      if (fs.existsSync(path.dirname(marker))) {
        await fsp.mkdir(marker, { recursive: true, mode: 0o700 });
        await fsp.writeFile(path.join(marker, "stored"), "burned\n", { mode: 0o600 });
      }
    }
    return true;
  }


  // ---------- sent box (spec 16) ----------

  const sentRel = (id, name) => {
    checkSent(id, name);
    return `_sent/${id}/${name}`;
  };
  function sentIds() {
    const out = new Set();
    for (const k of blobs.keys()) {
      const m = k.match(/^_sent\/([a-z2-7]{16})\//);
      if (m) out.add(m[1]);
    }
    return [...out];
  }
  async function sentExport(id, name, displayName) {
    const buf = blobs.get(sentRel(id, name));
    if (!buf) return null;
    const dir = path.join(needScratch(), "open", crypto.randomUUID());
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, safeName(displayName, name));
    await fsp.writeFile(file, buf, { mode: 0o600 });
    buf.fill(0);
    await safety.quarantine(file);
    return file;
  }
  async function sentScratch() {
    const dir = path.join(outgoingDir(), crypto.randomUUID());
    await fsp.mkdir(dir, { mode: 0o700 });
    return { dir, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
  }
  // On the RAM disk: a send waiting to be resumed lasts until the app locks or quits.
  function uploadsDir() {
    const d = path.join(needScratch(), "uploads");
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  return {
    kind,
    sentIds,
    sentGet: (id, name) => blobs.get(sentRel(id, name)),
    sentPut: (id, name, buf) => blobs.put(sentRel(id, name), Buffer.from(buf)),
    sentDelete: async (id) => {
      checkSent(id);
      blobs.delMany(blobs.keys().filter((k) => k.startsWith(`_sent/${id}/`)));
    },
    sentExport,
    sentScratch,
    uploadsDir,
    rawFile: (inboxId, id, name) => {
      if (!RAW_FILES.includes(name)) return null;
      try {
        checkIds(inboxId, id);
      } catch {
        return null;
      }
      return blobs.get(`${base(inboxId, id)}/${name}`);
    },
    root: { inbox: dataDir ? path.join(dataDir, "inbox") : "" },
    scratch: () => scratchRoot,
    ensure: () => {},
    ensureInbox,
    migrateLegacy: () => 0,
    knownInboxes,
    stagingDir,
    outgoingDir,
    messageDir: () => {
      throw new Error("no plain message folder in this store");
    },
    absorb,
    load,
    list,
    setFlags,
    attachmentPath: () => null,
    attachmentInfo,
    imageDataUrl,
    textPreview,
    exportCopy,
    clearExports,
    replyDir,
    writeReply,
    deleteInbox,
    deleteMessage,
    storedIds: (inboxId) => messagesOf(inboxId),
    pendingAcks: () => getJson("_pending") || [],
    setPendingAcks: (list) => (list.length ? putJson("_pending", list) : blobs.delMany(["_pending"])),
    close: () => blobs.close(),
  };
}

// ---------- conversion between the disk and encrypted stores (spec 05) ----------

function plainMessages(dataDir) {
  const root = path.join(dataDir, "inbox");
  const out = [];
  for (const ib of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    if (!INBOX_RE.test(ib)) continue;
    for (const e of fs.readdirSync(path.join(root, ib), { withFileTypes: true })) {
      if (e.isDirectory() && MSG_RE.test(e.name)) out.push([ib, e.name]);
    }
  }
  return out;
}

/** The sent messages kept as plain folders: [id]. */
function plainSent(dataDir) {
  const root = path.join(dataDir, "sent");
  return fs.existsSync(root) ? fs.readdirSync(root).filter((n) => SENT_RE.test(n)) : [];
}

/** True when plain message folders remain (a conversion that did not finish). */
function hasPlain(dataDir) {
  return plainMessages(dataDir).length > 0 || plainSent(dataDir).length > 0;
}

/**
 * Seals every plain message into the blobs. Each message is sealed, the index
 * saved, and only then the plain folder removed, so a crash at any point
 * leaves every message readable in one form or the other, and running it
 * again finishes the job. onProgress(done, total).
 */
async function encryptStore(dataDir, blobs, onProgress = () => {}) {
  const disk = createDiskStore(dataDir);
  disk.ensure();
  const root = disk.root;
  // Messages a crashed check left in staging are stored first.
  for (const ib of fs.readdirSync(root.staging).filter((n) => INBOX_RE.test(n))) {
    fs.mkdirSync(path.join(root.inbox, ib), { recursive: true, mode: 0o700 });
    await disk.absorb(ib, new Map());
  }
  const work = plainMessages(dataDir);
  onProgress(0, work.length);
  let done = 0;
  for (const [ib, id] of work) {
    const dir = path.join(root.inbox, ib, id);
    const names = fs.readdirSync(dir);
    const entries = [];
    for (const f of names) {
      const st = fs.statSync(path.join(dir, f));
      if (st.isFile()) entries.push([`${ib}/${id}/${f}`, fs.readFileSync(path.join(dir, f))]);
    }
    // Named copies are not kept: the part files hold the same bytes.
    const meta = readJson(path.join(dir, "meta.json"));
    for (const a of (meta && meta.attachments) || []) {
      const named = path.join(dir, "files", String(a.name));
      if (!names.includes(`part-${a.part}`) && fs.existsSync(named)) entries.push([`${ib}/${id}/part-${a.part}`, fs.readFileSync(named)]);
    }
    blobs.putMany(entries);
    for (const [, buf] of entries) buf.fill(0);
    await fsp.rm(dir, { recursive: true, force: true });
    onProgress(++done, work.length);
  }
  for (const ib of fs.readdirSync(root.inbox).filter((n) => INBOX_RE.test(n))) {
    const info = readJson(path.join(root.inbox, ib, "info.json"));
    if (info) blobs.put(`${ib}/info.json`, Buffer.from(JSON.stringify({ name: info.name })));
    await fsp.rm(path.join(root.inbox, ib), { recursive: true, force: true });
  }
  // Staging markers without a stored message are burned messages: keep their ids.
  const burnedNow = (() => {
    const b = blobs.get("_burned");
    try {
      return b ? JSON.parse(b.toString("utf8")) : {};
    } catch {
      return {};
    }
  })();
  for (const ib of fs.readdirSync(root.staging).filter((n) => INBOX_RE.test(n))) {
    for (const id of fs.readdirSync(path.join(root.staging, ib)).filter((n) => MSG_RE.test(n))) {
      if (!blobs.has(`${ib}/${id}/meta.json`) && !blobs.has(`${ib}/${id}/part-1`)) burnedNow[ib] = [...new Set([...(burnedNow[ib] || []), id])];
    }
  }
  if (Object.keys(burnedNow).length) blobs.put("_burned", Buffer.from(JSON.stringify(burnedNow)));
  // The sent box (spec 16): each sent message sealed, then its plain folder removed.
  for (const id of plainSent(dataDir)) {
    const dir = path.join(dataDir, "sent", id);
    const entries = [];
    for (const f of fs.readdirSync(dir)) {
      if (SENT_NAME_RE.test(f) && fs.statSync(path.join(dir, f)).isFile()) entries.push([`_sent/${id}/${f}`, fs.readFileSync(path.join(dir, f))]);
    }
    blobs.putMany(entries);
    for (const [, buf] of entries) buf.fill(0);
    await fsp.rm(dir, { recursive: true, force: true });
  }
  const pending = readJson(path.join(dataDir, "pending-acks.json"));
  if (Array.isArray(pending) && pending.length) blobs.put("_pending", Buffer.from(JSON.stringify(pending)));
  fs.rmSync(path.join(dataDir, "pending-acks.json"), { force: true });
  await fsp.rm(root.staging, { recursive: true, force: true });
  await fsp.rm(root.outgoing, { recursive: true, force: true });
}

/**
 * Writes every sealed message back as plain files, then removes the sealed
 * copy. A message is written to a hidden folder and renamed into place, so a
 * crash leaves either the sealed or the plain form whole. onProgress(done, total).
 */
async function decryptStore(dataDir, blobs, onProgress = () => {}) {
  const disk = createDiskStore(dataDir);
  disk.ensure();
  const root = disk.root;
  const groups = new Map();
  for (const k of blobs.keys()) {
    const m = k.match(/^([a-z2-7]{6})\/([a-z2-7]{52})\/(.+)$/);
    if (!m) continue;
    const key = `${m[1]}/${m[2]}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(k);
  }
  const marker = async (ib, id, text) => {
    const d = path.join(root.staging, ib, id);
    await fsp.mkdir(d, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(path.join(d, "stored"))) await fsp.writeFile(path.join(d, "stored"), text, { mode: 0o600 });
  };
  onProgress(0, groups.size);
  let done = 0;
  for (const [key, rels] of groups) {
    const [ib, id] = key.split("/");
    const final = path.join(root.inbox, ib, id);
    if (!fs.existsSync(final)) {
      const tmp = path.join(root.inbox, ib, `.${id}.plain`);
      await fsp.rm(tmp, { recursive: true, force: true });
      await fsp.mkdir(tmp, { recursive: true, mode: 0o700 });
      for (const rel of rels) {
        const buf = blobs.get(rel);
        if (buf) await fsp.writeFile(path.join(tmp, rel.slice(key.length + 1)), buf, { mode: 0o600 });
      }
      const meta = readJson(path.join(tmp, "meta.json"));
      for (const a of (meta && meta.attachments) || []) {
        const src = path.join(tmp, `part-${a.part}`);
        if (!fs.existsSync(src)) continue;
        await fsp.mkdir(path.join(tmp, "files"), { recursive: true, mode: 0o700 });
        const dest = path.join(tmp, "files", safeName(a.name, `part-${a.part}`));
        await fsp.copyFile(src, dest);
        await fsp.chmod(dest, 0o600);
        await safety.quarantine(dest);
      }
      await fsp.rename(tmp, final);
    }
    await marker(ib, id, `${final}\n`);
    blobs.delMany(rels);
    onProgress(++done, groups.size);
  }
  for (const k of blobs.keys()) {
    const m = k.match(/^([a-z2-7]{6})\/info\.json$/);
    if (!m) continue;
    const buf = blobs.get(k);
    if (buf) {
      fs.mkdirSync(path.join(root.inbox, m[1]), { recursive: true, mode: 0o700 });
      writeFileAtomic(path.join(root.inbox, m[1], "info.json"), buf.toString("utf8"));
    }
    blobs.delMany([k]);
  }
  const read = (rel) => {
    const b = blobs.get(rel);
    try {
      return b ? JSON.parse(b.toString("utf8")) : null;
    } catch {
      return null;
    }
  };
  // The sent box (spec 16): each sent message written to a hidden folder, then renamed into place.
  const sentGroups = new Map();
  for (const k of blobs.keys()) {
    const m = k.match(/^_sent\/([a-z2-7]{16})\/(.+)$/);
    if (!m || !SENT_NAME_RE.test(m[2])) continue;
    if (!sentGroups.has(m[1])) sentGroups.set(m[1], []);
    sentGroups.get(m[1]).push([k, m[2]]);
  }
  for (const [id, rels] of sentGroups) {
    const final = path.join(dataDir, "sent", id);
    if (!fs.existsSync(final)) {
      const tmp = path.join(dataDir, "sent", `.${id}.plain`);
      await fsp.rm(tmp, { recursive: true, force: true });
      await fsp.mkdir(tmp, { recursive: true, mode: 0o700 });
      for (const [rel, name] of rels) {
        const buf = blobs.get(rel);
        if (buf) await fsp.writeFile(path.join(tmp, name), buf, { mode: 0o600 });
      }
      await fsp.rename(tmp, final);
    }
    blobs.delMany(rels.map(([rel]) => rel));
  }
  for (const [ib, ids] of Object.entries(read("_burned") || {})) {
    if (!INBOX_RE.test(ib)) continue;
    for (const id of ids) if (MSG_RE.test(id)) await marker(ib, id, "burned\n");
  }
  blobs.delMany(["_burned"]);
  const pending = read("_pending");
  if (Array.isArray(pending) && pending.length) writeFileAtomic(path.join(dataDir, "pending-acks.json"), JSON.stringify(pending));
  blobs.delMany(["_pending"]);
  blobs.dropIfEmpty();
}

/** Deletes every stored message, plain or sealed (spec 07, switching to no trace). */
async function wipeStore(dataDir) {
  for (const d of ["inbox", "staging", "outgoing", "sent", "uploads"]) await fsp.rm(path.join(dataDir, d), { recursive: true, force: true });
  await fsp.rm(path.join(dataDir, "pending-acks.json"), { force: true });
}

module.exports = {
  createDiskStore,
  createBlobStore,
  encryptStore,
  decryptStore,
  wipeStore,
  hasPlain,
  planAttachments,
  safeName,
  MSG_RE,
  INBOX_RE,
  SENT_RE,
};
