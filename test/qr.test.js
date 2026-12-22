"use strict";

// Specs 18 and 19: QR codes, shown and read back. Run with: npm test
//
// Uses the real command line (a dependency of the app) with a throwaway key
// made for the test, and the pinned decoder library on pictures drawn here
// from the command line's own SVG files.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const qr = require("../src/qr");
const cli = require("../src/cli");
const { parseManifests } = require("../src/inbox");
const { parseAddress } = require("../src/lookup");
const { createDiskStore } = require("../src/store");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightside-qr-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const isAddress = (t) => {
  try {
    parseAddress(t);
    return true;
  } catch {
    return false;
  }
};

/** A throwaway key, its descriptor and a sealed message of about `size` bytes. */
async function fixture(size, { receipt = false, file = null } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, "f-"));
  const init = await cli.run(["init", "--dir", path.join(dir, "key")]);
  assert.equal(init.code, 0, init.stderr);
  const key = path.join(dir, "key", "key.cbor");
  const desc = path.join(dir, "desc.cbor");
  const d = await cli.run(["descriptor", "--out", desc, "--key", key, "--carrier", "http=https://drop.example.com/v1", "--limit-compact", "65536", "--limit-message", "1048576", "--accept", "tip/v1", "--profile", "tip"]);
  assert.equal(d.code, 0, d.stderr);
  const env = path.join(dir, "message.nightside");
  const text = crypto.randomBytes(Math.ceil((size * 3) / 4)).toString("base64").slice(0, size);
  const args = ["seal", "--to", desc, "--out", env, "--message", "-", ...(receipt ? [] : ["--no-receipt"])];
  if (file) args.push("--file", file);
  const s = await cli.run(args, { stdin: text });
  assert.equal(s.code, 0, s.stderr);
  return { dir, key, desc, env, text };
}

/** Draws a 'qr --svg' file as RGBA pixels, `scale` pixels a module. */
function rasterize(svg, scale) {
  const n = Number(svg.match(/viewBox="0 0 (\d+) (\d+)"/)[1]);
  const w = n * scale;
  const px = new Uint8ClampedArray(w * w * 4).fill(255);
  const d = svg.match(/<path d="([^"]+)"/)[1];
  for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1/g)) {
    const [x, y, len] = [Number(m[1]), Number(m[2]), Number(m[3])];
    for (let yy = y * scale; yy < (y + 1) * scale; yy++) {
      for (let xx = x * scale; xx < (x + len) * scale; xx++) {
        const i = (yy * w + xx) * 4;
        px[i] = px[i + 1] = px[i + 2] = 0;
      }
    }
  }
  return { data: px, width: w, height: w };
}

/** A reader that assembles with the real command line, as the app does. */
function realReader() {
  let n = 0;
  return qr.createReader({
    assemble: async (text) => {
      const out = path.join(tmp, `read-${process.pid}-${++n}`);
      const r = await cli.run(qr.readArgs(out), { stdin: text });
      const bytes = r.code === 0 && fs.existsSync(out) ? fs.readFileSync(out) : null;
      fs.rmSync(out, { force: true });
      return { stderr: r.stderr, bytes, wrote: Boolean(bytes) };
    },
  });
}

test("qr: the three densities give the command line's arguments", () => {
  assert.deepEqual(qr.svgArgs("/s/m.nightside", "most", "/d"), ["qr", "/s/m.nightside", "--svg", "/d", "--level", "L", "--frame-bytes", "2667"]);
  assert.deepEqual(qr.svgArgs("-", "easier", "/d").slice(4), ["--level", "M", "--frame-bytes", "1500"]);
  assert.deepEqual(qr.textArgs("-", "print").slice(3), ["--level", "Q", "--frame-bytes", "1495"]);
  assert.deepEqual(qr.readArgs("/s/out"), ["qr", "--read", "--out", "/s/out"]);
  assert.throws(() => qr.svgArgs("-", "huge", "/d"));
});

