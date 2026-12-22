// QR codes (docs/specs/18-qr-show.md and 19-qr-read.md), in plain Node so the
// tests can use it.
//
// Showing: 'nightside qr' draws a sealed message or a signed descriptor as
// numbered codes (spec/carriers/qr.md, Q2 and Q3), at one of three densities.
//
// Reading: the decoder process turns pixels into text. Here the texts are
// sorted (a code of a set, an address, or something else), kept in memory
// only, and handed to 'nightside qr --read', which checks and joins them and
// writes the file only once every code of a set is read (Q4). Nothing here
// reads an image or a key file.

"use strict";

const crypto = require("node:crypto");

/** The three densities: two on screen, one for print (chosen by Save). */
const DENSITIES = {
  most: { level: "L", frameBytes: 2667 },
  easier: { level: "M", frameBytes: 1500 },
  print: { level: "Q", frameBytes: 1495 },
};

// Q2 and Q6: at most 99 codes and 32,768 bytes in one set.
const MAX_CODES = 99;
const MAX_PAYLOAD = 32768;
// Frames kept for one reading session, across every set seen.
const MAX_FRAMES = 400;
// A frame is at most 4,296 characters (Q2).
const MAX_FRAME_CHARS = 4296;

function density(name) {
  const d = DENSITIES[name];
  if (!d) throw new Error(`unknown density: ${name}`);
  return d;
}

/** 'nightside qr INPUT --svg DIR' at a density. INPUT is a path or '-'. */
function svgArgs(input, name, dir) {
  const d = density(name);
  return ["qr", input, "--svg", dir, "--level", d.level, "--frame-bytes", String(d.frameBytes)];
}

/** 'nightside qr INPUT --text' at a density: the frame texts, one per line. */
function textArgs(input, name) {
  const d = density(name);
  return ["qr", input, "--text", "--level", d.level, "--frame-bytes", String(d.frameBytes)];
}

/** 'nightside qr --read --out FILE': frames on standard input. */
function readArgs(out) {
  return ["qr", "--read", "--out", out];
}

