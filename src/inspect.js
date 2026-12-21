// Envelope inspector (docs/specs/14-envelope-inspector.md).
//
// Sorts what 'nightside inspect' prints into the inspector's tabs: Manifest,
// Header, Descriptor and Key file. Read only: nothing here edits or signs.

"use strict";

/** What inspect recognised, from the first line it prints ("/ envelope /", "/ key /", ...). */
function kindOf(stdout) {
  const first = String(stdout || "").split("\n")[0] || "";
  const m = first.match(/^\/ ([a-z -]+?)(,.*)? \/$/);
  if (!m) return null;
  const k = m[1].replace(/ /g, "-");
  if (k === "descriptor" || k === "unsigned-descriptor" || k === "descriptor-to-sign") return "descriptor";
  if (k === "envelope" || k === "header" || k === "manifest" || k === "key") return k;
  return null;
}

/**
 * The tabs for inspect output. An envelope shows its header and its sealed
 * manifest (only the owner key opens it) in two tabs.
 */
function tabsFor(stdout) {
  const kind = kindOf(stdout);
  const text = String(stdout || "").replace(/\s+$/, "");
  if (kind === "envelope") {
    const lines = text.split("\n");
    const at = lines.findIndex((l) => /^\s*\/ part 0, manifest \//.test(l));
    if (at > 0) {
      return [
        { id: "header", title: "Header", text: lines.slice(0, at).join("\n") },
        { id: "manifest", title: "Manifest", text: ["/ sealed: only the owner key opens the manifest and the parts /", ...lines.slice(at)].join("\n") },
      ];
    }
    return [{ id: "header", title: "Header", text }];
  }
  if (kind === "header") return [{ id: "header", title: "Header", text }];
  if (kind === "manifest") return [{ id: "manifest", title: "Manifest", text }];
  if (kind === "descriptor") return [{ id: "descriptor", title: "Descriptor", text }];
  if (kind === "key") return [{ id: "key", title: "Key file", text }];
  return [{ id: "output", title: "Output", text }];
}

/**
 * The public facts in a stored message's reply-to file (receipt id,
 * profile, suite, reply public key), as name: value lines. The reply key is
 * shortened unless full.
 */
function replyFacts(text, full) {
  const lines = String(text || "").split("\n").filter(Boolean);
  if (!/^nightside reply target \d+$/.test(lines[0] || "")) return null;
  const names = { receipt: "receipt id", profile: "profile", suite: "suite", key: "reply public key" };
  const out = [`/ public facts of the header, from reply-to (${lines[0].replace("nightside reply target ", "version ")}) /`];
  for (const l of lines.slice(1)) {
    const m = l.match(/^(\w+) (.+)$/);
    if (!m) continue;
    let v = m[2];
    if (m[1] === "key" && !full && v.length > 64) v = `${v.slice(0, 64)}... / ${v.length / 2} bytes /`;
    out.push(`${names[m[1]] || m[1]}: ${v}`);
  }
  return out.join("\n");
}

module.exports = { kindOf, tabsFor, replyFacts };
