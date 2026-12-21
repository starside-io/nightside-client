"use strict";

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { app, BrowserWindow, ipcMain, shell, dialog, session, clipboard } = require("electron");
const config = require("./config");
const { createDiskStore } = require("./store");
const { createIndex, terms } = require("./search");
const inbox = require("./inbox");

app.setName("Nightside Client");
// For tests: keep the data somewhere else than the real store.
if (process.env.NIGHTSIDE_CLIENT_DATA) {
  app.setPath("userData", path.resolve(process.env.NIGHTSIDE_CLIENT_DATA));
  if (!process.env.NIGHTSIDE_CLIENT_CONFIG) {
    process.env.NIGHTSIDE_CLIENT_CONFIG = path.join(path.resolve(process.env.NIGHTSIDE_CLIENT_DATA), "config.json");
  }
}

const SMOKE = process.env.NIGHTSIDE_CLIENT_SMOKE === "1";
const DOCS_URL = "https://nightside-sand.vercel.app/docs/";
let win = null;
let cfg = null; // settings, version 2
let store = null;
const index = createIndex();
let summaries = null; // cache of store.list over every known inbox
const busyInboxes = new Set();
const picked = new Map(); // token -> path, for files picked in a dialog

// ---------- state ----------

function knownInboxIds() {
  const ids = new Set(cfg.inboxes.map((i) => i.id));
  for (const k of store.knownInboxes()) ids.add(k.id);
  return [...ids];
}

function allSummaries() {
  if (!summaries) {
    summaries = store.list(knownInboxIds());
    index.rebuild(summaries);
  }
  return summaries;
}

function invalidate() {
  summaries = null;
}

function updateBadge() {
  const unread = allSummaries().filter((s) => !s.read && !s.archived).length;
  app.setBadgeCount(unread);
}

function findInbox(id) {
  return cfg.inboxes.find((i) => i.id === id) || null;
}

function inboxRows() {
  const all = allSummaries();
  const count = (id) => all.filter((s) => s.inboxId === id && !s.read && !s.archived).length;
  const total = (id) => all.filter((s) => s.inboxId === id).length;
  const rows = cfg.inboxes.map((i) => ({ id: i.id, name: i.name, unread: count(i.id), total: total(i.id), removed: false }));
  for (const k of store.knownInboxes()) {
    if (!findInbox(k.id) && total(k.id) > 0) rows.push({ id: k.id, name: k.name, unread: count(k.id), total: total(k.id), removed: true });
  }
  return rows;
}

function publicState() {
  return {
    app: cfg.app,
    inboxes: cfg.inboxes,
    rows: inboxRows(),
    firstRun: cfg.inboxes.length === 0,
    version: app.getVersion(),
    paths: { store: store.root.inbox, config: config.configFile() },
  };
}

function boot() {
  const { config: loaded } = config.load();
  cfg = loaded;
  store = createDiskStore(app.getPath("userData"));
  store.ensure();
  // Messages from before multiple inboxes belong to the first one.
  if (cfg.inboxes[0]) store.migrateLegacy(cfg.inboxes[0].id, cfg.inboxes[0].name);
  for (const i of cfg.inboxes) store.ensureInbox(i.id, i.name);
}

// ---------- window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 820,
    minHeight: 520,
    title: "Nightside",
    backgroundColor: "#06202b",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.once("ready-to-show", () => {
    if (!SMOKE || process.env.NIGHTSIDE_CLIENT_SHOT) win.show();
  });
  if (SMOKE) win.webContents.on("console-message", (e) => console.log(`[renderer ${e.level}] ${e.message}`));
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
}

// ---------- helpers ----------