/** What --text printed: how many codes, and whether they carry a message or an address card. */
function framesOf(stdout) {
  const lines = String(stdout || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^NS1[MD]\/\d+\/\d+\//.test(l));
  return { count: lines.length, kind: lines.length ? (lines[0][3] === "D" ? "descriptor" : "message") : null };
}

/** The note 'nightside qr' prints for a message that carries a receipt (Q8). */
function hasReceiptNote(stderr) {
  return /carries a receipt, which cannot be checked over QR codes/i.test(String(stderr || ""));
}

/** The SVG files 'qr --svg' wrote (TAG-I-of-N.svg), in code order. */
function codeFiles(names) {
  return names
    .map((name) => {
      const m = String(name).match(/^([a-z2-7]{16})-(\d{1,2})-of-(\d{1,2})\.svg$/);
      return m ? { name, tag: m[1], index: Number(m[2]), count: Number(m[3]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.index - b.index);
}

/** Why a message cannot be shown as codes, in plain words with what to do. */
function showError(raw) {
  const r = String(raw || "");
  if (/too large for QR codes/i.test(r)) {
    return {
      title: "This message is too large for QR codes.",
      detail: "QR codes carry at most 32 KB, in up to 99 codes. Carry the sealed message as a file instead (a USB stick or a shared folder), or send it to the drop. Messages without attached files fit best.",
      raw: r,
    };
  }
  if (/neither a sealed message nor a signed descriptor|not a sealed message/i.test(r)) {
    return {
      title: "Only sealed messages and drop address cards can be shown as QR codes.",
      detail: "This file is neither. Plain text is never shown as codes: seal it first with New message, then Seal to a file instead.",
      raw: r,
    };
  }
  if (/no such file|not found|cannot read/i.test(r)) {
    return { title: "The sealed message could not be read.", detail: "The file may have moved or been deleted. Choose it again.", raw: r };
  }
  return { title: "The codes could not be made.", detail: "The command line reported the error below.", raw: r };
}

// ---------- reading ----------

/** Folds a scanned text as Q2 says: trimmed, lowercase ASCII letters made uppercase. */
function fold(text) {
  return String(text || "")
    .replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")
    .replace(/[a-z]/g, (c) => c.toUpperCase());
}

const FRAME_RE = /^NS1([MD])\/([1-9]\d?)\/([1-9]\d?)\/([A-Z2-7]{16})\/([A-Z2-7]+)$/;

/**
 * What a scanned text is: { type: "frame", kind, index, count, tag, text },
 * { type: "damaged" }, { type: "address", text } or { type: "other" }.
 * isAddress tells an address apart (spec 10's parser); optional.
 */
function classify(raw, isAddress) {
  const text = fold(raw);
  if (/^NS1[MD]\//.test(text)) {
    if (text.length > MAX_FRAME_CHARS) return { type: "damaged" };
    const m = text.match(FRAME_RE);
    if (!m || Number(m[2]) > Number(m[3]) || [1, 3, 6].includes(m[5].length % 8)) return { type: "damaged" };
    return { type: "frame", kind: m[1] === "D" ? "descriptor" : "message", index: Number(m[2]), count: Number(m[3]), tag: m[4], text };
  }
  const plain = String(raw || "").trim();
  if (plain && plain.length < 600 && isAddress && isAddress(plain)) return { type: "address", text: plain };
  return { type: "other" };
}

/**
 * Reads what 'qr --read' printed on standard error: the progress of each set
 * (its last line wins), the set it rebuilt, and the sets it dropped.
 */
function parseRead(stderr) {
  const sets = new Map();
  let done = null;
  const dropped = [];
  for (const line of String(stderr || "").split("\n")) {
    const p = line.match(/(message|descriptor) ([A-Z2-7]{16}): (\d+) of (\d+) codes read(?:, missing ([\d, ]+))?/);
    if (p) {
      const missing = p[5] ? p[5].split(",").map((s) => Number(s.trim())).filter((n) => n > 0) : [];
      sets.set(p[2], { kind: p[1], tag: p[2], have: Number(p[3]), count: Number(p[4]), missing });
    }
    const d = line.match(/read the (message|descriptor) ([A-Z2-7]{16}): (\d+) bytes written/);
    if (d) {
      done = { kind: d[1], tag: d[2], size: Number(d[3]) };
      sets.delete(d[2]);
    }
    const x = line.match(/codes of (message|descriptor) ([A-Z2-7]{16}) do not rebuild it/);
    if (x) {
      dropped.push({ kind: x[1], tag: x[2] });
      sets.delete(x[2]);
    }
  }
  return { sets: [...sets.values()], done, dropped };
}

/**
 * One reading session (spec 19): the frames scanned so far, in memory only.
 * deps.assemble(text) runs 'qr --read' with the frames on standard input and
 * resolves { stderr, bytes } (bytes: the rebuilt file, or null).
 * add(texts) resolves the progress after these texts.
 */
function createReader(deps) {
  const frames = new Map(); // tag -> Map(text -> index)
  const known = new Map(); // tag -> { kind, count }
  let addresses = [];

  function total() {
    let n = 0;
    for (const m of frames.values()) n += m.size;
    return n;
  }

  function progress() {
    const sets = [];
    for (const [tag, m] of frames) {
      const k = known.get(tag);
      const have = new Set(m.values());
      const missing = [];
      for (let i = 1; i <= k.count; i++) if (!have.has(i)) missing.push(i);
      sets.push({ kind: k.kind, tag, have: have.size, count: k.count, missing });
    }
    return sets;
  }

  async function add(texts, isAddress) {
    const notes = { damaged: 0, other: 0, repeats: 0, addresses: [] };
    let fresh = false;
    for (const raw of texts) {
      const c = classify(raw, isAddress);
      if (c.type === "damaged") notes.damaged++;
      else if (c.type === "other") notes.other++;
      else if (c.type === "address") {
        if (!addresses.includes(c.text)) addresses.push(c.text);
        notes.addresses.push(c.text);
      } else {
        const k = known.get(c.tag);
        if (k && (k.count !== c.count || k.kind !== c.kind)) {
          notes.damaged++;
          continue;
        }
        if (!frames.has(c.tag)) frames.set(c.tag, new Map());
        const set = frames.get(c.tag);
        if (set.has(c.text)) {
          notes.repeats++;
          continue;
        }
        if (total() >= MAX_FRAMES) continue;
        known.set(c.tag, { kind: c.kind, count: c.count });
        set.set(c.text, c.index);
        fresh = true;
      }
    }
    let result = null;
    const dropped = [];
    if (fresh) {
      const all = [];
      for (const m of frames.values()) all.push(...m.keys());
      const r = await deps.assemble(`${all.join("\n")}\n`);
      const parsed = parseRead(r.stderr);
      for (const d of parsed.dropped) {
        // Q4: a set that does not rebuild is dropped whole and scanned again.
        frames.delete(d.tag);
        known.delete(d.tag);
        dropped.push(d);
      }
      if (parsed.done && r.bytes) {
        frames.delete(parsed.done.tag);
        known.delete(parsed.done.tag);
        if (r.bytes.length > MAX_PAYLOAD) throw new Error("the rebuilt payload is larger than QR codes can carry");
        result = { kind: parsed.done.kind, tag: parsed.done.tag, bytes: r.bytes };
      }
    }
    return { sets: progress(), result, dropped, notes, addresses: [...addresses] };
  }

  function clear() {
    frames.clear();
    known.clear();
    addresses = [];
  }

  return { add, clear, progress, size: total };
}

/** "5 of 7 codes read, code 3 and 6 missing", for one set. */
function progressLine(set) {
  const what = set.kind === "descriptor" ? "drop address card" : "sealed message";
  const base = `${set.have} of ${set.count} codes of a ${what} read`;
  if (!set.missing.length) return base;
  const m = set.missing;
  const list = m.length === 1 ? `code ${m[0]}` : m.length <= 8 ? `codes ${m.slice(0, -1).join(", ")} and ${m[m.length - 1]}` : `${m.length} codes`;
  return `${base}. Still missing: ${list}.`;
}

// ---------- the rebuilt message ----------

/** Where the CBOR item that starts at offset o ends (definite lengths only, as wire version 1 requires). */
function itemEnd(b, o, depth = 0) {
  if (depth > 64 || o >= b.length) throw new Error("not a sealed message");
  const ib = b[o];
  const major = ib >> 5;
  const info = ib & 31;
  let n;
  let p = o + 1;
  if (info < 24) n = info;
  else if (info === 24) {
    n = b[p];
    p += 1;
  } else if (info === 25) {
    n = b.readUInt16BE(p);
    p += 2;
  } else if (info === 26) {
    n = b.readUInt32BE(p);
    p += 4;
  } else if (info === 27) {
    n = Number(b.readBigUInt64BE(p));
    p += 8;
  } else throw new Error("not a sealed message");
  if (major === 0 || major === 1 || major === 7) return p;
  if (major === 2 || major === 3) {
    if (p + n > b.length) throw new Error("not a sealed message");
    return p + n;
  }
  if (major === 4 || major === 5) {
    const items = major === 5 ? 2 * n : n;
    for (let i = 0; i < items; i++) p = itemEnd(b, p, depth + 1);
    return p;
  }
  return itemEnd(b, p, depth + 1); // a tag
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(buf) {
  let bits = 0;
  let v = 0;
  let out = "";
  for (const x of buf) {
    v = ((v << 8) | x) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(v >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += B32[(v << (5 - bits)) & 31];
  return out;
}

/**
 * The envelope id of a compact envelope (spec/sealing.md, S3): SHA-256 of
 * the exact header bytes, the first item of the envelope array, in lower
 * case base32 as the command line names messages.
 */
function envelopeId(bytes) {
  const b = Buffer.from(bytes);
  if (!b.length || b[0] >> 5 !== 4) throw new Error("not a sealed message");
  if (itemEnd(b, 0) !== b.length) throw new Error("not a sealed message");
  const start = 1 + headLength(b[0]);
  const end = itemEnd(b, start);
  return base32(crypto.createHash("sha256").update(b.subarray(start, end)).digest());
}

function headLength(ib) {
  const info = ib & 31;
  return info < 24 ? 0 : info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 8;
}

/**
 * The manifest 'open' printed, made to look like what 'inbox' prints for a
 * fetched message, so the store takes it the same way.
 */
function asFetched(id, stdout) {
  const lines = String(stdout || "").split("\n");
  if (/^\/ manifest/.test(lines[0] || "")) lines[0] = `/ message ${id}: read from QR codes /`;
  else lines.unshift(`/ message ${id}: read from QR codes /`);
  return lines.join("\n");
}

module.exports = {
  DENSITIES,
  MAX_CODES,
  MAX_PAYLOAD,
  svgArgs,
  textArgs,
  readArgs,
  framesOf,
  hasReceiptNote,
  codeFiles,
  showError,
  fold,
  classify,
  parseRead,
  createReader,
  progressLine,
  envelopeId,
  asFetched,
};
