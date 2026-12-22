// The QR decoder process (docs/specs/19-qr-read.md, decision 3).
//
// A hidden window, sandboxed like every Chromium renderer (no file system, no
// process launch, no Node), with its own in-memory session that cancels every
// request except its three files, so it has no network either. It gets
// pixels or image bytes and gives back the texts of the codes it finds;
// nothing else crosses. Made when the reader opens, closed with it.

"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "..");
const HTML = path.join(ROOT, "renderer", "qr-decoder.html");
const FILES = [HTML, path.join(ROOT, "renderer", "qr-decoder.js"), path.join(ROOT, "node_modules", "jsqr", "dist", "jsQR.js")];
const JOB_MS = 30000;

/** deps: { BrowserWindow, session, ipcMain } from Electron. */
function createDecoder({ BrowserWindow, session, ipcMain }) {
  let win = null;
  let ready = null;
  let seq = 0;
  const jobs = new Map(); // id -> { resolve, timer }
  const allowed = new Set(FILES.map((f) => pathToFileURL(f).href));

  ipcMain.on("qr-decoder:done", (e, id, result) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    clearTimeout(job.timer);
    const texts = result && result.ok && Array.isArray(result.texts) ? result.texts.filter((t) => typeof t === "string").slice(0, 32) : [];
    job.resolve({ ok: Boolean(result && result.ok), texts, error: result && !result.ok ? String(result.error || "") : "" });
  });

  function ensure() {
    if (win && !win.isDestroyed()) return ready;
    // No "persist:" prefix: the session lives in memory only.
    const ses = session.fromPartition("nightside-qr-decoder");
    ses.webRequest.onBeforeRequest((d, cb) => {
      const url = String(d.url).split(/[?#]/)[0];
      cb({ cancel: !(allowed.has(url) || url.startsWith("blob:")) });
    });
    ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    win = new BrowserWindow({
      show: false,
      width: 320,
      height: 240,
      paintWhenInitiallyHidden: false,
      webPreferences: {
        preload: path.join(__dirname, "qr-decoder-preload.js"),
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: false,
        webgl: false,
        images: true,
        navigateOnDragDrop: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.on("render-process-gone", () => close());
    const w = win;
    ready = new Promise((resolve) => {
      w.webContents.once("did-finish-load", () => resolve(true));
      w.webContents.once("did-fail-load", () => resolve(false));
    });
    w.on("closed", () => {
      if (win === w) {
        win = null;
        ready = null;
      }
    });
    win.loadFile(HTML);
    return ready;
  }

  /** Decodes one job: { kind: "pixels", width, height, data } or { kind: "image", bytes, type }. */
  async function decode(job) {
    if (!(await ensure())) return { ok: false, texts: [], error: "the decoder did not start" };
    const id = ++seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        jobs.delete(id);
        resolve({ ok: false, texts: [], error: "the decoder took too long" });
        // A stuck decoder is replaced by a fresh one at the next job.
        close();
      }, JOB_MS);
      jobs.set(id, { resolve, timer });
      win.webContents.send("qr-decoder:job", { ...job, id });
    });
  }

  function close() {
    for (const [, job] of jobs) {
      clearTimeout(job.timer);
      job.resolve({ ok: false, texts: [], error: "the reader was closed" });
    }
    jobs.clear();
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
    ready = null;
  }

  return { decode, close, busy: () => jobs.size > 0, files: () => [...allowed] };
}

module.exports = { createDecoder, FILES };
