// Print mark, the visual fingerprint (docs/specs/12-fingerprint-card.md), print v1.
//
// A drawing that looks like a fingerprint and carries the 260 bits of an
// owner fingerprint (52 base32 characters), so it can be compared by eye and,
// later, read back by a camera. The rule is written out in the spec, so
// another client can draw and read the same picture. In short:
//
//   - 17 ridges, fixed shapes: 2 arches over the top, then 15 nested loops,
//     like the loop pattern of a real fingertip, leaning left or right by
//     one of four angles chosen from the fingerprint.
//   - The payload is the 260 fingerprint bits, then a CRC-16 of them, then
//     zero bits up to 290: 58 values of 5 bits.
//   - Each ridge is cut into a fixed number of sectors (58 in all, by length);
//     each sector has exactly one break, and the value (0 to 31) sets where in
//     the sector the break sits. Breaks are what real ridges have too, so the
//     mark keeps its fingerprint look.
//
// Loads in the renderer (window.NightsidePrintMark) and in Node (require):
// the tests and the main process (Save as SVG) use the same code.

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NightsidePrintMark = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VERSION = "print v1";
  const B32 = "abcdefghijklmnopqrstuvwxyz234567";
  const VALUES = 58; // breaks, 5 bits each
  const SLOTS = 32;
  const LEAD = 3; // solid ridge kept at each end
  const MARGIN = 2; // a break never sits this close to a sector edge
  const GAP = 2.5; // length of one break
  const STROKE = 1.5;
  const INK = "#fdeb9e";
  const PAPER = "#06202b";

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

  function fromBits(b) {
    let s = "";
    for (let i = 0; i < 260; i += 5) s += B32[(b[i] << 4) | (b[i + 1] << 3) | (b[i + 2] << 2) | (b[i + 3] << 1) | b[i + 4]];
    return s;
  }

  /** CRC-16/CCITT-FALSE of the bits, packed most significant bit first, padded with zeros. */
  function crc16(b) {
    let crc = 0xffff;
    for (let i = 0; i < b.length; i += 8) {
      let byte = 0;
      for (let k = 0; k < 8; k++) byte = (byte << 1) | (b[i + k] || 0);
      crc ^= byte << 8;
      for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  }

  function payload(fp) {
    const b = bits(fp);
    const c = crc16(b);
    for (let i = 15; i >= 0; i--) b.push((c >> i) & 1);
    while (b.length < VALUES * 5) b.push(0);
    const values = [];
    for (let i = 0; i < VALUES; i++) values.push((b[5 * i] << 4) | (b[5 * i + 1] << 3) | (b[5 * i + 2] << 2) | (b[5 * i + 3] << 1) | b[5 * i + 4]);
    return values;
  }

  /**
   * Which way the print leans and how far, from all 52 characters (FNV-1a):
   * bit 0 the side (0 leans right, 1 leans left), bits 1 and 2 the amount.
   */
  function lean(fp) {
    let h = 0x811c9dc5;
    for (const ch of String(fp).toLowerCase()) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return { side: h & 1 ? -1 : 1, amount: LEANS[(h >>> 1) & 3] };
  }

  // ---------- the fixed ridge shapes ----------

  const CX = 50;
  const CY = 51; // centre of the loop tops
  const OVAL = { cx: 50, cy: 53, a: 39, b: 43 }; // the finger's outline
  // The whole print leans, as a pressed finger does. Which way and how far
  // comes from the fingerprint (lean(), below), so two keys usually differ at
  // a glance; the lean carries no payload, and breaks are placed and read on
  // the upright ridges, so a reader decodes them whatever the lean.
  const LEANS = [6, 12, 18, 24]; // degrees
  const FIT = 0.9; // scale that keeps the most leaning print inside the box

  /** Lowest y of a leg at x, where it meets the oval. */
  function ovalBottom(x) {
    const t = (x - OVAL.cx) / OVAL.a;
    return OVAL.cy + OVAL.b * Math.sqrt(Math.max(0, 1 - t * t));
  }

  /** Points of one loop: left leg up, over the top, right leg down. */
  function loop(r, index) {
    const pts = [];
    const lean = 0.12; // legs drift inwards towards the tip, as a fingertip does
    const leftEnd = Math.min(ovalBottom(CX - r) - 2 - (index % 3), 93);
    const rightEnd = Math.min(ovalBottom(CX + r) - 6 - ((index * 2) % 5), 90); // the right side ends sooner
    const leg = (side, end) => {
      const out = [];
      const n = 60;
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const y = CY + (end - CY) * t;
        const x = CX + side * r * (1 - lean * t * t);
        out.push([x, y]);
      }
      return out;
    };
    pts.push(...leg(-1, leftEnd).reverse());
    const n = Math.max(24, Math.round(r * 6));
    for (let k = 1; k < n; k++) {
      const a = Math.PI + (Math.PI * k) / n;
      pts.push([CX + r * Math.cos(a), CY + r * Math.sin(a) * 1.08]);
    }
    pts.push(...leg(1, rightEnd));
    return pts;
  }

  /** Points of one arch over the top. */
  function arch(r, from, to) {
    const pts = [];
    const n = 120;
    for (let k = 0; k <= n; k++) {
      const a = from + ((to - from) * k) / n;
      pts.push([CX + r * Math.cos(a), CY + 1 + r * Math.sin(a) * 1.05]);
    }
    return pts;
  }

  function ridges() {
    const out = [];
    out.push(arch(39.0, Math.PI * 1.15, Math.PI * 1.88));
    out.push(arch(41.9, Math.PI * 1.24, Math.PI * 1.75));
    for (let i = 14; i >= 0; i--) out.push(loop(2.4 + i * 2.4, i));
    return out.map((pts) => {
      const len = [0];
      for (let k = 1; k < pts.length; k++) len.push(len[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
      return { pts, len, total: len[len.length - 1] };
    });
  }

  const RIDGES = ridges();

  /** How many sectors (breaks) each ridge carries: by length, 58 in all, at least one each. */
  const SECTORS = (() => {
    const usable = RIDGES.map((r) => r.total - 2 * LEAD);
    const sum = usable.reduce((a, b) => a + b, 0);
    const counts = usable.map((u) => Math.max(1, Math.floor((u / sum) * VALUES)));
    // Hand out what is left to the ridges with the longest sectors.
    while (counts.reduce((a, b) => a + b, 0) < VALUES) {
      let best = 0;
      for (let i = 1; i < counts.length; i++) if (usable[i] / counts[i] > usable[best] / counts[best]) best = i;
      counts[best] += 1;
    }
    return counts;
  })();

  /** Where along ridge i, sector k, value v the break starts (arc length). */
  function breakAt(i, k, v) {
    const S = (RIDGES[i].total - 2 * LEAD) / SECTORS[i];
    const step = (S - 2 * MARGIN - GAP) / (SLOTS - 1);
    return LEAD + k * S + MARGIN + v * step;
  }

  /** The value a break position stands for, or -1 when it is off the grid. */
  function valueAt(i, k, pos) {
    const S = (RIDGES[i].total - 2 * LEAD) / SECTORS[i];
    const step = (S - 2 * MARGIN - GAP) / (SLOTS - 1);
    const v = Math.round((pos - LEAD - k * S - MARGIN) / step);
    return v >= 0 && v < SLOTS ? v : -1;
  }

  function pointAt(r, s) {
    let k = 1;
    while (k < r.len.length - 1 && r.len[k] < s) k++;
    const a = r.pts[k - 1];
    const b = r.pts[k];
    const t = (s - r.len[k - 1]) / (r.len[k] - r.len[k - 1] || 1);
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }

  /** The polyline of ridge r between arc lengths s0 and s1. */
  function piece(r, s0, s1) {
    const out = [pointAt(r, s0)];
    for (let k = 0; k < r.pts.length; k++) if (r.len[k] > s0 && r.len[k] < s1) out.push(r.pts[k]);
    out.push(pointAt(r, s1));
    return out;
  }

  /**
   * The drawing model: per ridge, its breaks (arc length where each starts)
   * and the solid pieces between them, as polylines.
   */
  function mark(fp) {
    const values = payload(fp);
    const l = lean(fp);
    const a = (-l.side * l.amount * Math.PI) / 180;
    const cos = Math.cos(a) * FIT;
    const sin = Math.sin(a) * FIT;
    const tilt = ([x, y]) => [50 + (x - 50) * cos - (y - 52) * sin, 52 + (x - 50) * sin + (y - 52) * cos];
    let n = 0;
    const ridges = RIDGES.map((r, i) => {
      const breaks = [];
      for (let k = 0; k < SECTORS[i]; k++) breaks.push(breakAt(i, k, values[n++]));
      const pieces = [];
      let from = 0;
      for (const b of breaks) {
        pieces.push(piece(r, from, b).map(tilt));
        from = b + GAP;
      }
      pieces.push(piece(r, from, r.total).map(tilt));
      return { breaks, pieces };
    });
    // The core: a short ridge inside the innermost loop, as real prints have.
    // It carries nothing.
    const core = [[CX, CY + 2.2], [CX - 0.3, CY + 34]].map(tilt);
    return { version: VERSION, values, lean: l, ridges, core };
  }

  /**
   * Reads a fingerprint back from break positions (the arc length where each
   * break starts, per ridge, in drawing order), as a camera reader would after
   * finding the ridges. Returns the fingerprint, or null when the checksum
   * does not match.
   */
  function decode(breaksPerRidge) {
    const values = [];
    breaksPerRidge.forEach((breaks, i) => breaks.forEach((pos, k) => values.push(valueAt(i, k, pos))));
    if (values.length !== VALUES || values.includes(-1)) return null;
    const b = [];
    for (const v of values) for (let s = 4; s >= 0; s--) b.push((v >> s) & 1);
    const fpBits = b.slice(0, 260);
    let crc = 0;
    for (let i = 0; i < 16; i++) crc = (crc << 1) | b[260 + i];
    if (crc16(fpBits) !== crc) return null;
    return fromBits(fpBits);
  }

  const f = (x) => Math.round(x * 100) / 100;
  const d = (pts) => `M${pts.map(([x, y]) => `${f(x)} ${f(y)}`).join("L")}`;

  /** The SVG nodes, as [tag, attributes] pairs. */
  function shapes(fp, background) {
    const m = mark(fp);
    const out = [];
    if (background) out.push(["rect", { x: 0, y: 0, width: 100, height: 100, rx: 14, fill: PAPER }]);
    const paths = [];
    for (const r of m.ridges) for (const p of r.pieces) if (p.length > 1) paths.push(d(p));
    paths.push(d(m.core));
    out.push(["path", { d: paths.join(""), fill: "none", stroke: INK, "stroke-width": STROKE, "stroke-linecap": "round", "stroke-linejoin": "round" }]);
    return out;
  }

  const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

  /** A standalone SVG file of the mark, on its own dark ground. */
  function toSvg(fp, size = 512) {
    const body = shapes(fp, true)
      .map(([tag, attrs]) => `<${tag}${Object.entries(attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join("")}/>`)
      .join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}"><title>Nightside ${VERSION} ${String(fp).toLowerCase()}</title>${body}</svg>\n`;
  }

  /** An SVG element for the page, built node by node (no markup strings). */
  function element(fp, size) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    if (size) {
      svg.setAttribute("width", String(size));
      svg.setAttribute("height", String(size));
    }
    svg.setAttribute("class", "print-mark");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Visual fingerprint of the key");
    for (const [tag, attrs] of shapes(fp, false)) {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      svg.append(n);
    }
    return svg;
  }

  return { VERSION, bits, payload, crc16, lean, mark, decode, toSvg, element, SECTORS };
});