function guardInbox(fn) {
  return async (inboxId, ...rest) => {
    const ib = findInbox(String(inboxId));
    if (!ib) return { ok: false, error: { title: "This inbox no longer exists.", detail: "", raw: "" } };
    if (busyInboxes.has(ib.id)) return { ok: false, error: { title: "This inbox is busy.", detail: "Wait for the current check to finish.", raw: "" } };
    busyInboxes.add(ib.id);
    try {
      return await fn(ib, ...rest);
    } catch (err) {
      return { ok: false, error: { title: "Something went wrong.", detail: "", raw: err && err.message ? err.message : String(err) } };
    } finally {
      busyInboxes.delete(ib.id);
    }
  };
}

const SYNC_HINTS = [
  ["Library/Mobile Documents", "iCloud Drive"],
  ["Library/CloudStorage", "a cloud storage folder"],
  ["Dropbox", "Dropbox"],
  ["Google Drive", "Google Drive"],
  ["OneDrive", "OneDrive"],
  ["Box Sync", "Box"],
];

/** Where a picked key file lives, and whether that place syncs to a cloud. */
function describeKey(p) {
  const home = os.homedir();
  let synced = null;
  for (const [needle, name] of SYNC_HINTS) if (p.includes(`/${needle}`)) synced = name;
  if (!synced && (p.startsWith(path.join(home, "Desktop")) || p.startsWith(path.join(home, "Documents")))) {
    // Desktop and Documents sync when "Desktop & Documents Folders" is on in iCloud.
    synced = "maybe";
  }
  const st = fs.statSync(p, { throwIfNoEntry: false });
  return {
    path: p,
    name: path.basename(p),
    folder: path.dirname(p).replace(home, "~"),
    synced,
    openToOthers: Boolean(st && (st.mode & 0o077)),
  };
}

