// The QR decoder (docs/specs/19-qr-read.md). Runs in its own hidden,
// sandboxed window with no file system or network access: it only turns
// pixels (a camera frame, or the bytes of an image the person chose) into
// the texts of the codes they show. Nothing is kept between jobs.

"use strict";

const MAX_SIDE = 2400; // larger images are scaled down before decoding
const MAX_CODES = 24; // codes looked for in one image

function canvasOf(w, h) {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  return { c, ctx };
}

function fit(w, h) {
  const s = Math.min(1, MAX_SIDE / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

async function drawImage(bytes, type) {
  if (type === "image/svg+xml") {
    // Drawn at its final size: an SVG with only a viewBox would be drawn
    // small first, then scaled up, which blurs a dense code.
    let text = new TextDecoder().decode(bytes);
    const vb = text.match(/<svg\b[^>]*\bviewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/);
    let w = 1600;
    let h = 1600;
    if (vb && !/<svg\b[^>]*\swidth=/.test(text)) {
      // Whole pixels for every module: a code drawn at a fractional scale reads badly.
      const k = Math.max(4, Math.round(1600 / Number(vb[1])));
      w = Math.round(Number(vb[1]) * k);
      h = Math.round(Number(vb[2]) * k);
      text = text.replace(/<svg\b/, `<svg width="${w}" height="${h}"`);
    }
    const url = URL.createObjectURL(new Blob([text], { type }));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const size = img.naturalWidth && img.naturalHeight ? { w: Math.min(img.naturalWidth, 4000), h: Math.min(img.naturalHeight, 4000) } : { w, h };
      const { c, ctx } = canvasOf(size.w, size.h);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, 0, 0, size.w, size.h);
      return { c, ctx };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const bmp = await createImageBitmap(new Blob([bytes], { type: type || "application/octet-stream" }));
  try {
    const size = fit(bmp.width, bmp.height);
    const { c, ctx } = canvasOf(size.w, size.h);
    ctx.drawImage(bmp, 0, 0, size.w, size.h);
    return { c, ctx };
  } finally {
    bmp.close();
  }
}

/** Paints a found code white, a little larger than its corners, so the next look finds another. */
function blank(ctx, loc) {
  const pts = [loc.topLeftCorner, loc.topRightCorner, loc.bottomRightCorner, loc.bottomLeftCorner];
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
  const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = cx + (p.x - cx) * 1.08;
    const y = cy + (p.y - cy) * 1.08;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
  ctx.fill();
}

/** Looks for codes in one part of the picture, painting each one found white so the next look finds another. */
function decodeRect(ctx, x, y, w, h, texts, inversion) {
  let found = 0;
  for (let i = 0; i < MAX_CODES && texts.length < MAX_CODES; i++) {
    const img = ctx.getImageData(x, y, w, h);
    const r = jsQR(img.data, img.width, img.height, { inversionAttempts: i === 0 ? inversion : "dontInvert" });
    if (!r || !r.location) break;
    if (r.data && !texts.includes(r.data)) texts.push(r.data);
    found++;
    const at = (p) => ({ x: p.x + x, y: p.y + y });
    const l = r.location;
    blank(ctx, { topLeftCorner: at(l.topLeftCorner), topRightCorner: at(l.topRightCorner), bottomRightCorner: at(l.bottomRightCorner), bottomLeftCorner: at(l.bottomLeftCorner) });
  }
  return found;
}

// Several codes in one picture (a printed page, a screenshot of a folder)
// confuse a whole-picture look, so the picture is also searched in parts.
const GRIDS = [
  [2, 1],
  [1, 2],
  [2, 2],
  [3, 2],
  [2, 3],
  [3, 3],
];
// A look that finds nothing in a dense picture is slow, so the search in parts has a time limit.
const GRID_MS = 4000;

function decodeCanvas(c, ctx) {
  const texts = [];
  decodeRect(ctx, 0, 0, c.width, c.height, texts, "attemptBoth");
  // One code found on the whole picture (a screenshot, an SVG file): done.
  if (texts.length || Math.max(c.width, c.height) < 500) return texts;
  const until = Date.now() + GRID_MS;
  for (const [cols, rows] of GRIDS) {
    if (Date.now() > until) break;
    const w = Math.ceil(c.width / cols);
    const h = Math.ceil(c.height / rows);
    const ox = Math.round(w * 0.02);
    const oy = Math.round(h * 0.02);
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        if (Date.now() > until) break;
        const x = Math.max(0, i * w - ox);
        const y = Math.max(0, j * h - oy);
        decodeRect(ctx, x, y, Math.min(c.width - x, w + 2 * ox), Math.min(c.height - y, h + 2 * oy), texts, "dontInvert");
      }
    }
  }
  return texts;
}

async function run(job) {
  if (job.kind === "pixels") {
    const data = new Uint8ClampedArray(job.data.buffer || job.data, job.data.byteOffset || 0, job.width * job.height * 4);
    // A camera frame: one code, read fast.
    const r = jsQR(data, job.width, job.height, { inversionAttempts: "dontInvert" });
    return r && r.data ? [r.data] : [];
  }
  const { c, ctx } = await drawImage(job.bytes, job.type);
  return decodeCanvas(c, ctx);
}

window.decoder.onJob(async (job) => {
  try {
    const texts = await run(job);
    window.decoder.done(job.id, { ok: true, texts });
  } catch (err) {
    window.decoder.done(job.id, { ok: false, error: String((err && err.message) || err) });
  }
});
