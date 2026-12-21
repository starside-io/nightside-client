// Attachment safety (docs/specs/04-attachment-safety.md).
//
// The real type of a file comes from its first bytes, never from the name the
// sender gave it. Risky files are flagged and never opened by the app.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

// [kind, label, test(head)]
const SIGNATURES = [
  ["image", "PNG image", (h) => h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image", "JPEG image", (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff],
  ["image", "GIF image", (h) => h.subarray(0, 4).toString("latin1") === "GIF8"],
  ["image", "WebP image", (h) => h.subarray(0, 4).toString("latin1") === "RIFF" && h.subarray(8, 12).toString("latin1") === "WEBP"],
  ["pdf", "PDF document", (h) => h.subarray(0, 5).toString("latin1") === "%PDF-"],
  ["program", "Mac program", (h) => [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(h.readUInt32BE(0))],
  ["program", "Windows program", (h) => h[0] === 0x4d && h[1] === 0x5a],
  ["program", "Linux program", (h) => h.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))],
  ["script", "Script", (h) => h[0] === 0x23 && h[1] === 0x21],
  ["archive", "ZIP archive", (h) => h[0] === 0x50 && h[1] === 0x4b && (h[2] === 3 || h[2] === 5 || h[2] === 7)],
  ["archive", "7-Zip archive", (h) => h.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))],
  ["archive", "RAR archive", (h) => h.subarray(0, 4).toString("latin1") === "Rar!"],
  ["archive", "Gzip archive", (h) => h[0] === 0x1f && h[1] === 0x8b],
  ["archive", "Mac installer", (h) => h.subarray(0, 4).toString("latin1") === "xar!"],
  ["office", "Older Office document", (h) => h.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))],
];

// Names that are risky whatever the bytes say (some formats have no magic).
const RISKY_EXT = new Set([
  "app", "command", "sh", "bash", "zsh", "tool", "js", "jse", "py", "rb", "pl", "php", "applescript", "scpt", "workflow",
  "pkg", "mpkg", "dmg", "iso", "img", "exe", "msi", "bat", "cmd", "ps1", "vbs", "jar", "dylib", "so",
  "webloc", "url", "inetloc", "terminal", "fileloc", "shortcut", "docm", "xlsm", "pptm", "dotm", "xltm", "lnk", "hta", "html", "htm", "svg",
]);
const OOXML_EXT = new Set(["docx", "xlsx", "pptx", "odt", "ods", "odp", "pages", "numbers", "key", "epub"]);

function readHead(file, n = 16) {
  const head = Buffer.alloc(n);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    fs.readSync(fd, head, 0, n, 0);
    return head;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function looksLikeText(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n === 0) return true;
    const s = buf.subarray(0, n);
    if (s.includes(0)) return false;
    // Valid UTF-8, mostly printable.
    const text = new TextDecoder("utf-8", { fatal: false }).decode(s);
    const bad = (text.match(/[\u0000-\u0008\u000e-\u001f\ufffd]/g) || []).length;
    return bad / text.length < 0.02;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * What a file really is. Returns { kind, label, risky, reason, mismatch }.
 * kind: image, pdf, text, program, script, archive, office, unknown.
 */
function inspectFile(file, senderName) {
  const head = readHead(file);
  const ext = path.extname(String(senderName || "")).slice(1).toLowerCase();
  let kind = "unknown";
  let label = "Unknown file type";
  if (head) {
    for (const [k, l, test] of SIGNATURES) {
      try {
        if (test(head)) {
          kind = k;
          label = l;
          break;
        }
      } catch {
        // a test that reads past a short file
      }
    }
  }
  if (kind === "archive" && label === "ZIP archive" && OOXML_EXT.has(ext)) {
    kind = "office";
    label = "Office document";
  }
  if (kind === "unknown" && looksLikeText(file)) {
    kind = "text";
    label = "Plain text";
  }
  let risky = ["program", "script", "archive"].includes(kind);
  let reason = "";
  if (kind === "program") reason = "This is a program. Only open it if you expected one, and know who sent it.";
  else if (kind === "script") reason = "This is a script, a program in text form. It can change your Mac if run.";
  else if (kind === "archive") reason = "This is an archive. It can hide programs inside. Do not unpack it unless you expected it.";
  if (RISKY_EXT.has(ext)) {
    risky = true;
    if (!reason) reason = `Files ending in .${ext} can run code or open web pages when opened.`;
  }
  if (kind === "office" && /m$/.test(ext)) {
    risky = true;
    reason = "This Office file can contain macros, small programs that run when it opens.";
  }
  // The name claims one thing, the bytes say another.
  const claimed = {
    pdf: "pdf", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", txt: "text", md: "text", csv: "text",
  }[ext];
  const mismatch = Boolean(claimed && claimed !== kind);
  if (mismatch) {
    risky = true;
    reason =
      kind === "unknown"
        ? `The name ends in .${ext}, but the file inside is not one. Treat it with care.`
        : `The name ends in .${ext}, but this is really a ${label.toLowerCase()}. That is a common trick.`;
  }
  return { kind, label, risky, reason, mismatch };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (d) => h.update(d))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

/** Marks a file as downloaded from outside, so Gatekeeper checks it if it is ever opened. */
function quarantine(file) {
  if (process.platform !== "darwin") return Promise.resolve(false);
  const stamp = Math.floor(Date.now() / 1000).toString(16);
  return new Promise((resolve) => {
    execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0081;${stamp};Nightside;`, file], (err) => resolve(!err));
  });
}

module.exports = { inspectFile, sha256File, quarantine, looksLikeText };
