// Inbox actions in plain Node (no Electron), so they can be tested on their own.
// The key file is never read here: only its path is passed to the CLI.

"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const cli = require("./cli");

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

function where(app, inbox) {
  return inbox.source === "folder"
    ? ["--folder", inbox.folder]
    : ["--at", inbox.dropUrl, ...cli.routeArgs(app, inbox), ...cli.testArgs(inbox.dropUrl, app)];
}

function fail(raw) {
  return { ok: false, error: cli.friendly(raw) };
}

// ---------- actions ----------

/** Fetch every message of one inbox into its staging folder, then store them. */
async function checkInbox(store, app, inbox) {
  if (!fs.existsSync(inbox.keyFile)) return { ...fail(`key file not found: ${inbox.keyFile}`), added: [] };
  store.ensureInbox(inbox.id, inbox.name);
  // Store anything a crashed earlier run left behind first.
  await store.absorb(inbox.id, new Map());
  const after = inbox.afterRead === "keep" ? ["--no-ack"] : inbox.ackFailed && inbox.source === "drop" ? ["--ack-failed"] : [];
  // Through Tor a stuck connection gives up after 5 minutes instead of 10;
  // a working check that downloads large files can still take that long.
  const viaTor = Boolean(app && app.tor && (app.tor.always || app.tor.proxy));
  const r = await cli.run(["inbox", ...where(app, inbox), "--out-dir", store.stagingDir(inbox.id), "--key", inbox.keyFile, ...after], { timeoutMs: viaTor ? 300000 : 600000 });
  // Store whatever was written, even when the run ended with an error.
  const added = await store.absorb(inbox.id, parseManifests(r.stdout));
  if (r.code === 0) await flushPendingAcks(store, app, inbox);
  return r.code === 0 ? { ok: true, added } : { ...fail(r.error), added };
}

// ---------- burn after reading (docs/specs/08-burn-after-reading.md) ----------

/** Asks the drop to delete one message. Only with a command line that can. */
async function ackOne(app, inbox, id) {
  try {
    const r = await cli.run(["inbox", ...where(app, inbox), "--key", inbox.keyFile, "--ack", id], { timeoutMs: 120000 });
    return r.code === 0;
  } catch {
    // No route (Tor is on and not running): kept as a pending acknowledgement.
    return false;
  }
}

/** Acknowledges the burns that could not reach the drop before. */
async function flushPendingAcks(store, app, inbox) {
  if (inbox.source !== "drop" || !(await cli.supportsAck())) return;
  const list = store.pendingAcks();
  const mine = list.filter((p) => p.inboxId === inbox.id);
  if (!mine.length) return;
  const left = list.filter((p) => p.inboxId !== inbox.id);
  for (const p of mine) if (!(await ackOne(app, inbox, p.id))) left.push(p);
  store.setPendingAcks(left);
}

/**
 * Burns one message: deleted on this Mac (or from this session), and from
 * where it came when that can be done. Returns { ok, drop } where drop says
 * what happened to the copy at the source:
 *   deleted   the drop (or shared folder) deleted it
 *   pending   the drop could not be reached; it is asked again after the next check
 *   gone      the drop already deleted it when it was read
 *   expires   this command line cannot delete one message; it expires on its own
 */
async function burnMessage(store, app, inbox, id) {
  if (!(await store.deleteMessage(inbox.id, id))) return fail("message not found");
  if (inbox.source === "folder") {
    // A shared folder is its own drop: its copy is a file the app may remove.
    if (path.isAbsolute(inbox.folder)) await fsp.rm(path.join(inbox.folder, `${id}.nightside`), { force: true });
    return { ok: true, drop: "deleted" };
  }
  if (inbox.afterRead === "delete") return { ok: true, drop: "gone" };
  if (!(await cli.supportsAck())) return { ok: true, drop: "expires" };
  if (await ackOne(app, inbox, id)) return { ok: true, drop: "deleted" };
  store.setPendingAcks([...store.pendingAcks(), { inboxId: inbox.id, id }]);
  return { ok: true, drop: "pending" };
}

