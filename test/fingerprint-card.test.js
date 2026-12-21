"use strict";

// Spec 12, fingerprint card. Run with: npm test

const test = require("node:test");
const assert = require("node:assert");

const mark = require("../renderer/printmark");
const qr = require("../renderer/qr");

const FP_A = "gy6s4zk543ffgavp6744smlcswm5bul6htuplkvsbrgrxhgjyxza";
const FP_B = "rr6gbckj44s6mx7eo5bwzfzaeykj4q43q2xi5fsqnzlib3wadfhq";

function flip(fp, bit) {
  const B32 = "abcdefghijklmnopqrstuvwxyz234567";
  const i = Math.floor(bit / 5);
  const v = B32.indexOf(fp[i]) ^ (1 << (4 - (bit % 5)));
  return fp.slice(0, i) + B32[v] + fp.slice(i + 1);
}

test("print mark: looks the same every time, reads back, and every one-bit change moves breaks", () => {
  assert.equal(mark.toSvg(FP_A), mark.toSvg(FP_A));
  assert.notEqual(mark.toSvg(FP_A), mark.toSvg(FP_B));
  assert.equal(mark.mark(FP_A).version, "print v1");
  assert.equal(mark.SECTORS.reduce((x, y) => x + y, 0), 58);
  const fps = [FP_A, FP_B, "a".repeat(52), "7".repeat(52)];
  const seed = require("node:crypto");
  for (let i = 0; i < 40; i++) fps.push([...seed.randomBytes(52)].map((b) => "abcdefghijklmnopqrstuvwxyz234567"[b & 31]).join(""));
  for (const fp of fps) {
    const base = mark.mark(fp);
    // A reader that found the breaks gets the fingerprint back.
    assert.equal(mark.decode(base.ridges.map((r) => r.breaks)), fp);
    for (let bit = 0; bit < 260; bit++) {
      const other = mark.mark(flip(fp, bit));
      const moved = base.values.filter((v, i) => v !== other.values[i]).length;
      // The bit itself and the checksum: always more than one break moves.
      assert.ok(moved >= 2, `bit ${bit} of ${fp} moved ${moved} breaks`);
    }
  }
  // One break read a slot off fails the checksum instead of giving a wrong key.
  const m = mark.mark(FP_A);
  const breaks = m.ridges.map((r) => r.breaks.slice());
  breaks[3][1] += 1.2;
  assert.equal(mark.decode(breaks), null);
  assert.throws(() => mark.mark("too short"), /52 characters/);
});

test("print mark: the lean comes from the key, spreads over all 8 choices, and never changes what is read", () => {
  const crypto = require("node:crypto");
  const seen = new Map();
  for (let i = 0; i < 4000; i++) {
    const fp = [...crypto.randomBytes(52)].map((b) => "abcdefghijklmnopqrstuvwxyz234567"[b & 31]).join("");
    const l = mark.lean(fp);
    assert.deepEqual(l, mark.lean(fp));
    const k = `${l.side}:${l.amount}`;
    seen.set(k, (seen.get(k) || 0) + 1);
    if (i < 50) assert.equal(mark.decode(mark.mark(fp).ridges.map((r) => r.breaks)), fp);
  }
  assert.equal(seen.size, 8);
  for (const n of seen.values()) assert.ok(n > 350 && n < 650, `uneven lean spread: ${[...seen]}`);
});

test("qr: the key address fits one code at level M and the encoder is deterministic", () => {
  const text = `ns1:${FP_A}@drop.example.com`;
  const a = qr.encode(text, "M");
  const b = qr.encode(text, "M");
  assert.deepEqual(a, b);
  assert.equal(a.level, "M");
  assert.ok(a.version <= 6, `version ${a.version}`);
  assert.equal(a.size, a.version * 4 + 17);
  assert.equal(a.modules.length, a.size * a.size);
  // Finder pattern corners are dark.
  assert.equal(a.modules[0], 1);
  assert.equal(a.modules[a.size - 1], 1);
  assert.match(qr.toSvg(a), /^<svg /);
});
