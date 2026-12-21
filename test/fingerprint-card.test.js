"use strict";

// Spec 12, fingerprint card. Run with: npm test

const test = require("node:test");
const assert = require("node:assert");

const chart = require("../renderer/starchart");
const qr = require("../renderer/qr");

const FP_A = "gy6s4zk543ffgavp6744smlcswm5bul6htuplkvsbrgrxhgjyxza";
const FP_B = "rr6gbckj44s6mx7eo5bwzfzaeykj4q43q2xi5fsqnzlib3wadfhq";

function flip(fp, bit) {
  const B32 = "abcdefghijklmnopqrstuvwxyz234567";
  const i = Math.floor(bit / 5);
  const v = B32.indexOf(fp[i]) ^ (1 << (4 - (bit % 5)));
  return fp.slice(0, i) + B32[v] + fp.slice(i + 1);
}

/** What a bit change did to the picture, from the drawn values only. */
function changed(a, b) {
  const pick = (c) => ({
    stars: c.stars.map((s) => [s.x, s.y, s.r, s.opacity]),
    lines: c.lines.map((l) => [l.x1, l.y1, l.x2, l.y2, l.w]),
    moon: [c.moon.x, c.moon.y, c.moon.shadow],
    sky: c.sky.map((s) => s.fill),
  });
  const x = pick(a);
  const y = pick(b);
  return Object.keys(x).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
}

test("star chart: deterministic, and every one-bit change of a fingerprint changes the drawing", () => {
  assert.equal(chart.toSvg(FP_A), chart.toSvg(FP_A));
  assert.notEqual(chart.toSvg(FP_A), chart.toSvg(FP_B));
  assert.equal(chart.chart(FP_A).version, "chart v1");
  const fps = [FP_A, FP_B, "a".repeat(52), "7".repeat(52)];
  const seed = require("node:crypto");
  for (let i = 0; i < 40; i++) fps.push([...seed.randomBytes(52)].map((b) => "abcdefghijklmnopqrstuvwxyz234567"[b & 31]).join(""));
  for (const fp of fps) {
    const base = chart.chart(fp);
    const svg = chart.toSvg(fp);
    for (let bit = 0; bit < 260; bit++) {
      const other = flip(fp, bit);
      const what = changed(base, chart.chart(other));
      assert.notEqual(chart.toSvg(other), svg, `bit ${bit} of ${fp}`);
      const expect = bit < 160 ? "stars" : bit < 224 ? "lines" : bit < 236 ? "moon" : "sky";
      assert.ok(what.includes(expect), `bit ${bit} of ${fp} should change the ${expect}, changed ${what.join(", ")}`);
    }
    // No two stars ever share a place.
    assert.equal(new Set(base.stars.map((s) => `${s.x},${s.y}`)).size, 16);
  }
  assert.throws(() => chart.chart("too short"), /52 characters/);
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
