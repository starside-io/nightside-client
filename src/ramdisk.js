// A RAM disk for the command line's plain output (docs/specs/05 and 07).
//
// The command line can only write message parts to a folder. While the store
// is encrypted, and in no-trace mode, that folder is a RAM disk, so plain
// message data never reaches the SSD:
//
//   hdiutil attach -nomount ram://SECTORS     a block device made of memory
//   newfs_hfs                                 formatted
//   diskutil mount -mountOptions nobrowse     mounted hidden (not in Finder)
//
// The mount point sits inside a 0700 folder with a random name, so other
// accounts on this Mac cannot reach it. A small record (device and mount
// point, no data) lets the next launch detach a disk a crash left behind.
//
// Windows has no built-in RAM disk. There the scratch space is a folder with
// a random name in the user's own temporary folder (only that account and
// administrators can open it), emptied after every read and removed on quit,
// lock and the next launch. Files pass through the disk for a moment, so the
// app asks for BitLocker (Device encryption) to be on (spec 07, decision 14).

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, execFileSync } = require("node:child_process");
const { writeFileAtomic } = require("./config");

const DEFAULT_MB = 512;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 60000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim()));
      else resolve(String(stdout));
    });
  });
}

function readRecord(file) {
  try {
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    if ((/^\/dev\/disk\d+$/.test(r.device) || r.device === "folder") && path.isAbsolute(r.mount)) return r;
  } catch {
    // none
  }
  return null;
}

/** True when the device is attached and mounted at the recorded place. */
function isMounted(rec) {
  if (rec.device === "folder") return fs.existsSync(rec.mount);
  try {
    const out = execFileSync("/sbin/mount", [], { encoding: "utf8" });
    return out.split("\n").some((l) => l.startsWith(`${rec.device} on ${rec.mount} `) || l.startsWith(`${rec.device} on /private${rec.mount} `));
  } catch {
    return false;
  }
}

function detachSync(rec) {
  if (rec.device === "folder") {
    fs.rmSync(path.dirname(rec.mount), { recursive: true, force: true });
    return;
  }
  try {
    execFileSync("/usr/bin/hdiutil", ["detach", rec.device, "-force"], { stdio: "ignore", timeout: 30000 });
  } catch {
    // already gone
  }
  try {
    fs.rmSync(path.dirname(rec.mount), { recursive: true, force: true });
  } catch {
    // a mount point still busy
  }
}

/**
 * Makes, formats and mounts a RAM disk. Returns { device, mount }.
 * recordFile: where to note the device for a crash restart.
 */
async function create(recordFile, sizeMb = DEFAULT_MB) {
  if (process.platform === "win32") {
    const holder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nightside-"));
    const mount = path.join(holder, "m");
    fs.mkdirSync(mount, { mode: 0o700 });
    const rec = { device: "folder", mount, onDisk: true };
    writeFileAtomic(recordFile, JSON.stringify(rec));
    return rec;
  }
  if (process.platform !== "darwin") throw new Error("No private scratch space on this system.");
  const sectors = Math.ceil((sizeMb * 1024 * 1024) / 512);
  const device = (await run("/usr/bin/hdiutil", ["attach", "-nomount", `ram://${sectors}`])).trim().split(/\s+/)[0];
  if (!/^\/dev\/disk\d+$/.test(device)) throw new Error(`hdiutil gave no device: ${device}`);
  const holder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nightside-"));
  fs.chmodSync(holder, 0o700);
  const mount = path.join(holder, "m");
  fs.mkdirSync(mount, { mode: 0o700 });
  const rec = { device, mount };
  writeFileAtomic(recordFile, JSON.stringify(rec));
  try {
    const name = `NS${crypto.randomBytes(4).toString("hex")}`;
    await run("/sbin/newfs_hfs", ["-v", name, device]);
    await run("/usr/sbin/diskutil", ["mount", "-mountOptions", "nobrowse", "-mountPoint", mount, device]);
    fs.chmodSync(mount, 0o700);
    // Spotlight keeps out.
    fs.writeFileSync(path.join(mount, ".metadata_never_index"), "");
  } catch (err) {
    await destroy(rec, recordFile);
    throw err;
  }
  return rec;
}

/**
 * Detaches the RAM disk and forgets it. Safe to call twice. Asynchronous on
 * purpose: macOS asks running apps to approve an unmount, and a main process
 * blocked in a synchronous call cannot answer, which stalls the detach.
 */
async function destroy(rec, recordFile) {
  if (rec && rec.device === "folder") {
    fs.rmSync(path.dirname(rec.mount), { recursive: true, force: true });
  } else if (rec) {
    try {
      await run("/usr/bin/hdiutil", ["detach", rec.device, "-force"]);
    } catch {
      // already gone
    }
    fs.rmSync(path.dirname(rec.mount), { recursive: true, force: true });
  }
  if (recordFile) fs.rmSync(recordFile, { force: true });
}

/**
 * A RAM disk a crashed run left behind, if it is still attached: returned
 * when keep is true (so its unread files can be stored), else detached.
 */
function leftover(recordFile, keep) {
  const rec = readRecord(recordFile);
  if (!rec) return null;
  if (keep && isMounted(rec)) return rec;
  detachSync(rec);
  fs.rmSync(recordFile, { force: true });
  return null;
}

module.exports = { create, destroy, leftover, DEFAULT_MB };
