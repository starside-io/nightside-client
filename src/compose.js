// Sending (docs/specs/15-compose.md, 16-sent-box.md, 17-reply-threads.md):
// the arguments the command line gets and what its output means. Plain Node,
// no Electron, so it can be tested on its own.
//
// Receipt words never go into an argument list: arguments show in the process
// list. 'send' and 'seal' print them on standard error, once; they are taken
// out of that text here, before anything else reads it, so no error message,
// log or detail shown to the person can carry them. 'receipt' gets them on
// standard input.

"use strict";

// The EFF large wordlist has a few words with a hyphen (such as t-shirt).
const WORD = /^[a-z]+(?:-[a-z]+)*$/;
const FP = /^[a-z2-7]{52}$/;
// Checking for replies (spec 17): automatic checks at least 15 minutes apart.
const AUTO_GAP_MS = 15 * 60 * 1000;

/** Ten words, lower case, single spaces; or null when it is not ten plain words. */
function normalizeWords(text) {
  const words = String(text || "")
    .toLowerCase()
    .replace(/[^a-z\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length !== 10 || !words.every((w) => WORD.test(w) && w.length <= 20)) return null;
  return words.join(" ");
}

/**
 * Splits the standard error of 'send' or 'seal' into the receipt words and
 * the rest. The words come in a block:
 *
 *   nightside: receipt phrase, shown only this once and stored nowhere: ...
 *   nightside:
 *   nightside:     word word word word word word word word word word
 *   nightside:
 *   nightside: drop address: https://...
 *   nightside: with both, 'nightside receipt --at ...' tells you ...
 *
 * Returns { words, dropAddress, clean } where clean is the standard error
 * without that block (and without any other line holding the words).
 */
function takeWords(stderr) {
  const lines = String(stderr || "").split("\n");
  let words = null;
  let dropAddress = null;
  const keep = [];
  let inBlock = false;
  for (const line of lines) {
    const body = line.replace(/^nightside:\s?/, "");
    if (/receipt phrase/i.test(body)) {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      const w = normalizeWords(body);
      if (!words && w && /^\s*[a-z-]+(\s+[a-z-]+){9}\s*$/.test(body)) {
        words = w;
        continue;
      }
      const addr = body.match(/^drop address:\s*(\S+)/);
      if (addr) {
        dropAddress = addr[1];
        continue;
      }
      if (/^with both,/.test(body) || !body.trim()) continue;
      inBlock = false;
    }
    keep.push(line);
  }
  // Belt and braces: no kept line may hold the words in a row.
  const clean = words ? keep.filter((l) => !l.toLowerCase().replace(/\s+/g, " ").includes(words)).join("\n") : keep.join("\n");
  return { words, dropAddress, clean };
}

/** What the person reads about the addresses: 'N of M addresses committed', when the command line printed it. */
function committedLine(text) {
  const m = String(text || "").match(/(\d+) of (\d+) addresses committed/);
  return m ? { line: `${m[1]} of ${m[2]} addresses took the message`, took: Number(m[1]), of: Number(m[2]) } : null;
}

/** The id of a send waiting to be resumed, from 'nightside send --resume ID' in the output. */
function pendingId(text) {
  const m = String(text || "").match(/send --resume (\S+)/);
  return m ? m[1].replace(/['".,;)]+$/, "") : null;
}

/**
 * The arguments of 'nightside send' (spec 15). The message goes on standard
 * input ('--message -'); files by path; the fingerprint is always given.
 */
function sendArgs({ to, fingerprint, type, profile, from, files = [], stateDir, route = [], test = [] }) {
  if (!to) throw new Error("no address");
  if (!FP.test(String(fingerprint || ""))) throw new Error("no fingerprint");
  const args = ["send", "--to", to, "--fingerprint", fingerprint];
  if (type) args.push("--type", type);
  if (profile) args.push("--profile", profile);
  if (from && String(from).trim()) args.push("--from", String(from));
  args.push("--message", "-");
  for (const f of files) args.push("--file", f);
  if (stateDir) args.push("--state-dir", stateDir);
  return [...args, ...route, ...test];
}

/** The arguments of 'nightside seal' to a file: the descriptor from a file, the message on standard input. */
function sealArgs({ descriptor, out, fingerprint, type, profile, from, files = [], armor }) {
  if (!FP.test(String(fingerprint || ""))) throw new Error("no fingerprint");
  const args = ["seal", "--to", descriptor, "--out", out, "--fingerprint", fingerprint];
  if (type) args.push("--type", type);
  if (profile) args.push("--profile", profile);
  if (from && String(from).trim()) args.push("--from", String(from));
  args.push("--message", "-");
  for (const f of files) args.push("--file", f);
  if (armor) args.push("--armor");
  return args;
}

/**
 * The arguments of 'nightside receipt' (spec 17). The words are never among
 * them: they go on standard input.
 */
function receiptArgs({ at, fingerprint, outDir, route = [], test = [] }) {
  const args = ["receipt", "--at", at];
  if (FP.test(String(fingerprint || ""))) args.push("--fingerprint", fingerprint);
  if (outDir) args.push("--out-dir", outDir);
  return [...args, ...route, ...test];
}

/**
 * Reads the standard output of 'nightside receipt --out-dir DIR':
 *   status: nothing known | held | acknowledged
 *   reply: none   or   / reply from the owner, signature verified; ... /  and the reply's manifest
 * Returns { status, reply } where reply is null or { body, parts: [{ index, kind, name, size }] }.
 */
function parseReceipt(stdout) {
  const text = String(stdout || "");
  const s = text.match(/^status: (nothing known|held|acknowledged)\s*$/m);
  const status = s ? s[1] : null;
  if (/^reply: none\s*$/m.test(text) || !/reply from the owner, signature verified/.test(text)) return { status, reply: null };
  const reply = { body: null, parts: [] };
  const at = text.indexOf("reply from the owner");
  let part = null;
  for (const line of text.slice(at).split("\n")) {
    const body = line.match(/^\s*\/ body \/ 3: (\d+)/);
    if (body) reply.body = Number(body[1]);
    const p = line.match(/^\s*\/ part (\d+) \/ \{/);
    if (p) {
      part = { index: Number(p[1]), kind: null, name: null, size: null };
      reply.parts.push(part);
      continue;
    }
    if (!part) continue;
    const kind = line.match(/^\s*\/ kind \/ 1: \d+ \/ (\w+) \//);
    if (kind) part.kind = kind[1];
    const name = line.match(/^\s*\/ name \/ 2: (".*")\s*,?\s*$/);
    if (name) {
      try {
        part.name = JSON.parse(name[1]);
      } catch {
        part.name = name[1].slice(1, -1);
      }
    }
    const size = line.match(/^\s*\/ size \/ 4: (\d+)/);
    if (size) part.size = Number(size[1]);
  }
  return { status, reply };
}

/**
 * Asks the drop about one sent message (spec 17). run is cli.run. The words
 * go on standard input; the arguments never hold them. Returns
 * { ok, status, reply, badReply, error } where error is the command line's
 * own error line, with any line holding the words removed.
 */
async function askReceipt({ run, at, fingerprint, words, outDir, route = [], test = [], errorLine }) {
  const args = receiptArgs({ at, fingerprint, outDir, route, test });
  const r = await run(args, { stdin: `${words}\n`, timeoutMs: 180000 });
  const lower = String(words).toLowerCase();
  const stderr = String(r.stderr || "")
    .split("\n")
    .filter((l) => !l.toLowerCase().includes(lower))
    .join("\n");
  if (r.code !== 0) {
    const error = r.timedOut ? "gave up after 180 seconds without an answer" : errorLine(stderr, "");
    return { ok: false, badReply: badReplyError(error), error };
  }
  const p = parseReceipt(r.stdout);
  return { ok: true, status: p.status, reply: p.reply, badReply: false, error: "" };
}

/** True when the command line refused a reply because its signature did not verify. */
function badReplyError(err) {
  return /verif|signature/i.test(String(err || "")) && /repl/i.test(String(err || ""));
}

/**
 * Whether a sent message is still asked about (spec 17): it has words, no
 * reply yet, is not waiting to be resumed, and its time on the drop has not
 * run out. Returns null when it should be checked, else the reason it is not.
 */
function stopReason(rec, now = Date.now()) {
  if (!rec) return "gone";
  if (!rec.receipts) return "no-receipt";
  if (rec.reply) return "replied";
  if (rec.status === "pending") return "pending";
  if (rec.expiresAt && Date.parse(rec.expiresAt) <= now) return "expired";
  return null;
}

/** Whether an automatic check may run now: at least 15 minutes after the last one. */
function autoDue(lastAutoAt, now = Date.now()) {
  return !lastAutoAt || now - lastAutoAt >= AUTO_GAP_MS;
}

/** When a message sent now with this profile time to live (seconds) expires at the drop. */
function expiry(sentAt, ttlSeconds) {
  const t = Date.parse(sentAt);
  if (!ttlSeconds || Number.isNaN(t)) return null;
  return new Date(t + ttlSeconds * 1000).toISOString();
}

/** The first line of a message, short, for the sent list. */
function firstLine(text) {
  const line = String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return line ? line.slice(0, 140) : "";
}

module.exports = {
  normalizeWords,
  takeWords,
  committedLine,
  pendingId,
  sendArgs,
  sealArgs,
  receiptArgs,
  parseReceipt,
  askReceipt,
  badReplyError,
  stopReason,
  autoDue,
  expiry,
  firstLine,
  AUTO_GAP_MS,
};
