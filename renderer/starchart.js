// Star chart, the visual fingerprint (docs/specs/12-fingerprint-card.md), chart v1.
//
// A deterministic night sky drawn from the 260 bits of an owner fingerprint
// (52 base32 characters). The drawing rule is written out in the spec, so
// another client can draw the same picture. In short:
//
//   bits   0 to 159  16 stars, 10 bits each: sector (4), ring (3), size (3)
//   bits 160 to 223  16 lines, 4 bits each: line i joins star i to another
//   bits 224 to 229  moon phase (6)
//   bits 230 to 235  moon position on the rim (6)
//   bits 236 to 259  sky: 8 rings of 3 bits, each a shade of the palette
//
// Loads in the renderer (window.NightsideStarChart) and in Node (require):
// the tests and the main process (Save star chart as SVG) use the same code.

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NightsideStarChart = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VERSION = "chart v1";
  const B32 = "abcdefghijklmnopqrstuvwxyz234567";
  const C = 50; // centre of the 100 by 100 view box
  const SKY = 48; // radius of the sky
  // Eight sky shades, from the Nightside navy towards its teal.
  const SHADES = ["#041820", "#06202b", "#082a36", "#0a3340", "#0b3d4a", "#0c4854", "#0d535e", "#0e5f69"];
  const STAR = "#fdeb9e";
  const LINE = "#7ae2cf";
  const MOON = "#fdeb9e";

  /** The 260 bits of a fingerprint, most significant bit of the first character first. */
  function bits(fp) {
    const s = String(fp || "").trim().toLowerCase();
    if (!/^[a-z2-7]{52}$/.test(s)) throw new Error("A fingerprint is 52 characters of base32.");
    const out = [];
    for (const ch of s) {
      const v = B32.indexOf(ch);
      for (let i = 4; i >= 0; i--) out.push((v >> i) & 1);
    }
    return out;
  }

  const round = (n) => Math.round(n * 100) / 100;

  function polar(angleDeg, dist) {
    const a = (angleDeg * Math.PI) / 180;
    return { x: round(C + dist * Math.sin(a)), y: round(C - dist * Math.cos(a)) };
  }

  /**
   * The picture as plain data: sky rings, lines, stars and the moon, in view
   * box units (0 to 100). Same input, same data.
   */
  function chart(fp) {
    const b = bits(fp);
    const read = (o, n) => {
      let v = 0;
      for (let i = 0; i < n; i++) v = (v << 1) | b[o + i];
      return v;
    };

    // Sky: ring j (0 outermost) has radius 48 - 6j and one of eight shades.
    const sky = [];
    for (let j = 0; j < 8; j++) sky.push({ r: SKY - 6 * j, fill: SHADES[read(236 + 3 * j, 3)] });

    // Stars. The angle step is a 256th of the circle, and star k always sits
    // on step 16 * sector + k, so no two stars ever share a place.
    const stars = [];
    for (let k = 0; k < 16; k++) {
      const sector = read(10 * k, 4);
      const ring = read(10 * k + 4, 3);
      const size = read(10 * k + 7, 3);
      const p = polar(((sector * 16 + k) * 360) / 256, 8 + ring * 5);
      stars.push({ x: p.x, y: p.y, r: round(0.8 + 0.3 * size), opacity: round(0.5 + size / 14), sector, ring, size });
    }

    // Lines. Group i joins star i to star (i + 1 + v) mod 16; v = 15 draws
    // none. A pair joined from both ends is drawn once, twice as wide, so
    // every group still changes the picture.
    const weight = new Map();
    for (let i = 0; i < 16; i++) {
      const v = read(160 + 4 * i, 4);
      if (v === 15) continue;
      const j = (i + 1 + v) % 16;
      const key = i < j ? `${i}-${j}` : `${j}-${i}`;
      weight.set(key, (weight.get(key) || 0) + 1);
    }
    const lines = [...weight.entries()]
      .map(([key, w]) => {
        const [a, c] = key.split("-").map(Number);
        return { a, b: c, x1: stars[a].x, y1: stars[a].y, x2: stars[c].x, y2: stars[c].y, w: w === 2 ? 0.8 : 0.35 };
      })
      .sort((p, q) => p.a - q.a || p.b - q.b);

    // Moon: on the rim, 64 places. 64 phases: a shadow disc slides across the
    // lit disc, from almost full (lit on the right) through new to almost
    // full again (lit on the left), so no two phases look alike.
    const phase = read(224, 6);
    const place = read(230, 6);
    const m = polar((place * 360) / 64, 41);
    const r = 5;
    const moon = { x: m.x, y: m.y, r, phase, place, shadow: round(((phase + 0.5) / 16 - 2) * r) };

    return { version: VERSION, sky, lines, stars, moon };
  }

  function shapes(fp, id) {
    const c = chart(fp);
    const clip = `nsc-${id || "m"}`;
    const out = [];
    out.push(["defs", {}, [["clipPath", { id: clip }, [["circle", { cx: c.moon.x, cy: c.moon.y, r: c.moon.r }]]]]]);
    for (const s of c.sky) out.push(["circle", { cx: C, cy: C, r: s.r, fill: s.fill }]);
    out.push(["circle", { cx: C, cy: C, r: SKY, fill: "none", stroke: LINE, "stroke-opacity": 0.35, "stroke-width": 0.6 }]);
    for (const l of c.lines) out.push(["line", { x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2, stroke: LINE, "stroke-width": l.w, "stroke-opacity": 0.6, "stroke-linecap": "round" }]);
    for (const s of c.stars) out.push(["circle", { cx: s.x, cy: s.y, r: s.r, fill: STAR, "fill-opacity": s.opacity }]);
    // The moon: a lit disc, a shadow disc slid across it, clipped to the moon.
    out.push(["circle", { cx: c.moon.x, cy: c.moon.y, r: c.moon.r, fill: MOON }]);
    out.push(["circle", { cx: round(c.moon.x + c.moon.shadow), cy: c.moon.y, r: c.moon.r, fill: SHADES[0], "clip-path": `url(#${clip})` }]);
    out.push(["circle", { cx: c.moon.x, cy: c.moon.y, r: c.moon.r, fill: "none", stroke: MOON, "stroke-opacity": 0.55, "stroke-width": 0.4 }]);
    return out;
  }

  const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

  function toXml(node) {
    const [tag, attrs, kids] = node;
    const a = Object.entries(attrs)
      .map(([k, v]) => ` ${k}="${esc(v)}"`)
      .join("");
    return kids && kids.length ? `<${tag}${a}>${kids.map(toXml).join("")}</${tag}>` : `<${tag}${a}/>`;
  }

  /** A standalone SVG file of the chart. */
  function toSvg(fp, size = 512) {
    const body = shapes(fp, "file").map(toXml).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}"><title>Nightside ${VERSION} ${String(fp).toLowerCase()}</title>${body}</svg>\n`;
  }

  let seq = 0;
  /** An SVG element for the page, built node by node (no markup strings). */
  function element(fp, size) {
    const NS = "http://www.w3.org/2000/svg";
    const build = ([tag, attrs, kids]) => {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      for (const kid of kids || []) n.append(build(kid));
      return n;
    };
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    if (size) {
      svg.setAttribute("width", String(size));
      svg.setAttribute("height", String(size));
    }
    svg.setAttribute("class", "star-chart");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Star chart of the fingerprint");
    seq += 1;
    for (const node of shapes(fp, `e${seq}`)) svg.append(build(node));
    return svg;
  }

  return { VERSION, bits, chart, toSvg, element };
});