/** How many messages wait on the drop, without fetching any. */
async function listWaiting(store, app, inbox) {
  if (inbox.source !== "drop") return fail("listing needs a drop address, not a folder");
  if (!fs.existsSync(inbox.keyFile)) return fail(`key file not found: ${inbox.keyFile}`);
  const r = await cli.run(["inbox", ...where(app, inbox), "--key", inbox.keyFile, "--list"], { timeoutMs: 90000 });
  if (r.code !== 0) return fail(r.error);
  const ids = [...r.stdout.matchAll(/^([a-z2-7]{52})\b/gm)].map((m) => m[1]);
  const stored = store.storedIds(inbox.id);
  return { ok: true, total: ids.length, unread: ids.filter((id) => !stored.has(id)).length };
}

/** The owner fingerprint of a key file, without reading it here. */
async function keyFingerprint(keyFile) {
  if (!path.isAbsolute(String(keyFile)) || !fs.existsSync(keyFile)) return fail(`key file not found: ${keyFile}`);
  const r = await cli.run(["fingerprint", keyFile], { timeoutMs: 20000 });
  const fp = r.stdout.trim();
  if (r.code !== 0 || !/^[a-z2-7]{52}$/.test(fp)) return fail(r.error || "not a key file");
  return { ok: true, fingerprint: fp };
}

/**
 * The wizard's check: the key file is a key, the drop answers, and the key
 * owns the drop (the CLI refuses to list a drop with someone else's key).
 */
async function verifyInbox(app, inbox) {
  const key = await keyFingerprint(inbox.keyFile);
  if (!key.ok) return { ...key, step: "key" };
  if (inbox.source === "folder") {
    if (!fs.existsSync(inbox.folder) || !fs.statSync(inbox.folder).isDirectory()) return { ...fail("folder not found"), step: "source" };
    return { ok: true, fingerprint: key.fingerprint, waiting: null };
  }
  const r = await cli.run(["inbox", ...where(app, inbox), "--key", inbox.keyFile, "--list"], { timeoutMs: 90000 });
  if (r.code !== 0) {
    const f = cli.friendly(r.error);
    const step = /does not belong/.test(f.title) ? "key" : "source";
    return { ok: false, error: f, step };
  }
  const waiting = [...r.stdout.matchAll(/^([a-z2-7]{52})\b/gm)].length;
  return { ok: true, fingerprint: key.fingerprint, waiting };
}

async function sendReply(store, app, inbox, id, text, files = []) {
  const m = await store.load(inbox.id, id);
  if (!m) return fail("message not found");
  if (m.reply) return { ok: false, error: { title: "This message was already answered.", detail: "A message takes one reply only.", raw: "" } };
  if (!m.canReply) return { ok: false, error: { title: "This message cannot be answered.", detail: "The sender asked for no reply.", raw: "" } };
  if (inbox.source !== "drop" || !inbox.dropUrl) return { ok: false, error: { title: "Replies need a drop address.", detail: "This inbox reads a folder.", raw: "" } };
  for (const f of files) {
    if (!path.isAbsolute(f) || !fs.statSync(f, { throwIfNoEntry: false })?.isFile()) return fail(`not a file: ${f}`);
  }
  const body = String(text || "");
  if (!body.trim()) return { ok: false, error: { title: "The reply is empty.", detail: "", raw: "" } };
  // The reply text goes on standard input, so it is never written to a file.
  const target = await store.replyDir(inbox.id, id);
  try {
    const r = await cli.run(
      ["reply", ...where(app, inbox), "--to-message", target.dir, "--key", inbox.keyFile, "--message", "-", ...files.flatMap((f) => ["--file", f])],
      { stdin: body },
    );
    if (r.code !== 0) return fail(r.error);
    const record = {
      sentAt: new Date().toISOString(),
      text: body,
      files: files.map((f) => path.basename(f)),
      envelopeId: r.stdout.trim().split("\n").pop() || null,
    };
    store.writeReply(inbox.id, id, record);
    return { ok: true, reply: record };
  } finally {
    await target.cleanup();
  }
}

module.exports = { parseManifests, checkInbox, listWaiting, keyFingerprint, verifyInbox, sendReply, burnMessage };
