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
//
// Other backends (encrypted, memory) come with specs 05 and 07 and keep this
// interface.

"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { writeFileAtomic } = require("./config");
const safety = require("./safety");

const MSG_RE = /^[a-z2-7]{52}$/;
const INBOX_RE = /^[a-z2-7]{6}$/;
const MAX_PREVIEW = 25 * 1024 * 1024;
const MAX_TEXT_PREVIEW = 512 * 1024;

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

function createDiskStore(dataDir) {
  const root = {
    inbox: path.join(dataDir, "inbox"),
    staging: path.join(dataDir, "staging"),
    outgoing: path.join(dataDir, "outgoing"),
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
    const partNumbers = files
      .map((f) => f.match(/^part-(\d+)$/))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
    const attachments = [];
    const used = new Set();
    const filesDir = path.join(dir, "files");
    for (const n of partNumbers) {
      if (n === 1) continue;
      const info = manifest ? manifest.parts.find((p) => p.index === n) : null;
      let name = safeName(info && info.name, `part-${n}`);
      const ext = path.extname(name);
      const base = name.slice(0, name.length - ext.length);
      let k = 2;
      while (used.has(name.toLowerCase())) name = `${base} (${k++})${ext}`;
      used.add(name.toLowerCase());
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

  return {
    kind: "disk",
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

module.exports = { createDiskStore, safeName, MSG_RE, INBOX_RE };