test("qr: a message shows as the fewest codes the command line allows at level L", async () => {
  const f = await fixture(26000);
  const n = fs.statSync(f.env).size;
  const counts = {};
  for (const d of ["most", "easier", "print"]) {
    const r = await cli.run(qr.textArgs(f.env, d));
    assert.equal(r.code, 0, r.stderr);
    const got = qr.framesOf(r.stdout);
    assert.equal(got.kind, "message");
    counts[d] = got.count;
  }
  // Q3: count = ceil(n / F).
  assert.equal(counts.most, Math.ceil(n / 2667));
  assert.equal(counts.easier, Math.ceil(n / 1500));
  assert.equal(counts.print, Math.ceil(n / 1495));
  assert.ok(counts.most < counts.easier);
  // The SVG files come back in code order.
  const dir = path.join(f.dir, "svg");
  assert.equal((await cli.run(qr.svgArgs(f.env, "most", dir))).code, 0);
  const files = qr.codeFiles(fs.readdirSync(dir));
  assert.equal(files.length, counts.most);
  assert.deepEqual(
    files.map((x) => x.index),
    Array.from({ length: counts.most }, (_, i) => i + 1),
  );
  // Each code carries the white quiet border of 4 modules (spec 18).
  const svg = fs.readFileSync(path.join(dir, files[0].name), "utf8");
  assert.match(svg, /<rect width="(\d+)" height="\1" fill="#fff"\/>/);
  assert.doesNotMatch(svg.match(/<path d="([^"]+)"/)[1], /M[0-3] |M\d+ [0-3]h/);
});

test("qr: plain text is never shown, a message too large is refused in plain words", async () => {
  const plain = path.join(tmp, "plain.txt");
  fs.writeFileSync(plain, "hello, this is not sealed\n");
  const r = await cli.run(qr.textArgs(plain, "most"));
  assert.notEqual(r.code, 0);
  assert.match(qr.showError(r.error).title, /Only sealed messages and drop address cards/);
  const big = await fixture(40000);
  const b = await cli.run(qr.textArgs(big.env, "most"));
  assert.notEqual(b.code, 0);
  const e = qr.showError(b.error);
  assert.match(e.title, /too large for QR codes/);
  assert.match(e.detail, /USB stick/);
  // A receipt cannot be checked over QR codes (Q8): the note is found.
  const withReceipt = await fixture(200, { receipt: true });
  const w = await cli.run(qr.textArgs(withReceipt.env, "most"));
  assert.equal(w.code, 0);
  assert.ok(qr.hasReceiptNote(w.stderr));
  const noReceipt = await fixture(200);
  const without = await cli.run(qr.textArgs(noReceipt.env, "most"));
  assert.equal(without.code, 0);
  assert.ok(!qr.hasReceiptNote(without.stderr));
});

test("qr: scanned texts are sorted into codes, addresses and the rest", () => {
  const tag = "DD7NS43RUD6CSUVY";
  const c = qr.classify(`  ns1m/3/7/${tag.toLowerCase()}/aaaaaaaa\r\n`, isAddress);
  assert.deepEqual({ ...c, text: undefined }, { type: "frame", kind: "message", index: 3, count: 7, tag, text: undefined });
  assert.equal(c.text, `NS1M/3/7/${tag}/AAAAAAAA`);
  assert.equal(qr.classify(`NS1D/1/1/${tag}/AE`).kind, "descriptor");
  for (const bad of [`NS1M/0/7/${tag}/AA`, `NS1M/8/7/${tag}/AA`, `NS1M/01/7/${tag}/AA`, `NS1M/1/100/${tag}/AA`, `NS1M/1/7/${tag.slice(1)}/AA`, `NS1M/1/7/${tag}/`, `NS1M/1/7/${tag}/A1`, `NS1M/1/7/${tag}/A`]) {
    assert.equal(qr.classify(bad).type, "damaged", bad);
  }
  assert.equal(qr.classify("ns1:gy6s4zk543ffgavp6744smlcswm5bul6htuplkvsbrgrxhgjyxza@example.com", isAddress).type, "address");
  assert.equal(qr.classify("https://example.com/nightside/v1", isAddress).type, "address");
  assert.equal(qr.classify("buy milk", isAddress).type, "other");
  assert.equal(qr.classify("NS1X/1/1/AAAA/AA", isAddress).type, "other");
});

