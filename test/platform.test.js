"use strict";

// Windows and macOS differences. Run with: npm test

process.env.NIGHTSIDE_CLIENT_CONFIG = require("node:path").join(require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "ns-plat-")), "config.json");

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const platform = require("../src/platform");
const ramdisk = require("../src/ramdisk");

test("synced folders are found in macOS and Windows paths", () => {
  assert.equal(platform.syncedFolder("/Users/ana/Library/Mobile Documents/com~apple~CloudDocs/key.cbor", "/Users/ana"), "iCloud Drive");
  assert.equal(platform.syncedFolder("C:\\Users\\ana\\OneDrive\\keys\\key.cbor", "C:\\Users\\ana"), "OneDrive");
  assert.equal(platform.syncedFolder("C:\\Users\\ana\\Dropbox\\key.cbor", "C:\\Users\\ana"), "Dropbox");
  assert.equal(platform.syncedFolder("C:\\Users\\ana\\Documents\\key.cbor", "C:\\Users\\ana"), "maybe");
  assert.equal(platform.syncedFolder("C:\\Users\\ana\\.nightside\\tips\\key.cbor", "C:\\Users\\ana"), null);
  assert.equal(platform.syncedFolder("/Users/ana/.nightside/tips/key.cbor", "/Users/ana"), null);
});

test("every interface word has a value on this system", () => {
  for (const k of ["fileManager", "showIn", "openIn", "biometric", "computer", "launchKey", "diskEncryption"]) assert.ok(platform.names[k], k);
});

test("on Windows the scratch space is a private folder that goes away", async () => {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-scratch-"));
  const record = path.join(dir, "ramdisk.json");
  try {
    const rec = await ramdisk.create(record);
    assert.equal(rec.device, "folder");
    assert.equal(rec.onDisk, true);
    assert.ok(fs.existsSync(rec.mount));
    fs.writeFileSync(path.join(rec.mount, "part-1"), "secret");
    // A crash leaves the record: the next launch takes the folder back or removes it.
    assert.deepEqual(ramdisk.leftover(record, true), rec);
    assert.equal(ramdisk.leftover(record, false), null);
    assert.equal(fs.existsSync(rec.mount), false);
    const again = await ramdisk.create(record);
    await ramdisk.destroy(again, record);
    assert.equal(fs.existsSync(path.dirname(again.mount)), false);
    assert.equal(fs.existsSync(record), false);
  } finally {
    Object.defineProperty(process, "platform", real);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
