// QR code encoder for the fingerprint card (docs/specs/12-fingerprint-card.md).
//
// A port of the Nightside project's own encoder (packages/carrier-qr,
// symbol.ts: Reed-Solomon over GF(256), the eight masks with the penalty
// scoring, format and version information, ISO/IEC 18004), with one byte
// segment instead of an alphanumeric one: a key address holds "@" and lower
// case letters, which the alphanumeric set does not have. Error correction
// coding, not cryptography. No third-party code.
//
// Loads in the renderer (window.NightsideQr) and in Node (require), so the
// tests use the same code.

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NightsideQr = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const LEVELS = { L: 0, M: 1, Q: 2, H: 3 };
  const FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };

  // Error correction codewords per block, and blocks, by level and version (table 9).
  const ECC_PER_BLOCK = [
    [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  ];
  const BLOCKS = [
    [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
  ];

  function rawDataModules(version) {
    let result = (16 * version + 128) * version + 64;
    if (version >= 2) {
      const align = Math.floor(version / 7) + 2;
      result -= (25 * align - 10) * align - 55;
      if (version >= 7) result -= 36;
    }
    return result;
  }

  const dataCodewords = (version, level) =>
    Math.floor(rawDataModules(version) / 8) - ECC_PER_BLOCK[LEVELS[level]][version] * BLOCKS[LEVELS[level]][version];

  // Byte mode: the character count takes 8 bits up to version 9, 16 above.
  const countBits = (version) => (version <= 9 ? 8 : 16);

  function gfMul(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }

  function rsDivisor(degree) {
    const result = new Uint8Array(degree);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < degree; j++) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < degree) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 0x02);
    }
    return result;
  }

  function rsRemainder(data, divisor) {
    const result = new Uint8Array(divisor.length);
    for (const b of data) {
      const factor = b ^ result[0];
      result.copyWithin(0, 1);
      result[result.length - 1] = 0;
      for (let i = 0; i < result.length; i++) result[i] ^= gfMul(divisor[i], factor);
    }
    return result;
  }

  function dataStream(bytes, version, level) {
    const capacity = dataCodewords(version, level) * 8;
    const bits = [];
    const push = (value, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    };
    push(0b0100, 4);
    push(bytes.length, countBits(version));
    for (const b of bytes) push(b, 8);
    const terminator = Math.min(capacity - bits.length, 4);
    for (let i = 0; i < terminator; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const out = new Uint8Array(capacity / 8);
    for (let i = 0; i < bits.length; i++) out[i >>> 3] |= bits[i] << (7 - (i & 7));
    for (let i = bits.length / 8, pad = 0; i < out.length; i++, pad ^= 1) out[i] = pad === 0 ? 0xec : 0x11;
    return out;
  }

  function interleave(data, version, level) {
    const numBlocks = BLOCKS[LEVELS[level]][version];
    const eccLen = ECC_PER_BLOCK[LEVELS[level]][version];
    const raw = Math.floor(rawDataModules(version) / 8);
    const shortBlocks = numBlocks - (raw % numBlocks);
    const shortLen = Math.floor(raw / numBlocks);
    const divisor = rsDivisor(eccLen);
    const blocks = [];
    let k = 0;
    for (let i = 0; i < numBlocks; i++) {
      const len = shortLen - eccLen + (i < shortBlocks ? 0 : 1);
      const dat = data.subarray(k, k + len);
      k += len;
      const ecc = rsRemainder(dat, divisor);
      const block = new Uint8Array(shortLen + 1);
      block.set(dat, 0);
      // A short block has a placeholder after its data, which is no codeword.
      block.set(ecc, shortLen + 1 - eccLen);
      blocks.push(block);
    }
    const result = new Uint8Array(raw);
    let n = 0;
    for (let i = 0; i <= shortLen; i++) {
      blocks.forEach((block, j) => {
        if (i !== shortLen - eccLen || j >= shortBlocks) result[n++] = block[i];
      });
    }
    return result;
  }

  function alignmentPositions(version) {
    if (version === 1) return [];
    const count = Math.floor(version / 7) + 2;
    const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
    const size = version * 4 + 17;
    const rest = [];
    for (let i = 1, pos = size - 7; i < count; i++, pos -= step) rest.unshift(pos);
    return [6, ...rest];
  }

  function makeGrid(size) {
    const modules = new Uint8Array(size * size);
    const isFunction = new Uint8Array(size * size);
    const g = { size, modules, isFunction };
    g.setFunction = (x, y, dark) => {
      modules[y * size + x] = dark ? 1 : 0;
      isFunction[y * size + x] = 1;
    };
    g.get = (x, y) => modules[y * size + x];
    return g;
  }

  function finder(g, cx, cy) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < g.size && y >= 0 && y < g.size) g.setFunction(x, y, dist !== 2 && dist !== 4);
      }
    }
  }

  function alignment(g, cx, cy) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) g.setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }

  function format(g, level, mask) {
    const data = (FORMAT_BITS[level] << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i) => ((bits >>> i) & 1) === 1;
    const size = g.size;
    for (let i = 0; i <= 5; i++) g.setFunction(8, i, bit(i));
    g.setFunction(8, 7, bit(6));
    g.setFunction(8, 8, bit(7));
    g.setFunction(7, 8, bit(8));
    for (let i = 9; i < 15; i++) g.setFunction(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) g.setFunction(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) g.setFunction(8, size - 15 + i, bit(i));
    g.setFunction(8, size - 8, true);
  }

  function versionInfo(g, version) {
    if (version < 7) return;
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = g.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      g.setFunction(a, b, dark);
      g.setFunction(b, a, dark);
    }
  }

  function functionPatterns(g, version, level) {
    const size = g.size;
    for (let i = 0; i < size; i++) {
      g.setFunction(6, i, i % 2 === 0);
      g.setFunction(i, 6, i % 2 === 0);
    }
    finder(g, 3, 3);
    finder(g, size - 4, 3);
    finder(g, 3, size - 4);
    const align = alignmentPositions(version);
    const last = align.length - 1;
    align.forEach((x, i) => {
      align.forEach((y, j) => {
        const corner = (i === 0 && (j === 0 || j === last)) || (i === last && j === 0);
        if (!corner) alignment(g, x, y);
      });
    });
    format(g, level, 0);
    versionInfo(g, version);
  }

  function placeCodewords(g, data) {
    const size = g.size;
    const total = data.length * 8;
    let i = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (g.isFunction[y * size + x] === 0 && i < total) {
            g.modules[y * size + x] = (data[i >>> 3] >>> (7 - (i & 7))) & 1;
            i++;
          }
        }
      }
    }
  }

  function applyMask(g, mask) {
    const size = g.size;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let flip;
        switch (mask) {
          case 0: flip = (x + y) % 2 === 0; break;
          case 1: flip = y % 2 === 0; break;
          case 2: flip = x % 3 === 0; break;
          case 3: flip = (x + y) % 3 === 0; break;
          case 4: flip = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
          case 5: flip = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: flip = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          default: flip = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        }
        const at = y * size + x;
        if (flip && g.isFunction[at] === 0) g.modules[at] ^= 1;
      }
    }
  }

  function finderRuns(size) {
    const history = [0, 0, 0, 0, 0, 0, 0];
    const add = (run) => {
      const r = history[0] === 0 ? run + size : run;
      history.pop();
      history.unshift(r);
    };
    const count = () => {
      const [h0, n, h2, h3, h4, h5, h6] = history;
      const core = n > 0 && h2 === n && h3 === n * 3 && h4 === n && h5 === n;
      return (core && h0 >= n * 4 && h6 >= n ? 1 : 0) + (core && h6 >= n * 4 && h0 >= n ? 1 : 0);
    };
    const terminate = (color, run) => {
      let r = run;
      if (color === 1) {
        add(r);
        r = 0;
      }
      add(r + size);
      return count();
    };
    return { add, count, terminate };
  }

  function penalty(g) {
    const size = g.size;
    let result = 0;
    for (let line = 0; line < 2; line++) {
      for (let a = 0; a < size; a++) {
        const f = finderRuns(size);
        let color = 0;
        let run = 0;
        for (let b = 0; b < size; b++) {
          const dark = line === 0 ? g.get(b, a) : g.get(a, b);
          if (dark === color) {
            run++;
            if (run === 5) result += 3;
            else if (run > 5) result += 1;
          } else {
            f.add(run);
            if (color === 0) result += f.count() * 40;
            color = dark;
            run = 1;
          }
        }
        result += f.terminate(color, run) * 40;
      }
    }
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = g.get(x, y);
        if (c === g.get(x + 1, y) && c === g.get(x, y + 1) && c === g.get(x + 1, y + 1)) result += 3;
      }
    }
    let dark = 0;
    for (const m of g.modules) dark += m;
    const total = size * size;
    const k = Math.max(Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1, 0);
    return result + k * 10;
  }

  function utf8(text) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(String(text));
    return Uint8Array.from(Buffer.from(String(text), "utf8"));
  }

  /**
   * Encodes text as one byte segment in the smallest version that holds it
   * at the level (M by default), with the mask of lowest penalty. Returns
   * { version, level, mask, size, modules } (modules row by row, 1 dark).
   */
  function encode(text, level = "M") {
    if (!(level in LEVELS)) throw new TypeError("level must be L, M, Q or H");
    const bytes = utf8(text);
    let version = 0;
    for (let v = 1; v <= 40; v++) {
      if (bytes.length < 1 << countBits(v) && 4 + countBits(v) + 8 * bytes.length <= dataCodewords(v, level) * 8) {
        version = v;
        break;
      }
    }
    if (version === 0) throw new RangeError("the text is longer than the largest QR code holds at this level");
    const codewords = interleave(dataStream(bytes, version, level), version, level);
    const size = version * 4 + 17;
    const g = makeGrid(size);
    functionPatterns(g, version, level);
    placeCodewords(g, codewords);
    let best = 0;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      applyMask(g, mask);
      format(g, level, mask);
      const score = penalty(g);
      if (score < bestScore) {
        bestScore = score;
        best = mask;
      }
      applyMask(g, mask);
    }
    applyMask(g, best);
    format(g, level, best);
    return { version, level, mask: best, size, modules: g.modules };
  }

  /** An SVG document of the code, dark on light, with the 4-module quiet zone. */
  function toSvg(sym, px = 6) {
    const q = 4;
    const n = sym.size + 2 * q;
    let d = "";
    for (let y = 0; y < sym.size; y++) {
      for (let x = 0; x < sym.size; x++) if (sym.modules[y * sym.size + x]) d += `M${x + q} ${y + q}h1v1h-1z`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * px}" height="${n * px}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#06202b"/></svg>`;
  }

  return { encode, toSvg };
});