test("qr: the command line's progress is read, with the missing codes", () => {
  const p = qr.parseRead(
    [
      "nightside: message DD7NS43RUD6CSUVY: 1 of 12 codes read, missing 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12",
      "nightside: already read; message DD7NS43RUD6CSUVY: 10 of 12 codes read, missing 4, 9",
      "nightside: descriptor VMD7N3D3DMSZ525K: 3 of 4 codes read, missing 4",
      "nightside: the codes of message AAAAAAAAAAAAAAAA do not rebuild it: dropped every code of it; scan them again",
      "nightside: the input ended before every code of a set was read",
    ].join("\n"),
  );
  assert.deepEqual(p.sets, [
    { kind: "message", tag: "DD7NS43RUD6CSUVY", have: 10, count: 12, missing: [4, 9] },
    { kind: "descriptor", tag: "VMD7N3D3DMSZ525K", have: 3, count: 4, missing: [4] },
  ]);
  assert.deepEqual(p.dropped, [{ kind: "message", tag: "AAAAAAAAAAAAAAAA" }]);
  assert.equal(p.done, null);
  const d = qr.parseRead("nightside: read the descriptor VMD7N3D3DMSZ525K: 10313 bytes written to /x/od.bin\n");
  assert.deepEqual(d.done, { kind: "descriptor", tag: "VMD7N3D3DMSZ525K", size: 10313 });
  assert.equal(qr.progressLine({ kind: "message", have: 5, count: 7, missing: [3, 6] }), "5 of 7 codes of a sealed message read. Still missing: codes 3 and 6.");
  assert.equal(qr.progressLine({ kind: "descriptor", have: 3, count: 4, missing: [4] }), "3 of 4 codes of a drop address card read. Still missing: code 4.");
});

test("qr: codes drawn as pictures read back into the same message at every density", async () => {
  const jsQR = require("jsqr");
  const f = await fixture(9000);
  const original = fs.readFileSync(f.env);
  for (const d of ["most", "easier", "print"]) {
    const dir = path.join(f.dir, `svg-${d}`);
    assert.equal((await cli.run(qr.svgArgs(f.env, d, dir))).code, 0);
    const files = qr.codeFiles(fs.readdirSync(dir)).reverse(); // any order
    const reader = realReader();
    let last;
    for (const file of files) {
      const img = rasterize(fs.readFileSync(path.join(dir, file.name), "utf8"), 2);
      const r = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
      assert.ok(r && r.data, `${d}: code ${file.index} decodes`);
      last = await reader.add([r.data], isAddress);
    }
    assert.ok(last.result, `${d}: the set is complete`);
    assert.equal(last.result.kind, "message");
    assert.ok(Buffer.compare(last.result.bytes, original) === 0, `${d}: the same bytes`);
  }
});

test("qr: a missing code is named and nothing is written until it is read", async () => {
  const f = await fixture(12000);
  const r = await cli.run(qr.textArgs(f.env, "easier"));
  const frames = r.stdout.trim().split("\n");
  assert.ok(frames.length >= 5);
  const writes = [];
  let n = 0;
  const reader = qr.createReader({
    assemble: async (text) => {
      const out = path.join(f.dir, `out-${++n}`);
      const res = await cli.run(qr.readArgs(out), { stdin: text });
      writes.push(fs.existsSync(out));
      const bytes = fs.existsSync(out) ? fs.readFileSync(out) : null;
      return { stderr: res.stderr, bytes };
    },
  });
  const without3 = frames.filter((_, i) => i !== 2);
  let p = await reader.add(without3, isAddress);
  assert.equal(p.result, null);
  assert.equal(p.sets.length, 1);
  assert.deepEqual(p.sets[0].missing, [3]);
  assert.match(qr.progressLine(p.sets[0]), /Still missing: code 3\./);
  assert.ok(writes.every((w) => !w), "nothing written while a code is missing");
  // Repeats and other codes change nothing.
  p = await reader.add([frames[0], "hello", "NS1M/1/2/BAD"], isAddress);
  assert.equal(p.notes.repeats, 1);
  assert.equal(p.notes.other, 1);
  assert.equal(p.notes.damaged, 1);
  p = await reader.add([frames[2]], isAddress);
  assert.ok(p.result);
  assert.ok(Buffer.compare(p.result.bytes, fs.readFileSync(f.env)) === 0);
  assert.equal(writes[writes.length - 1], true);
  assert.equal(reader.size(), 0, "the set is dropped once rebuilt");
});

