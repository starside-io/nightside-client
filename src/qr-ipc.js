// QR codes in the app: show a sealed message or a drop's address card as
// codes (docs/specs/18-qr-show.md), and read codes back from images or the
// camera (docs/specs/19-qr-read.md).
//
// Every code file, rebuilt message and opened part goes through the scratch
// folder (a RAM disk with the encrypted store and in no-trace mode) and is
// removed when the viewer or the reader closes, on lock and on quit. Frames
// and camera images are kept in memory only.

"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const qr = require("./qr");
const { createDecoder } = require("./qr-decoder");

const IMAGE_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};
const MAX_IMAGE = 40 * 1024 * 1024;
const MAX_IMAGES = 120;

/**
 * deps: Electron pieces (ipcMain, dialog, shell, BrowserWindow, session,
 * systemPreferences, app) and the main process's own helpers (see main.js).
 */
function registerQrIpc(deps) {
  const { ipcMain, dialog, shell, systemPreferences, app, cli, open, safe, fail } = deps;
  const decoder = createDecoder(deps);
  const views = new Map(); // view id -> { src, scratch, codes: { density: [...] }, saved }
  let reading = null; // { reader, scratch, camera }
  let cameraAllowed = false;

  const isWin = process.platform === "win32";

  /** A scratch folder, or the error to show when the private one cannot be made. */
  async function scratch() {
    const bad = deps.noScratch();
    if (bad) return { bad };
    try {
      return { s: await deps.store().sentScratch() };
    } catch {
      return { bad: deps.noRamError() };
    }
  }

  /** The input of 'nightside qr' for a source: its path, or '-' with its bytes. */
  function inputOf(src) {
    return src.path ? { input: src.path, stdin: undefined } : { input: "-", stdin: src.bytes };
  }

  // ---------- showing (spec 18) ----------

  async function prepare(token, name) {
    const src = deps.sources.get(String(token));
    if (!src) return fail("This is no longer available.", "Open the sealed message again.");
    if (src.as === "key" || (!src.path && !src.bytes)) return fail("Only sealed messages and drop address cards can be shown as QR codes.");
    const { input, stdin } = inputOf(src);
    const runs = await Promise.all(["most", "easier", "print"].map((d) => cli.run(qr.textArgs(input, d), { stdin, timeoutMs: 60000 })));
    const bad = runs.find((r) => r.code !== 0);
    if (bad) return { ok: false, error: qr.showError(bad.error) };
    const f = runs.map((r) => qr.framesOf(r.stdout));
    const s = await scratch();
    if (s.bad) return s.bad;
    const id = crypto.randomUUID();
    views.set(id, { src, kind: f[0].kind, scratch: s.s, codes: {}, saved: null });
    return {
      ok: true,
      view: id,
      name: name || src.name || "",
      kind: f[0].kind,
      counts: { most: f[0].count, easier: f[1].count, print: f[2].count },
      receipt: qr.hasReceiptNote(runs[0].stderr),
    };
  }

  async function codes(viewId, density) {
    const v = views.get(String(viewId));
    if (!v) return fail("These codes were closed.", "Choose Show as QR codes again.");
    if (!["most", "easier"].includes(density)) return fail("Choose Most data or Easier to scan.");
    if (!v.codes[density]) {
      const dir = path.join(v.scratch.dir, density);
      const { input, stdin } = inputOf(v.src);
      const r = await cli.run(qr.svgArgs(input, density, dir), { stdin, timeoutMs: 120000 });
      if (r.code !== 0) return { ok: false, error: qr.showError(r.error) };
      const files = qr.codeFiles(await fsp.readdir(dir));
      const out = [];
      for (const f of files) out.push({ index: f.index, count: f.count, svg: await fsp.readFile(path.join(dir, f.name), "utf8") });
      v.codes[density] = out;
    }
    return { ok: true, density, codes: v.codes[density] };
  }

  /** Save for printing: level Q, written straight into a new folder the person picks the place of. */
  async function save(viewId) {
    const v = views.get(String(viewId));
    if (!v) return fail("These codes were closed.", "Choose Show as QR codes again.");
    const d = await dialog.showOpenDialog(deps.win(), {
      title: "Choose where to save the codes",
      message: "A new folder with one SVG file for each code is made there.",
      buttonLabel: "Save here",
      defaultPath: path.join(os.homedir(), "Desktop"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (d.canceled || !d.filePaths[0]) return { ok: false, cancelled: true };
    const base = v.kind === "descriptor" ? "Drop address card QR codes" : "Sealed message QR codes";
    let target = path.join(d.filePaths[0], base);
    for (let i = 2; fs.existsSync(target) && i < 100; i++) target = path.join(d.filePaths[0], `${base} ${i}`);
    const { input, stdin } = inputOf(v.src);
    const r = await cli.run(qr.svgArgs(input, "print", target), { stdin, timeoutMs: 120000 });
    if (r.code !== 0) return { ok: false, error: qr.showError(r.error) };
    const count = qr.codeFiles(fs.readdirSync(target)).length;
    v.saved = target;
    return { ok: true, folder: path.basename(target), count };
  }

  async function closeView(viewId) {
    const v = views.get(String(viewId));
    if (!v) return { ok: true };
    views.delete(String(viewId));
    try {
      await v.scratch.cleanup();
    } catch {
      // the RAM disk may be gone already
    }
    return { ok: true };
  }

  // "Share my drop as QR codes": the drop's own descriptor, checked against the inbox key.
  async function shareDrop(inboxId) {
    const ib = deps.findInbox(String(inboxId));
    if (!ib) return fail("This inbox no longer exists.");
    if (ib.source !== "drop") return fail("This inbox reads a folder, so it has no address card to share.", "Share your key address or your fingerprint drawing instead.");
    const key = await deps.keyFingerprint(ib.keyFile);
    if (!key.ok) return key;
    const r = await deps.lookup(ib.dropUrl);
    if (!r.ok) return { ok: false, error: { title: "Your drop's address card could not be fetched.", detail: `${r.error.title} ${r.error.detail || ""}`.trim(), raw: "" } };
    if (r.fingerprint !== key.fingerprint) return fail("The drop answered with another owner's key.", "Do not share this card. Check the drop's address under Settings, Inboxes.");
    return prepare(r.token, `Address card of ${ib.name}`);
  }

  // ---------- reading (spec 19) ----------

  async function startReading() {
    if (reading) return { ok: true };
    const s = await scratch();
    if (s.bad) return s.bad;
    const sc = s.s;
    let n = 0;
    const reader = qr.createReader({
      // The frames go on standard input; the file is written only once a set is whole.
      assemble: async (text) => {
        const out = path.join(sc.dir, `read-${++n}`);
        const r = await cli.run(qr.readArgs(out), { stdin: text, timeoutMs: 60000 });
        let bytes = null;
        if (r.code === 0 && fs.existsSync(out)) {
          bytes = await fsp.readFile(out);
          await fsp.rm(out, { force: true });
        }
        return { stderr: r.stderr, bytes };
      },
    });
    reading = { reader, scratch: sc };
    return { ok: true };
  }

  async function stopReading() {
    cameraAllowed = false;
    decoder.close();
    if (!reading) return { ok: true };
    const r = reading;
    reading = null;
    r.reader.clear();
    try {
      await r.scratch.cleanup();
    } catch {
      // gone with the RAM disk
    }
    return { ok: true };
  }

  const isAddress = (t) => {
    try {
      deps.parseAddress(t);
      return true;
    } catch {
      return false;
    }
  };

  /** Hands decoded texts to the reader, and opens what a complete set rebuilt. */
  async function take(texts, extra = {}) {
    if (!reading) return fail("The reader was closed.", "Choose Read QR codes again.");
    const p = await reading.reader.add(texts, isAddress);
    const out = {
      ok: true,
      sets: p.sets.map((s) => ({ ...s, line: qr.progressLine(s) })),
      dropped: p.dropped.length,
      damaged: p.notes.damaged,
      other: p.notes.other,
      addresses: p.addresses,
      ...extra,
    };
    if (p.result) out.done = p.result.kind === "descriptor" ? await rebuiltDescriptor(p.result.bytes) : await rebuiltMessage(p.result.bytes);
    return out;
  }

  /** Waits for other work on the inbox (a check), then holds it while fn runs. */
  async function withInbox(ib, fn) {
    const until = Date.now() + 180000;
    while (deps.busy.has(ib.id) && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
    if (deps.busy.has(ib.id)) return null;
    deps.busy.add(ib.id, "qr");
    try {
      return await fn();
    } finally {
      deps.busy.delete(ib.id);
    }
  }

  /**
   * A rebuilt message opens straight into the inbox whose key opens it, like
   * a fetched message. One already held (or burned) is not opened again (Q5).
   */
  async function rebuiltMessage(bytes) {
    const token = deps.newSource({ bytes, name: "Message read from QR codes" });
    let id;
    try {
      id = qr.envelopeId(bytes);
    } catch {
      return { kind: "message", token, opened: null, reason: "unreadable" };
    }
    const store = deps.store();
    const inboxes = deps.inboxes().filter((ib) => ib.keyFile && fs.existsSync(ib.keyFile));
    for (const ib of inboxes) {
      if (store.storedIds(ib.id).has(id)) return { kind: "message", token, already: { inboxId: ib.id, id, name: ib.name } };
    }
    const bad = deps.noScratch();
    if (bad) return { kind: "message", token, opened: null, reason: "scratch", error: bad.error };
    const tried = new Set();
    for (const ib of inboxes) {
      if (tried.has(ib.keyFile)) continue;
      tried.add(ib.keyFile);
      const r = await withInbox(ib, async () => {
        store.ensureInbox(ib.id, ib.name);
        const dir = path.join(store.stagingDir(ib.id), id);
        // A 'stored' marker: the message was taken before and burned since.
        if (fs.existsSync(path.join(dir, "stored"))) return { burned: true };
        await fsp.rm(dir, { recursive: true, force: true });
        const run = await cli.run(["open", "-", "--out-dir", dir, "--key", ib.keyFile], { stdin: bytes, timeoutMs: 120000 });
        if (run.code !== 0) {
          await fsp.rm(dir, { recursive: true, force: true });
          return { failed: run.error };
        }
        const added = await store.absorb(ib.id, deps.parseManifests(qr.asFetched(id, run.stdout)));
        return { added };
      });
      if (!r || r.failed) continue;
      if (r.burned) return { kind: "message", token, burned: { inboxId: ib.id, name: ib.name } };
      deps.changed();
      return { kind: "message", token, opened: { inboxId: ib.id, id, name: ib.name }, noTrace: deps.mode() === "memory" };
    }
    return { kind: "message", token, opened: null, reason: inboxes.length ? "no-key" : "no-inbox" };
  }

  /** A rebuilt address card: verified, then shown in the address lookup (spec 10). */
  async function rebuiltDescriptor(bytes) {
    const r = await cli.run(["inspect", "-", "--as", "descriptor"], { stdin: bytes, timeoutMs: 30000 });
    if (r.code !== 0) return { kind: "descriptor", error: { title: "These codes hold an address card that could not be read.", detail: "Ask the owner for a new one.", raw: r.error || "" } };
    const d = deps.parseDescriptorText(r.stdout);
    if (!d.fingerprint) return { kind: "descriptor", error: { title: "These codes hold an address card that could not be read.", detail: "", raw: "" } };
    if (!d.verified) return { kind: "descriptor", error: { title: "The signatures of this address card do not verify.", detail: "Someone may have changed it. Do not write to this drop.", raw: "" } };
    const http = d.carriers.find((c) => c.kind === "http" && c.addrs.length);
    const onion = d.carriers.find((c) => c.kind === "onion" && c.addrs.length);
    const address = (http || onion || { addrs: [""] }).addrs[0];
    const found = {
      ok: true,
      input: address,
      kind: "qr",
      address,
      descriptorUrl: null,
      fingerprint: d.fingerprint,
      verified: true,
      dns: null,
      fromQr: true,
      carriers: d.carriers,
      limits: d.limits,
      accepts: d.accepts,
      profiles: d.profiles,
      receipts: d.receipts,
    };
    found.contact = deps.contactMatch(found);
    found.token = deps.newSource({ bytes, as: "descriptor", name: "Address card read from QR codes" });
    return { kind: "descriptor", found };
  }

  // Pictures are read one batch after another, so the progress shown is always the latest.
  let queue = Promise.resolve();
  function readImages(paths) {
    const run = queue.then(() => readImagesNow(paths));
    queue = run.catch(() => {});
    return run;
  }

  /** Images from the file picker or dropped on the reader: read, decoded, forgotten. */
  async function readImagesNow(paths) {
    if (!reading) return fail("The reader was closed.", "Choose Read QR codes again.");
    const images = [];
    const texts = [];
    for (const p of paths.slice(0, MAX_IMAGES)) {
      const name = path.basename(p);
      const ext = path.extname(p).toLowerCase();
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (!st || !st.isFile()) {
        images.push({ name, codes: 0, problem: "This is not a file." });
        continue;
      }
      if (ext === ".heic" || ext === ".heif") {
        images.push({ name, codes: 0, problem: "Photos in HEIC format cannot be read here. Take a screenshot of the photo, or export it as JPEG, and add that." });
        continue;
      }
      if (!IMAGE_TYPES[ext]) {
        images.push({ name, codes: 0, problem: "This is not a picture. Add screenshots or photos of the codes (PNG, JPEG or SVG)." });
        continue;
      }
      if (st.size > MAX_IMAGE) {
        images.push({ name, codes: 0, problem: "This picture is too large. Take a smaller screenshot of the code." });
        continue;
      }
      let bytes = await fsp.readFile(p);
      const r = await decoder.decode({ kind: "image", bytes, type: IMAGE_TYPES[ext] });
      bytes.fill(0);
      bytes = null;
      if (!r.ok) images.push({ name, codes: 0, problem: "This picture could not be opened." });
      else images.push({ name, codes: r.texts.length, problem: r.texts.length ? "" : "No code was found in this picture. Take a sharper or closer picture of the code." });
      texts.push(...r.texts);
    }
    return take(texts, { images });
  }

  async function frame(f) {
    if (!reading) return fail("The reader was closed.");
    const w = Math.floor(Number(f && f.width));
    const h = Math.floor(Number(f && f.height));
    const data = f && f.data;
    if (!(w > 0 && h > 0 && w * h <= 4096 * 4096) || !data || data.length !== w * h * 4) return fail("This camera picture could not be read.");
    if (decoder.busy()) return { ok: true, busy: true, camera: true };
    const r = await decoder.decode({ kind: "pixels", width: w, height: h, data });
    if (!r.texts.length) return { ok: true, none: true, camera: true };
    return take(r.texts, { camera: true });
  }

  /** Asks for the camera once (macOS asks the person; the answer is remembered). */
  async function camera() {
    if (!reading) return fail("The reader was closed.");
    const where = isWin ? "Settings, Privacy and security, Camera" : "System Settings, Privacy and Security, Camera";
    const fake = app.commandLine.hasSwitch("use-fake-device-for-media-stream");
    if (!fake && (process.platform === "darwin" || isWin)) {
      let status = "granted";
      try {
        status = systemPreferences.getMediaAccessStatus("camera");
      } catch {
        status = "granted";
      }
      if (status === "denied" || status === "restricted") return fail("Nightside is not allowed to use the camera.", `Turn it on in ${where}, then choose Use camera again. Or add screenshots of the codes instead.`);
      if (status !== "granted" && process.platform === "darwin") {
        const ok = await systemPreferences.askForMediaAccess("camera");
        if (!ok) return fail("The camera was not allowed.", `You can allow it later in ${where}. Or add screenshots of the codes instead.`);
      }
    }
    cameraAllowed = true;
    return { ok: true };
  }

  /**
   * The window's permission rules: nothing, except the camera (video only,
   * never the microphone) while the reader is open and after the person
   * chose Use camera.
   */
  function permissions(ses, win) {
    const mine = (wc) => {
      const w = win();
      return Boolean(w && !w.isDestroyed() && wc === w.webContents);
    };
    ses.setPermissionRequestHandler((wc, perm, cb, details) => {
      const types = (details && details.mediaTypes) || [];
      cb(Boolean(perm === "media" && cameraAllowed && reading && mine(wc) && types.length > 0 && types.every((t) => t === "video")));
    });
    ses.setPermissionCheckHandler((wc, perm, _origin, details) => Boolean(perm === "media" && cameraAllowed && reading && (!wc || mine(wc)) && details && details.mediaType === "video"));
  }

  async function saveRebuilt(token) {
    const src = deps.sources.get(String(token));
    if (!src || !src.bytes) return fail("This is no longer available.", "Read the codes again.");
    const descriptor = src.as === "descriptor";
    const d = await dialog.showSaveDialog(deps.win(), {
      title: descriptor ? "Save the address card" : "Save the sealed message",
      defaultPath: path.join(os.homedir(), "Desktop", descriptor ? "Drop address card.cbor" : "Sealed message from QR codes.nightside"),
      buttonLabel: "Save",
    });
    if (d.canceled || !d.filePath) return { ok: false, cancelled: true };
    fs.writeFileSync(d.filePath, src.bytes, { mode: 0o600 });
    return { ok: true, file: path.basename(d.filePath) };
  }

  /** Everything QR goes: on lock and on quit. */
  async function closeAll() {
    for (const id of [...views.keys()]) await closeView(id);
    await stopReading();
  }

  ipcMain.handle("qr:prepare", open(safe((_e, token) => prepare(token))));
  ipcMain.handle("qr:share", open(safe((_e, inboxId) => shareDrop(inboxId))));
  ipcMain.handle("qr:codes", open(safe((_e, view, density) => codes(view, String(density)))));
  ipcMain.handle("qr:save", open(safe((_e, view) => save(view))));
  ipcMain.handle(
    "qr:reveal",
    open(
      safe((_e, view) => {
        const v = views.get(String(view));
        if (v && v.saved) shell.showItemInFolder(v.saved);
        return { ok: true };
      }),
    ),
  );
  ipcMain.handle("qr:close", (_e, view) => closeView(view));
  ipcMain.handle("qr:readStart", open(safe(() => startReading())));
  ipcMain.handle("qr:readStop", () => stopReading());
  ipcMain.handle(
    "qr:pickImages",
    open(
      safe(async () => {
        const r = await dialog.showOpenDialog(deps.win(), {
          title: "Add pictures of QR codes",
          buttonLabel: "Add",
          properties: ["openFile", "multiSelections"],
          filters: [{ name: "Pictures", extensions: [...Object.keys(IMAGE_TYPES).map((e) => e.slice(1)), "heic"] }],
        });
        if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
        return readImages(r.filePaths);
      }),
    ),
  );
  // Pictures dropped on the reader: the preload hands over their paths; the page never names one (F5).
  ipcMain.handle("qr:dropped", open(safe((_e, paths) => readImages((Array.isArray(paths) ? paths : []).map(String).filter((p) => path.isAbsolute(p))))));
  ipcMain.handle("qr:frame", open(safe((_e, f) => frame(f))));
  ipcMain.handle("qr:camera", open(safe(() => camera())));
  ipcMain.handle("qr:saveRebuilt", open(safe((_e, token) => saveRebuilt(token))));

  return { closeAll, permissions, decoder };
}

module.exports = { registerQrIpc, IMAGE_TYPES };