function openWithPreview(p) {
  return new Promise((resolve) => execFile("/usr/bin/open", ["-a", "Preview", p], (err) => resolve(!err)));
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle("state:get", () => publicState());

  ipcMain.handle("inbox:verify", async (_e, input, overrides) => {
    let ib;
    try {
      ib = config.validateInbox({ ...input, name: input && input.name ? input.name : "check" });
    } catch (err) {
      return { ok: false, error: { title: err.message, detail: "", raw: "" }, step: "form" };
    }
    // The wizard may pass a DNS server that is not saved yet.
    const doh = overrides && /^https:\/\//i.test(String(overrides.doh || "")) ? String(overrides.doh) : cfg.app.doh;
    return inbox.verifyInbox({ ...cfg.app, doh }, ib);
  });

  ipcMain.handle("inbox:save", async (_e, input) => {
    try {
      const { config: next, inbox: saved } = config.putInbox(cfg, input || {});
      const first = cfg.inboxes.length === 0;
      cfg = next;
      store.ensureInbox(saved.id, saved.name);
      if (first) store.migrateLegacy(saved.id, saved.name);
      invalidate();
      return { ok: true, inbox: saved, state: publicState() };
    } catch (err) {
      return { ok: false, error: { title: err.message, detail: "", raw: "" } };
    }
  });

  // The inbox that already reads this drop or folder, so the wizard can say so early.
  ipcMain.handle("inbox:duplicate", (_e, input) => {
    const src = input && input.source === "folder" ? "folder" : "drop";
    const dup = config.duplicateOf(cfg.inboxes, { id: String((input && input.id) || ""), source: src, dropUrl: String((input && input.dropUrl) || ""), folder: String((input && input.folder) || "") });
    return dup ? { id: dup.id, name: dup.name } : null;
  });

  ipcMain.handle("inbox:remove", async (_e, id, deleteMessages) => {
    const ib = findInbox(String(id));
    const known = store.knownInboxes().find((k) => k.id === String(id));
    if (!ib && !known) return { ok: false };
    if (busyInboxes.has(String(id))) return { ok: false, error: { title: "This inbox is busy.", detail: "", raw: "" } };
    if (ib) cfg = config.removeInbox(cfg, ib.id);
    if (deleteMessages === true) await store.deleteInbox(String(id));
    invalidate();
    updateBadge();
    return { ok: true, state: publicState() };
  });

  ipcMain.handle("app:setNetwork", (_e, input) => {
    try {
      cfg = config.setApp(cfg, { ...cfg.app, doh: input.doh, tor: { ...cfg.app.tor, proxy: input.torProxy } });
      return { ok: true, state: publicState() };
    } catch (err) {
      return { ok: false, error: { title: err.message, detail: "", raw: "" } };
    }
  });

  ipcMain.handle("pick:key", async () => {
    const dir = path.join(os.homedir(), ".nightside");
    const r = await dialog.showOpenDialog(win, {
      title: "Choose your key file",
      message: "Choose the key file for this drop. It is usually called key.cbor.",
      buttonLabel: "Use this key",
      properties: ["openFile", "showHiddenFiles"],
      defaultPath: fs.existsSync(dir) ? dir : os.homedir(),
    });
    return r.canceled || !r.filePaths[0] ? null : describeKey(r.filePaths[0]);
  });
  ipcMain.handle("pick:describeKey", (_e, p) => (p && path.isAbsolute(String(p)) ? describeKey(String(p)) : null));
  // Makes a picked key file readable by this account only (chmod 600), when
  // the person asks. Only for a file they own.
  ipcMain.handle("pick:protectKey", (_e, p) => {
    const file = String(p || "");
    if (!path.isAbsolute(file)) return { ok: false };
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.uid !== process.getuid()) return { ok: false };
    fs.chmodSync(file, 0o600);
    return { ok: true, info: describeKey(file) };
  });
  ipcMain.handle("pick:folder", async () => {
    const r = await dialog.showOpenDialog(win, { title: "Choose the folder senders write into", properties: ["openDirectory", "showHiddenFiles"] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  ipcMain.handle("pick:replyFiles", async () => {
    const r = await dialog.showOpenDialog(win, { title: "Attach files to the reply", properties: ["openFile", "multiSelections"] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      const token = crypto.randomUUID();
      picked.set(token, p);
      return { token, name: path.basename(p) };
    });
  });

  // scope: { inboxId (or null for all), filter, query }
  ipcMain.handle("messages:list", (_e, scope = {}) => {
    const all = allSummaries();
    const inboxId = scope.inboxId ? String(scope.inboxId) : null;
    const filter = ["inbox", "starred", "done", "archived", "all"].includes(scope.filter) ? scope.filter : "inbox";
    const hits = scope.query ? index.match(String(scope.query)) : null;
    const out = all.filter((s) => {
      if (inboxId && s.inboxId !== inboxId) return false;
      if (hits && !hits.has(`${s.inboxId}/${s.id}`)) return false;
      if (filter === "inbox") return !s.archived;
      if (filter === "starred") return s.starred;
      if (filter === "done") return s.done;
      if (filter === "archived") return s.archived;
      return true;
    });
    updateBadge();
    return {
      items: out.map(({ _text, ...s }) => s),
      terms: scope.query ? terms(String(scope.query)) : [],
      rows: inboxRows(),
    };
  });

  ipcMain.handle("messages:get", (_e, inboxId, id) => store.load(String(inboxId), String(id)));

  ipcMain.handle("messages:flags", (_e, refs, flags) => {
    const clean = {};
    for (const k of ["read", "starred", "done", "archived"]) if (typeof (flags || {})[k] === "boolean") clean[k] = flags[k];
    const out = [];
    for (const r of Array.isArray(refs) ? refs : []) {
      try {
        const f = store.setFlags(String(r.inboxId), String(r.id), clean);
        if (f) out.push({ inboxId: r.inboxId, id: r.id, ...f });
      } catch {
        // an id that is not a message
      }
    }
    invalidate();
    updateBadge();
    return { ok: true, updated: out, rows: inboxRows() };
  });

  // Checks one inbox, or every inbox one after another when inboxId is null.
  ipcMain.handle("messages:check", async (_e, inboxId) => {
    const ids = inboxId ? [String(inboxId)] : cfg.inboxes.map((i) => i.id);
    const results = [];
    for (const id of ids) {
      const r = await guardInbox((ib) => inbox.checkInbox(store, cfg.app, ib))(id);
      results.push({ inboxId: id, name: (findInbox(id) || {}).name || "", ...r });
      invalidate();
    }
    updateBadge();
    return { results, rows: inboxRows() };
  });

  ipcMain.handle("messages:waiting", (_e, inboxId) => guardInbox((ib) => inbox.listWaiting(store, cfg.app, ib))(inboxId));

  ipcMain.handle("messages:reply", (_e, inboxId, id, text, tokens) =>
    guardInbox(async (ib) => {
      const files = (Array.isArray(tokens) ? tokens : []).map((t) => picked.get(String(t))).filter(Boolean);
      const r = await inbox.sendReply(store, cfg.app, ib, String(id), String(text || ""), files);
      invalidate();
      return r;
    })(inboxId),
  );

  ipcMain.handle("files:image", (_e, inboxId, id, part) => store.imageDataUrl(String(inboxId), String(id), Number(part)));
  ipcMain.handle("files:text", (_e, inboxId, id, part) => store.textPreview(String(inboxId), String(id), Number(part)));
  ipcMain.handle("files:reveal", (_e, inboxId, id, part) => {
    const p = store.attachmentPath(String(inboxId), String(id), Number(part));
    if (!p) return false;
    shell.showItemInFolder(p);
    return true;
  });
  // Opens images and PDFs in Preview, which runs no scripts. Nothing else is
  // ever opened by the app: other files are shown in Finder.
  ipcMain.handle("files:open", async (_e, inboxId, id, part) => {
    const info = store.attachmentInfo(String(inboxId), String(id), Number(part));
    const p = store.attachmentPath(String(inboxId), String(id), Number(part));
    if (!info || !p) return false;
    if (!info.risky && (info.kind === "image" || info.kind === "pdf")) return openWithPreview(p);
    shell.showItemInFolder(p);
    return true;
  });

  ipcMain.handle("clipboard:write", (_e, text) => {
    clipboard.writeText(String(text || "").slice(0, 4096));
    return true;
  });
  ipcMain.handle("app:openDocs", () => shell.openExternal(DOCS_URL));
  ipcMain.handle("store:reveal", () => shell.openPath(store.root.inbox));
}

app.whenReady().then(() => {
  // No remote content: only the app's own files load, and no permission is granted.
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    cb({ cancel: !details.url.startsWith("file://") && !details.url.startsWith("devtools://") });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  boot();
  registerIpc();
  // The packaged app takes its icon from the bundle; in development, show
  // the Nightside icon in the dock instead of the Electron one.
  if (process.platform === "darwin" && !app.isPackaged) app.dock.setIcon(path.join(__dirname, "..", "build", "icon.png"));
  createWindow();
  if (SMOKE) {
    setTimeout(async () => {
      try {
        if (process.env.NIGHTSIDE_CLIENT_SHOT_JS) await win.webContents.executeJavaScript(process.env.NIGHTSIDE_CLIENT_SHOT_JS);
        await new Promise((r) => setTimeout(r, Number(process.env.NIGHTSIDE_CLIENT_SHOT_WAIT || 600)));
        const state = await win.webContents.executeJavaScript(
          `({ items: document.querySelectorAll('#list li').length, view: [...document.querySelectorAll('main.view')].filter(v => !v.hidden).map(v => v.id).join(','), error: document.getElementById('error').textContent })`,
        );
        console.log(`[smoke] ${JSON.stringify(state)}`);
        if (process.env.NIGHTSIDE_CLIENT_SHOT) {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.NIGHTSIDE_CLIENT_SHOT, img.toPNG());
        }
      } catch (err) {
        console.log(`[smoke] error ${err.message}`);
      }
      app.quit();
    }, Number(process.env.NIGHTSIDE_CLIENT_SMOKE_MS || 6000));
  }
});

app.on("web-contents-created", (_e, contents) => {
  contents.on("will-attach-webview", (e) => e.preventDefault());
});

app.on("window-all-closed", () => app.quit());