test("qr: a set that does not rebuild is dropped whole, then read again", async () => {
  const f = await fixture(6000);
  const frames = (await cli.run(qr.textArgs(f.env, "easier"))).stdout.trim().split("\n");
  // One character of code 2's data changed: still a well formed code, but the set fails its check.
  const at = frames[1].lastIndexOf("/") + 10;
  const broken = frames.map((t, i) => (i === 1 ? `${t.slice(0, at)}${t[at] === "A" ? "B" : "A"}${t.slice(at + 1)}` : t));
  const reader = realReader();
  const p = await reader.add(broken, isAddress);
  assert.equal(p.result, null);
  assert.equal(p.dropped.length, 1);
  assert.equal(p.sets.length, 0);
  const again = await reader.add(frames, isAddress);
  assert.ok(again.result);
});

test("qr: an address card reads back as a descriptor", async () => {
  const f = await fixture(100);
  const frames = (await cli.run(qr.textArgs(f.desc, "most"))).stdout.trim().split("\n");
  assert.equal(qr.framesOf(frames.join("\n")).kind, "descriptor");
  const p = await realReader().add(frames, isAddress);
  assert.equal(p.result.kind, "descriptor");
  assert.ok(Buffer.compare(p.result.bytes, fs.readFileSync(f.desc)) === 0);
});

test("qr: the envelope id is the command line's, and the opened message is stored like a fetched one", async () => {
  const att = path.join(tmp, "note.txt");
  fs.writeFileSync(att, "attached\n");
  const f = await fixture(300, { file: att });
  const named = path.join(f.dir, "named");
  fs.mkdirSync(named);
  const s = await cli.run(["seal", "--to", f.desc, "--out", named, "--message", "-", "--no-receipt"], { stdin: "x" });
  assert.equal(s.code, 0);
  const file = fs.readdirSync(named)[0];
  assert.equal(`${qr.envelopeId(fs.readFileSync(path.join(named, file)))}.nightside`, file);
  assert.throws(() => qr.envelopeId(Buffer.from("not cbor at all")));

  // Opened into the inbox's staging folder, then taken by the store (spec 19).
  const bytes = fs.readFileSync(f.env);
  const id = qr.envelopeId(bytes);
  const store = createDiskStore(path.join(tmp, "data"));
  store.ensureInbox("abcdef", "Tips");
  const dir = path.join(store.stagingDir("abcdef"), id);
  const r = await cli.run(["open", "-", "--out-dir", dir, "--key", f.key], { stdin: bytes });
  assert.equal(r.code, 0, r.stderr);
  const manifests = parseManifests(qr.asFetched(id, r.stdout));
  assert.ok(manifests.has(id));
  assert.equal(manifests.get(id).parts.length, 2);
  const added = await store.absorb("abcdef", manifests);
  assert.deepEqual(added, [id]);
  const m = await store.load("abcdef", id);
  assert.equal(m.body, f.text);
  assert.equal(m.attachments[0].name, "note.txt");
  assert.ok(store.storedIds("abcdef").has(id));

  // Another key opens nothing and writes nothing.
  const other = await cli.run(["init", "--dir", path.join(tmp, "other-key")]);
  assert.equal(other.code, 0);
  const no = path.join(tmp, "nothing-here");
  const bad = await cli.run(["open", "-", "--out-dir", no, "--key", path.join(tmp, "other-key", "key.cbor")], { stdin: bytes });
  assert.notEqual(bad.code, 0);
  assert.ok(!fs.existsSync(path.join(no, "part-1")));
});
