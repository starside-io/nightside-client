"use strict";

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile, execFileSync } = require("node:child_process");
const { app, BrowserWindow, ipcMain, shell, dialog, session, clipboard, Menu, powerMonitor, systemPreferences, safeStorage, nativeImage, Notification } = require("electron");
const config = require("./config");
const { createDiskStore, createBlobStore, encryptStore, decryptStore, wipeStore, hasPlain } = require("./store");
const { openSealed, openMemory, hasSealed } = require("./sealed");
const { createVault, MIN_PASSPHRASE } = require("./vault");
const { createGate } = require("./lock");
const ramdisk = require("./ramdisk");
const cli = require("./cli");
const { createIndex, terms } = require("./search");
const inbox = require("./inbox");
const platform = require("./platform");
const netReq = require("./net");
const { createRouter, routedApp, torOn } = require("./route");
const lookups = require("./lookup");
const doh = require("./doh");
const { createContacts, keyAddressFingerprint } = require("./contacts");
const { checkHealth } = require("./health");
const inspector = require("./inspect");
const compose = require("./compose");
const { createSentBox } = require("./sent");
const safety = require("./safety");
const printMark = require("../renderer/printmark");
const { registerQrIpc } = require("./qr-ipc");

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
const DATA = app.getPath("userData");
const RAM_RECORD = path.join(DATA, "ramdisk.json");
const WIZARD_ARG = "--nightside-wizard";
let win = null;
let cfg = config.load().config; // settings, version 2
let store = null; // null while locked
const vault = createVault(path.join(DATA, "vault.bin"));
const gate = createGate(path.join(DATA, "unlock-attempts.json"));

// ---------- privacy (specs 05, 06, 07) ----------

/** The launch key (Option on macOS, Shift on Windows) held while the app opens (spec 07). */
function optionHeld() {
  return platform.launchKeyHeld();
}

// One no-trace session without changing the setting: Option at launch, or the
// test variable.
const sessionNoTrace = cfg.app.storage !== "memory" && (process.env.NIGHTSIDE_CLIENT_NO_TRACE === "1" || optionHeld());
// The backend of this session: disk, encrypted or memory.
let mode = cfg.app.storage === "memory" || sessionNoTrace ? "memory" : cfg.app.storage === "encrypted" ? "encrypted" : "disk";
let brokenVault = false;
if (mode === "encrypted" && !vault.exists()) {
  if (hasSealed(DATA)) brokenVault = true;
  else {
    cfg = config.setApp(cfg, { ...cfg.app, storage: "disk" });
    mode = "disk";
  }
}
// A RAM disk a crash left behind: the encrypted store takes it back (its
// files are sealed at the next check); every other mode detaches it.
let ram = ramdisk.leftover(RAM_RECORD, mode === "encrypted");
let ramError = null;
let locked = false;
let converting = null; // { what, done, total } while the store converts
let ackSupported = false;
// Tor (spec 09): which proxy answered, and how the last request through it went.
const router = createRouter();
// Contacts (spec 11): in the vault; in no-trace mode, changes last for the session.
const contacts = createContacts({ vault, sessionOnly: mode === "memory" });
// Inspector sources (spec 14): token -> { path } or { bytes } or { keyFile }, session memory only.
const sources = new Map();
// Sent box (spec 16): records in the store, receipt words in the vault (or in
// memory only, in no-trace mode).
const sentBox = createSentBox({ store: () => store, vault, sessionOnly: mode === "memory" });
// Lookups made in the composer (spec 15): token -> verified result, session memory only.
const composeLookups = new Map();
let lastAutoReceipts = 0;
// Last check per inbox and the last health result (spec 13), session memory only.
const lastChecks = new Map();
const healthTrouble = new Map();
// QR codes (specs 18 and 19): set up with the other IPC handlers.
let qrIpc = null;

const keychain = {
  encrypt: (buf) => safeStorage.encryptString(buf.toString("base64")),
  decrypt: (buf) => Buffer.from(safeStorage.decryptString(buf), "base64"),
};

// Whether the Keychain can wrap the vault key, asked once when the app is ready.
let keychainReady = false;

// Touch ID or Windows Hello can be asked: found out once when the app is ready.
let biometricOk = false;
// FileVault or BitLocker on, off, or unknown (null): Settings warns when off.
let diskEncrypted = null;

function touchIdAvailable() {
  return keychainReady && biometricOk;
}

/** A passphrase guards the app: the store is encrypted, or the lock is on. */
function isProtected() {
  return vault.exists() && (cfg.app.lock.enabled || cfg.app.storage === "encrypted");
}

async function ensureRam() {
  if (ram) return ram;
  try {
    ram = await ramdisk.create(RAM_RECORD);
    ramError = null;
  } catch (err) {
    ram = null;
    ramError = err && err.message ? err.message : String(err);
  }
  return ram;
}

async function dropRam() {
  if (!ram) return;
  const rec = ram;
  ram = null;
  await ramdisk.destroy(rec, RAM_RECORD);
}

function storeKey() {
  const k = vault.get("storeKey");
  return k ? Buffer.from(k, "base64") : null;
}

function progress(what) {
  return (done, total) => {
    converting = { what, done, total };
    if (win && !win.isDestroyed()) win.webContents.send("privacy:progress", converting);
  };
}

/** Opens the store of this session's mode. The vault is unlocked when needed. */
async function openStore() {
  try {
    if (mode === "disk") {
      if (hasSealed(DATA)) {
        // Turning encryption off did not finish: write the rest back first.
        const key = storeKey();
        if (!key) throw new Error("The key of the encrypted store is missing from the vault.");
        const blobs = openSealed(path.join(DATA, "inbox"), key);
        await decryptStore(DATA, blobs, progress("decrypt"));
        blobs.close();
        vault.remove("storeKey");
      }
      store = createDiskStore(DATA);
      store.ensure();
      // Messages from before multiple inboxes belong to the first one.
      if (cfg.inboxes[0]) store.migrateLegacy(cfg.inboxes[0].id, cfg.inboxes[0].name);
    } else if (mode === "encrypted") {
      await ensureRam();
      const key = storeKey();
      if (!key) throw new Error("The key of the encrypted store is missing from the vault.");
      const blobs = openSealed(path.join(DATA, "inbox"), key);
      key.fill(0);
      // Turning encryption on did not finish: seal the rest first.
      if (hasPlain(DATA)) await encryptStore(DATA, blobs, progress("encrypt"));
      store = createBlobStore({ kind: "encrypted", blobs, scratchRoot: ram ? ram.mount : null, dataDir: DATA });
      store.clearExports();
    } else {
      await ensureRam();
      store = createBlobStore({ kind: "memory", blobs: openMemory(), scratchRoot: ram ? ram.mount : null, dataDir: null });
    }
  } finally {
    converting = null;
  }
  for (const i of cfg.inboxes) store.ensureInbox(i.id, i.name);
  // Unread files on a RAM disk a crash left behind are stored now.
  if (store.kind === "encrypted" && ram) for (const i of cfg.inboxes) await store.absorb(i.id, new Map());
  invalidate();
}

async function closeStore() {
  if (store) {
    try {
      store.clearExports();
    } catch {
      // the RAM disk may be gone already
    }
    if (store.close) store.close();
  }
  store = null;
  summaries = null;
  index.rebuild([]);
  if (mode !== "disk") await dropRam();
}

/**
 * Without the app lock, an open vault (opened for contacts, spec 11) still
 * locks on sleep and screen lock (F3).
 */
function lockVaultOnly() {
  if (isProtected() || !vault.isUnlocked()) return;
  vault.lock();
  if (win && !win.isDestroyed()) win.webContents.send("vault:locked");
}

function whenIdle() {
  return new Promise((resolve) => {
    const tick = () => (busyInboxes.size === 0 && !converting ? resolve() : setTimeout(tick, 200));
    tick();
  });
}

/**
 * Locks the app (spec 06): the renderer is reloaded, so no message stays in its
 * page, the store closes (sealed or memory data drops out of this process, the
 * RAM disk with any open copies is detached), then the vault locks.
 */
async function lock() {
  if (locked || !isProtected() || converting) return false;
  locked = true;
  sources.clear();
  if (qrIpc) qrIpc.closeAll();
  composeLookups.clear();
  // Locking ends a no-trace session (spec 07), and its receipt words with it.
  if (mode === "memory") sentBox.clearMemory();
  app.setBadgeCount(0);
  updateMenu();
  if (win && !win.isDestroyed()) win.webContents.reload();
  await whenIdle();
  await closeStore();
  vault.lock();
  return true;
}

async function finishUnlock() {
  gate.succeed();
  try {
    await openStore();
  } catch (err) {
    await closeStore();
    vault.lock();
    return { ok: false, error: { title: "The messages could not be opened.", detail: "", raw: err && err.message ? err.message : String(err) } };
  }
  locked = false;
  updateMenu();
  return { ok: true };
}

const waitError = (ms) => ({
  ok: false,
  wait: ms,
  error: { title: "Too many wrong tries.", detail: `Wait ${Math.ceil(ms / 1000)} seconds, then try again.`, raw: "" },
});

/** Checks the passphrase against the vault, counting failures (spec 06, decision 1). */
async function tryPassphrase(fn) {
  const wait = gate.waitMs();
  if (wait > 0) return waitError(wait);
  try {
    await fn();
    gate.succeed();
    return null;
  } catch (err) {
    if (!/Wrong passphrase/.test(String(err && err.message))) return { ok: false, error: { title: err.message, detail: "", raw: "" } };
    const delay = gate.fail();
    return delay ? waitError(delay) : { ok: false, error: { title: "That passphrase is not right.", detail: "Check for typing mistakes and try again.", raw: "" } };
  }
}

function privacyState() {
  return {
    storage: cfg.app.storage,
    mode,
    sessionNoTrace,
    locked,
    protected: isProtected(),
    vault: vault.exists(),
    lock: cfg.app.lock,
    touchIdAvailable: touchIdAvailable(),
    biometric: biometricOk,
    touchIdReady: Boolean(cfg.app.lock.touchId && touchIdAvailable() && vault.exists() && vault.hasKeychain()),
    needsRam: mode !== "disk",
    ramdisk: Boolean(ram),
    canExport: mode === "disk" || Boolean(ram),
    pendingDecrypt: mode === "disk" && hasSealed(DATA),
    storedOnDisk: hasSealed(DATA) || hasPlain(DATA),
    brokenVault,
    ackSupported,
    minPassphrase: MIN_PASSPHRASE,
    wait: gate.waitMs(),
    diskEncrypted,
  };
}

let menuContext = { message: false };

function updateMenu() {
  const m = Menu.getApplicationMenu();
  const item = m && m.getMenuItemById("lock-now");
  if (item) item.enabled = isProtected() && !locked;
  const open = !locked && Boolean(store);
  for (const id of ["lookup", "contacts", "inspect-file", "read-qr", "tor", "compose", "sent"]) {
    const it = m && m.getMenuItemById(id);
    if (it) it.enabled = open;
  }
  const tor = m && m.getMenuItemById("tor");
  if (tor) tor.checked = torOn(cfg.app);
  const msg = m && m.getMenuItemById("inspect-message");
  if (msg) msg.enabled = open && menuContext.message;
}

const sendMenu = (action) => () => {
  if (win && !win.isDestroyed() && !locked) win.webContents.send("menu", action);
};

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      // macOS has the app menu; Windows puts the same in a File menu in the window.
      platform.isMac
        ? {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { id: "lock-now", label: "Lock Now", accelerator: "CmdOrCtrl+L", click: () => lock() },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          }
        : {
            label: "&File",
            submenu: [
              { id: "lock-now", label: "Lock Now", accelerator: "CmdOrCtrl+L", click: () => lock() },
              { type: "separator" },
              { role: "about", label: "About Nightside" },
              { type: "separator" },
              { role: "quit", label: "Exit" },
            ],
          },
      { role: "editMenu" },
      { role: "viewMenu" },
      {
        label: "Message",
        submenu: [
          { id: "compose", label: "New Message", accelerator: "CmdOrCtrl+N", click: sendMenu("compose") },
          { id: "sent", label: "Sent Messages", accelerator: "CmdOrCtrl+Shift+S", click: sendMenu("sent") },
          { type: "separator" },
          { id: "inspect-message", label: "Inspect Message", accelerator: "CmdOrCtrl+I", click: sendMenu("inspect-message") },
        ],
      },
      {
        label: "Tools",
        submenu: [
          { id: "lookup", label: "Look Up an Address...", accelerator: "CmdOrCtrl+Shift+L", click: sendMenu("lookup") },
          { id: "contacts", label: "Contacts", accelerator: "CmdOrCtrl+Shift+K", click: sendMenu("contacts") },
          { id: "inspect-file", label: "Inspect a File...", accelerator: "CmdOrCtrl+Shift+O", click: sendMenu("inspect-file") },
          { id: "read-qr", label: "Read QR Codes...", click: sendMenu("read-qr") },
          { type: "separator" },
          { id: "tor", label: "Route Through Tor", type: "checkbox", checked: torOn(cfg.app), click: (item) => setTor(item.checked) },
        ],
      },
      { role: "windowMenu" },
    ]),
  );
  updateMenu();
}

function relaunch(withWizard) {
  const args = process.argv.slice(1).filter((a) => a !== WIZARD_ARG);
  if (withWizard) args.push(WIZARD_ARG);
  app.relaunch({ args });
  setTimeout(() => app.quit(), 100);
}

/** The inbox as this session checks it: no-trace mode always leaves messages on the drop (spec 07, decision 3). */
function asChecked(ib) {
  return mode === "memory" ? { ...ib, afterRead: "keep", ackFailed: false } : ib;
}
const index = createIndex();
let summaries = null; // cache of store.list over every known inbox
// Inboxes doing something with the network, and what: "check", "list",
// "reply", "health" or "tor-test". Every change is sent to the window, so
// work that starts on its own (launch checks, auto checks, the Tor test) is
// visible and the person is never told "busy" without seeing why.
const busyInboxes = (() => {
  const m = new Map();
  const send = () => {
    if (win && !win.isDestroyed()) win.webContents.send("busy:changed", { inboxes: Object.fromEntries(m), tor: torOn(cfg.app) });
  };
  return {
    has: (id) => m.has(id),
    add: (id, why) => {
      m.set(id, why || "check");
      send();
    },
    delete: (id) => {
      m.delete(id);
      send();
    },
    get size() {
      return m.size;
    },
    snapshot: () => ({ inboxes: Object.fromEntries(m), tor: torOn(cfg.app) }),
  };
})();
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

let badgeIcon = null;
/** The unread count on the Dock icon (macOS) or as a dot over the taskbar button (Windows). */
function setBadge(unread) {
  if (platform.isWin) {
    if (!win || win.isDestroyed()) return;
    if (!badgeIcon) badgeIcon = nativeImage.createFromPath(path.join(__dirname, "..", "build", "badge.png"));
    win.setOverlayIcon(unread > 0 ? badgeIcon : null, unread > 0 ? `${unread} unread` : "");
    return;
  }
  app.setBadgeCount(unread);
}

function updateBadge() {
  setBadge(allSummaries().filter((s) => !s.read && !s.archived).length);
}

function findInbox(id) {
  return cfg.inboxes.find((i) => i.id === id) || null;
}

/** Whether the newest of the last check and the last health run found something wrong (spec 13). */
function trouble(id) {
  const c = lastChecks.get(id);
  const h = healthTrouble.get(id);
  if (c && h) return c.at > h.at ? !c.ok : h.problem;
  if (c) return !c.ok;
  return Boolean(h && h.problem);
}

function inboxRows() {
  const all = allSummaries();
  const count = (id) => all.filter((s) => s.inboxId === id && !s.read && !s.archived).length;
  const total = (id) => all.filter((s) => s.inboxId === id).length;
  const rows = cfg.inboxes.map((i) => ({ id: i.id, name: i.name, unread: count(i.id), total: total(i.id), removed: false, trouble: trouble(i.id) }));
  for (const k of store.knownInboxes()) {
    if (!findInbox(k.id) && total(k.id) > 0) rows.push({ id: k.id, name: k.name, unread: count(k.id), total: total(k.id), removed: true });
  }
  return rows;
}

function publicState() {
  const base = { version: app.getVersion(), privacy: privacyState(), startWizard: process.argv.includes(WIZARD_ARG), tor: torState(), platform: { names: platform.names, isWin: platform.isWin, isMac: platform.isMac } };
  if (locked || !store) return { ...base, locked: true, firstRun: cfg.inboxes.length === 0 };
  return {
    ...base,
    locked: false,
    app: cfg.app,
    inboxes: cfg.inboxes,
    rows: inboxRows(),
    firstRun: cfg.inboxes.length === 0,
    paths: { store: mode === "memory" ? "" : store.root.inbox, config: config.configFile() },
  };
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
    // macOS takes the icon from the app bundle; Windows shows this one in the taskbar.
    ...(platform.isMac ? {} : { icon: path.join(__dirname, "..", "build", "icon.png") }),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: mode !== "memory",
      // No-trace mode: an in-memory session (no "persist:" prefix), so no
      // cache, storage or cookies of the page reach the disk (spec 07).
      ...(mode === "memory" ? { partition: "nightside-no-trace" } : {}),
    },
  });
  harden(win.webContents.session);
  // The camera, only while the QR reader asks for it (spec 19).
  if (qrIpc) qrIpc.permissions(win.webContents.session, () => win);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.once("ready-to-show", () => {
    if (!SMOKE || process.env.NIGHTSIDE_CLIENT_SHOT) win.show();
  });
  if (SMOKE) win.webContents.on("console-message", (e) => console.log(`[renderer ${e.level}] ${e.message}`));
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
}

/** No remote content: only the app's own files load, and no permission is granted. */
function harden(ses) {
  ses.webRequest.onBeforeRequest((details, cb) => {
    cb({ cancel: !details.url.startsWith("file://") && !details.url.startsWith("devtools://") });
  });
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
}

// ---------- helpers ----------

const LOCKED = { ok: false, locked: true, error: { title: "Nightside is locked.", detail: "", raw: "" } };
const isClosed = () => locked || !store || Boolean(converting);
/** Wraps an IPC handler that touches messages: nothing answers while locked. */
const open = (fn, closed = LOCKED) => (...args) => (isClosed() ? closed : fn(...args));

function noRamError() {
  return {
    ok: false,
    error: {
      title: mode === "memory" ? "No-trace mode could not make its private scratch space." : "The private scratch space for encrypted messages could not be made.",
      detail: `So that nothing readable is written to ${platform.names.computer}, the app does not check without it. Quit the app and open it again to retry.`,
      raw: ramError || "",
    },
  };
}

// ---------- route (spec 09) ----------

function torState() {
  const r = router.state();
  return {
    on: torOn(cfg.app),
    custom: cfg.app.tor.proxy || "",
    proxy: r.proxy,
    reachable: r.reachable,
    checkedAt: r.checkedAt || null,
    error: r.error,
  };
}

function sendTor() {
  const m = Menu.getApplicationMenu();
  const item = m && m.getMenuItemById("tor");
  if (item) item.checked = torOn(cfg.app);
  if (win && !win.isDestroyed()) win.webContents.send("tor:changed", torState());
}

const torDownResult = () => ({ ok: false, torDown: true, error: { title: cli.TOR_DOWN_TITLE, detail: cli.TOR_DOWN_DETAIL, raw: "" } });
const torOfflineResult = () => ({ ok: false, torDown: true, torOffline: true, error: { title: cli.TOR_OFFLINE_TITLE, detail: cli.TOR_OFFLINE_DETAIL, raw: "" } });

/**
 * The settings for the next command line call, routed: { app, route }, or
 * { error } when Tor is on and no proxy answers (nothing is sent then).
 */
async function routing() {
  try {
    const r = await router.resolve(cfg.app);
    return { app: routedApp(cfg.app, r), route: r };
  } catch (err) {
    if (err.code !== "TOR_DOWN" && err.code !== "TOR_OFFLINE") throw err;
    sendTor();
    return { error: err.code === "TOR_OFFLINE" ? torOfflineResult() : torDownResult() };
  }
}

/** Lights or crosses out the onion mark after a request through Tor. */
function reportRoute(route, result) {
  if (!route || !route.tor) return;
  const title = result && result.error ? result.error.title : "";
  const failed = Boolean(result && !result.ok && (result.torDown || title === cli.TOR_DOWN_TITLE || /could not be reached|^Tor could not reach|^Tor is running but/.test(title)));
  router.report(!failed, title);
  sendTor();
}

function guardInbox(fn, why) {
  return async (inboxId, ...rest) => {
    if (isClosed()) return LOCKED;
    const ib = findInbox(String(inboxId));
    if (!ib) return { ok: false, error: { title: "This inbox no longer exists.", detail: "", raw: "" } };
    // A check waits its turn (up to 3 minutes) behind other work on the same
    // inbox, such as the Tor test at launch, instead of failing with "busy".
    if (why === "check") {
      const until = Date.now() + 180000;
      while (busyInboxes.has(ib.id) && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
    }
    if (busyInboxes.has(ib.id)) return { ok: false, busy: true, error: { title: "This inbox is busy.", detail: "Wait for the current check to finish.", raw: "" } };
    busyInboxes.add(ib.id, why);
    try {
      return await fn(ib, ...rest);
    } catch (err) {
      if (err && err.code === "TOR_DOWN") return torDownResult();
      if (err && err.code === "TOR_OFFLINE") return torOfflineResult();
      return { ok: false, error: { title: "Something went wrong.", detail: "", raw: err && err.message ? err.message : String(err) } };
    } finally {
      busyInboxes.delete(ib.id);
    }
  };
}

function describeKey(p) {
  const home = os.homedir();
  // iCloud, OneDrive, Dropbox and others; Desktop and Documents may sync too.
  const synced = platform.syncedFolder(p, home);
  const st = fs.statSync(p, { throwIfNoEntry: false });
  return {
    path: p,
    name: path.basename(p),
    folder: path.dirname(p).replace(home, "~"),
    synced,
    // Unix permission bits mean nothing on Windows: its user folders are private by default.
    openToOthers: Boolean(st && !platform.isWin && (st.mode & 0o077)),
  };
}

function openWithPreview(p) {
  return platform.openViewer(p, shell);
}

// ---------- phase 3 helpers (specs 09 to 14) ----------

const fail = (title, detail = "") => ({ ok: false, error: { title, detail, raw: "" } });

/** Wraps a handler so a thrown error comes back as a plain message. */
const safe = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    if (err && err.code === "TOR_DOWN") return torDownResult();
    if (err && err.code === "TOR_OFFLINE") return torOfflineResult();
    return fail(err && err.message ? err.message : String(err));
  }
};

const safeFileName = (s) => String(s || "Nightside").replace(/[/\\:*?"<>|]+/g, " ").trim().slice(0, 60) || "Nightside";

/** Turns Tor on or off (spec 09), from the menu or Settings, Network. */
function setTor(on) {
  try {
    cfg = config.setApp(cfg, { ...cfg.app, tor: { always: on, proxy: on ? cfg.app.tor.proxy : "" } });
  } catch (err) {
    if (win && !win.isDestroyed()) win.webContents.send("app:error", { title: err.message, detail: "", raw: "" });
  }
  router.reset();
  sendTor();
  if (torOn(cfg.app) && store && !locked) testTor(null);
  return { ok: true, tor: torState() };
}

/**
 * The Tor test (spec 09): find a proxy that answers the SOCKS greeting, then
 * ask the command line for a cheap request through it ('inbox --list' on the
 * selected inbox, or the first drop inbox).
 */
async function testTor(inboxId) {
  router.reset();
  const routed = await routing();
  if (routed.error) return torState();
  const pickable = (i) => i && i.source === "drop" && fs.existsSync(i.keyFile) && !busyInboxes.has(i.id);
  const chosen = findInbox(inboxId);
  const ib = pickable(chosen) ? chosen : cfg.inboxes.find(pickable);
  if (!ib || !store) {
    // No drop to ask: the proxy answering is the whole test.
    router.report(true, "");
    sendTor();
    return torState();
  }
  busyInboxes.add(ib.id, "tor-test");
  try {
    reportRoute(routed.route, await inbox.listWaiting(store, routed.app, ib));
  } finally {
    busyInboxes.delete(ib.id);
  }
  return torState();
}

function newSource(src) {
  const token = crypto.randomUUID();
  sources.set(token, src);
  if (sources.size > 50) sources.delete(sources.keys().next().value);
  return token;
}

/** Runs 'nightside inspect' on a source (spec 14) and sorts the output into tabs. */
async function runInspect(token, full) {
  const src = sources.get(token);
  const args = ["inspect", src.path || "-"];
  if (src.as) args.push("--as", src.as);
  if (full) args.push("--full");
  const r = await cli.run(args, { stdin: src.bytes, timeoutMs: 120000 });
  if (r.code !== 0) {
    return {
      ok: false,
      error: { title: "The inspector cannot read this file.", detail: "It is not a Nightside sealed message, armor block, descriptor, header, manifest or key file.", raw: r.error || "" },
    };
  }
  return { ok: true, token, name: src.name, tabs: inspector.tabsFor(r.stdout), canFull: true, full };
}

/**
 * Looks up an address (spec 10) through the route of spec 09. A verified
 * descriptor is kept in memory under a token, for the inspector.
 */
async function doLookup(address, dohOverride) {
  const routed = await routing();
  const route = routed.error ? { tor: true, proxy: null } : routed.route;
  const r = await lookups.lookup(address, {
    route,
    doh: dohOverride || cfg.app.doh,
    fetch: netReq.fetchBytes,
    inspect: (bytes) => cli.run(["inspect", "-", "--as", "descriptor"], { stdin: bytes, timeoutMs: 30000 }),
    insecureLoopback: process.env.NIGHTSIDE_CLIENT_INSECURE_LOOPBACK === "1",
    torDownTitle: cli.TOR_DOWN_TITLE,
  });
  if (route.tor && !routed.error) {
    const unreachable = !r.ok && (r.torDown || r.step === "fetch" || r.step === "dns");
    reportRoute(route, unreachable ? { ok: false, error: { title: "could not be reached" } } : { ok: true });
  }
  if (r.torDown && !r.torOffline) r.error.detail = cli.TOR_DOWN_DETAIL;
  if (r.ok) {
    r.token = newSource({ bytes: r.bytes, as: "descriptor", name: `Descriptor of ${r.address}` });
    delete r.bytes;
  }
  return r;
}

const publicContact = (c) => c && { id: c.id, name: c.name, address: c.address, fingerprint: c.fingerprint, notes: c.notes, addedAt: c.addedAt, lastUsedAt: c.lastUsedAt, history: c.history || [] };

function contactsState() {
  const readable = contacts.readable();
  return { readable, sessionOnly: contacts.sessionOnly, vault: vault.exists(), open: vault.isUnlocked(), list: readable ? contacts.list().map(publicContact) : [] };
}

/** Whether a looked-up address is a saved contact, and whether its key matches the pin. */
function contactMatch(r) {
  let m = contacts.check(r.input, r.fingerprint);
  if (m.status === "none") m = contacts.check(r.address, r.fingerprint);
  if (m.status === "match") contacts.touch(m.contact.id);
  return { status: m.status, contact: publicContact(m.contact) };
}

/** The fingerprint card of an inbox (spec 12): fingerprint and key address. */
async function shareInfo(ib) {
  const key = await inbox.keyFingerprint(ib.keyFile);
  if (!key.ok) return key;
  const out = { ok: true, name: ib.name, fingerprint: key.fingerprint, keyAddress: null, host: null, note: "" };
  if (ib.source === "folder") {
    out.note = "This inbox reads a folder, so it has no web address to share. The fingerprint drawing and the fingerprint text still let people check your key.";
    return out;
  }
  let addr;
  try {
    addr = lookups.parseAddress(ib.dropUrl);
  } catch {
    return out;
  }
  if (addr.kind === "url") out.host = new URL(addr.url).hostname.replace(/^\[|\]$/g, "");
  else if (addr.kind === "key") out.host = addr.host;
  else {
    // A name address: its DNS record says where the drop is.
    const routed = await routing();
    if (routed.error) {
      out.note = cli.TOR_DOWN_TITLE;
      return out;
    }
    try {
      const rec = await doh.lookupName(addr.address, cfg.app.doh, routed.route, netReq.fetchBytes);
      out.host = new URL(routed.route.tor && rec.o ? rec.o : rec.d || rec.o).hostname;
    } catch (err) {
      out.note = `The key address needs the drop's host, from the DNS record of ${addr.address}, and the lookup failed: ${err.message}`;
      return out;
    }
  }
  if (out.host) out.keyAddress = `ns1:${key.fingerprint}@${out.host.toLowerCase()}`;
  return out;
}

// ---------- sending (specs 15, 16, 17) ----------

const SEND_BUSY = "sent"; // the busy key of sending and receipt checks

/** A command line error about sending, in plain words, with what to do next. */
function sendError(raw) {
  const r = String(raw || "");
  if (/\b403\b|forbidden/i.test(r)) {
    return { title: "This drop only takes messages from its own web page.", detail: "Open the drop's web page in a browser and write to it there.", raw: r };
  }
  if (/fingerprint/i.test(r) && /differ|does not match|not the|mismatch|expected/i.test(r)) {
    return {
      title: "The drop's key is not the one you expected, so nothing was sent.",
      detail: "Someone may be pretending to be the owner, or the owner set up a new key. Check with them another way before you write.",
      raw: r,
    };
  }
  if (/several types|pass --type/i.test(r)) return { title: "Choose what kind of message this is.", detail: "Open More options and pick one.", raw: r };
  if (/several profiles|pass --profile/i.test(r)) return { title: "Choose how the drop should keep this message.", detail: "Open More options and pick one.", raw: r };
  if (/larger than|too large|limits\.message|exceeds/i.test(r)) return { title: "This message is too large for this drop.", detail: "Remove a file or send it in several messages.", raw: r };
  if (/upload is pending|pending upload/i.test(r)) return { title: "An earlier message to this drop is still waiting to be sent.", detail: "Open Sent and resume it, or stop it, then send this one.", raw: r };
  return cli.friendly(r);
}

/** The sent record as the window sees it: everything but the words, which are never in it. */
function publicSent(rec) {
  if (!rec) return null;
  const has = sentBox.hasWords(rec.id);
  const stop = compose.stopReason(rec);
  return {
    ...rec,
    words: rec.receipts ? (has === true ? "here" : has === null ? "locked" : "lost") : "none",
    expired: stop === "expired",
  };
}

/** The ten words are kept for this record; tells where. */
function keepWordsFor(rec, words) {
  if (!words) return "none";
  rec.receipts = true;
  rec.wordsWhere = sentBox.keepWords(rec.id, words);
  return rec.wordsWhere;
}

/** Whether a looked-up address matches a saved contact, without marking it used. */
function pinFor(lk) {
  let m = contacts.check(lk.input, lk.fingerprint);
  if (m.status === "none") m = contacts.check(lk.address, lk.fingerprint);
  return m;
}

/** The longest time a profile that takes replies keeps a message: how long receipts can be asked. */
function receiptTtl(lk, profile) {
  const ps = (lk.profiles || []).filter((p) => p.replies && (!profile || p.name === profile));
  return ps.reduce((n, p) => Math.max(n, p.ttl || 0), 0) || null;
}

/**
 * Checks what a send needs before anything is sealed: the lookup, the type
 * and profile, the pin of a saved contact, the vault for the words, and the
 * files. Returns { ok: true, plan } or a failure for the window.
 */
function planSend(input) {
  const i = input || {};
  const lk = composeLookups.get(String(i.token || ""));
  if (!lk) return fail("Check the address again.", "The app looks the address up again before sending.");
  const accepts = lk.accepts || [];
  const profiles = (lk.profiles || []).map((p) => p.name);
  const type = accepts.length === 1 ? "" : String(i.type || "");
  const profile = profiles.length === 1 ? "" : String(i.profile || "");
  if (accepts.length > 1 && !accepts.includes(type)) return { ...fail("Choose what kind of message this is.", "This drop takes more than one kind. Pick one under More options."), choose: "type" };
  if (profiles.length > 1 && !profiles.includes(profile)) return { ...fail("Choose how the drop should keep this message.", "This drop offers more than one way. Pick one under More options."), choose: "profile" };
  const chosen = profile || profiles[0] || "";
  const givesWords = Boolean((lk.profiles || []).find((p) => p.name === chosen && p.replies));
  // The contacts are compared before sending (spec 11): a closed vault is opened first.
  if (vault.exists() && !vault.isUnlocked()) return { ok: false, needVault: "unlock", givesWords };
  if (givesWords) {
    const need = sentBox.vaultNeed();
    if (need) return { ok: false, needVault: need, givesWords };
  }
  const m = pinFor(lk);
  if (m.status === "changed") {
    return fail(
      `The key for ${m.contact.name} changed since you saved it, so nothing was sent.`,
      "This happens when the owner sets up a new key, or when someone is pretending to be them. Look the address up to compare the keys before you write.",
    );
  }
  // The fingerprint is always passed: the saved pin, else the one just looked up (decision 1).
  const fingerprint = m.status === "match" ? m.contact.fingerprint : lk.fingerprint;
  const files = [];
  for (const t of Array.isArray(i.files) ? i.files : []) {
    const p = picked.get(String(t));
    const st = p ? fs.statSync(p, { throwIfNoEntry: false }) : null;
    if (!st || !st.isFile()) return fail("A file you attached is no longer there.", "Remove it and attach it again.");
    files.push({ path: p, name: path.basename(p), size: st.size });
  }
  const text = String(i.text || "");
  if (!text.trim() && !files.length) return fail("The message is empty.", "Write something or attach a file.");
  const total = Buffer.byteLength(text) + files.reduce((n, f) => n + f.size, 0);
  if (lk.limits && lk.limits.message && total > lk.limits.message) return fail("This message is too large for this drop.", "Remove a file or send it in several messages.");
  return {
    ok: true,
    plan: { lk, type, profile, chosen, givesWords, fingerprint, contact: m.status === "match" ? m.contact : null, files, text, from: String(i.from || "").slice(0, 2000), total },
  };
}

/** A new sent record from a plan (the kept copy follows "Keep a copy of what I send"). */
function newRecord(plan, kind, extra) {
  const keep = cfg.app.sent.keepCopy !== false;
  const sentAt = new Date().toISOString();
  const ttl = receiptTtl(plan.lk, plan.chosen);
  return {
    id: sentBox.newId(),
    kind,
    to: plan.lk.address,
    toName: plan.contact ? plan.contact.name : "",
    contactId: plan.contact ? plan.contact.id : "",
    fingerprint: plan.fingerprint,
    type: plan.type || (plan.lk.accepts || [])[0] || "",
    profile: plan.chosen,
    keptCopy: keep,
    text: keep ? plan.text : null,
    firstLine: keep ? compose.firstLine(plan.text) || (plan.files[0] ? plan.files[0].name : "") : "",
    from: keep ? plan.from : "",
    files: plan.files.map((f, n) => ({ name: f.name, size: f.size, kept: keep ? `file-${n + 1}` : null })),
    sentAt,
    expiresAt: compose.expiry(sentAt, ttl),
    receipts: false,
    wordsWhere: "none",
    status: "sent",
    envelopeId: null,
    committed: "",
    pendingId: null,
    tor: false,
    lastCheckAt: null,
    lastCheckError: "",
    reply: null,
    badReply: false,
    badReplySeen: false,
    ...extra,
  };
}

/** Writes the record and the kept copies of its files into the store. */
function saveRecord(rec, plan) {
  if (rec.keptCopy) {
    plan.files.forEach((f, n) => {
      try {
        store.sentPut(rec.id, `file-${n + 1}`, fs.readFileSync(f.path));
      } catch {
        rec.files[n].kept = null;
      }
    });
  }
  sentBox.put(rec);
}

function notifySent() {
  if (win && !win.isDestroyed()) win.webContents.send("sent:changed");
}

/**
 * Asks the drop about sent messages (spec 17): 'nightside receipt' with the
 * words on standard input, never as arguments, through the route the message
 * was sent with. A verified reply is stored with the message. Returns
 * { ok, checked, replies, skipped }.
 */
async function checkReceipts(ids, auto) {
  if (busyInboxes.has(SEND_BUSY)) return { ok: false, busy: true, error: { title: "Already checking.", detail: "", raw: "" } };
  if (mode !== "disk" && !ram) return noRamError();
  const all = sentBox.list();
  const want = ids ? all.filter((r) => ids.includes(r.id)) : all;
  const todo = want.filter((r) => !compose.stopReason(r) && sentBox.words(r.id));
  if (!todo.length) return { ok: true, checked: 0, replies: 0, skipped: want.length };
  const routed = await routing();
  if (routed.error) return routed.error;
  busyInboxes.add(SEND_BUSY, "receipt");
  let replies = 0;
  let checked = 0;
  let lastError = null;
  try {
    for (const rec of todo) {
      if (isClosed()) break;
      // Asked the way it was sent (decision 2 of 09): a message sent through
      // Tor is never asked about directly.
      if (rec.tor && !routed.route.tor) {
        rec.lastCheckError = "Sent through Tor, so it is only checked through Tor. Turn Tor on to check it.";
        sentBox.put(rec);
        continue;
      }
      const words = sentBox.words(rec.id);
      const scratch = await store.sentScratch();
      try {
        const a = await compose.askReceipt({
          run: cli.run,
          at: rec.to,
          fingerprint: rec.fingerprint,
          words,
          outDir: scratch.dir,
          route: cli.routeArgs(routed.app, { via: "auto" }),
          test: cli.testArgs(rec.to, routed.app),
          errorLine: cli.errorLine,
        });
        checked++;
        rec.lastCheckAt = new Date().toISOString();
        if (!a.ok) {
          if (a.badReply) {
            if (!rec.badReply) rec.badReplySeen = false;
            rec.badReply = true;
            rec.lastCheckError = "";
          } else {
            const f = sendError(a.error);
            rec.lastCheckError = f.title;
            lastError = f;
          }
          reportRoute(routed.route, { ok: false, error: cli.friendly(a.error) });
        } else {
          rec.lastCheckError = "";
          if (a.status === "held" || a.status === "acknowledged") rec.status = a.status;
          else if (a.status === "nothing known" && rec.status !== "held" && rec.status !== "acknowledged") rec.status = "unknown";
          if (a.reply) {
            rec.reply = await takeReply(rec, scratch.dir, a.reply);
            rec.status = "replied";
            replies++;
          }
          reportRoute(routed.route, { ok: true });
        }
        sentBox.put(rec);
      } finally {
        await scratch.cleanup();
      }
    }
  } finally {
    busyInboxes.delete(SEND_BUSY);
  }
  if (replies && auto && Notification.isSupported()) {
    // Content stays out of the notification (spec 06, decision 2).
    new Notification({ title: "Nightside", body: replies === 1 ? "A reply arrived. Open Sent to read it." : `${replies} replies arrived. Open Sent to read them.` }).show();
  }
  if (checked || replies) notifySent();
  return { ok: true, checked, replies, skipped: want.length - todo.length, error: lastError };
}

/** Moves the parts of a verified reply from the scratch folder into the store. */
async function takeReply(rec, dir, reply) {
  const out = { receivedAt: new Date().toISOString(), text: "", files: [] };
  for (const part of reply.parts) {
    const file = path.join(dir, `part-${part.index}`);
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      continue;
    }
    if (part.index === reply.body || (reply.body == null && part.kind === "text" && !out.text)) {
      out.text = buf.toString("utf8");
      continue;
    }
    const info = safety.inspectFile(file, part.name || `file-${part.index}`);
    store.sentPut(rec.id, `reply-part-${part.index}`, buf);
    buf.fill(0);
    out.files.push({ part: part.index, name: String(part.name || `File ${part.index}`).slice(0, 200), size: part.size, kind: info.kind, label: info.label, risky: info.risky, reason: info.reason });
  }
  return out;
}

/** Runs 'nightside send --pending' (spec 15): the ids of sends waiting in the state folder. */
async function pendingUploads() {
  let dir;
  try {
    dir = store.uploadsDir();
  } catch {
    return null;
  }
  const r = await cli.run(["send", "--pending", "--state-dir", dir], { timeoutMs: 20000 });
  if (r.code !== 0) return null;
  return new Set([...r.stdout.matchAll(/^(\S+)/gm)].map((m) => m[1]));
}

// The words a Copy put on the clipboard, cleared after 60 seconds (spec 16).
let secretOnClipboard = null;
function copySecret(text) {
  const t = String(text || "");
  clipboard.writeText(t);
  secretOnClipboard = t;
  setTimeout(() => {
    if (secretOnClipboard === t && clipboard.readText() === t) clipboard.clear();
    if (secretOnClipboard === t) secretOnClipboard = null;
  }, 60000);
}
function clearSecretClipboard() {
  if (secretOnClipboard && clipboard.readText() === secretOnClipboard) clipboard.clear();
  secretOnClipboard = null;
}

function registerSendingIpc() {
  // A lookup for the composer (specs 10 and 15): the result is kept here under
  // a token, so the send uses exactly what the person saw.
  ipcMain.handle(
    "compose:lookup",
    open(
      safe(async (_e, address) => {
        const r = await doLookup(String(address || "").slice(0, 600), "");
        if (!r.ok) return r;
        r.contact = contactMatch(r);
        const token = crypto.randomUUID();
        composeLookups.set(token, { ...r });
        if (composeLookups.size > 20) composeLookups.delete(composeLookups.keys().next().value);
        return { ...r, composeToken: token, tor: torOn(cfg.app), noTrace: mode === "memory" };
      }),
    ),
  );

  ipcMain.handle("compose:pickFiles", async () => {
    const r = await dialog.showOpenDialog(win, { title: "Attach files", properties: ["openFile", "multiSelections"] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      const token = crypto.randomUUID();
      picked.set(token, p);
      const st = fs.statSync(p, { throwIfNoEntry: false });
      return { token, name: path.basename(p), size: st ? st.size : 0 };
    });
  });

  // Sets the passphrase that keeps receipt words (the first send that gives
  // them, spec 16), or opens the vault.
  ipcMain.handle(
    "sent:vault",
    open(
      safe(async (_e, input) => {
        const i = input || {};
        if (!vault.exists()) {
          if (mode === "memory") return fail("In no-trace mode nothing is saved, so no passphrase is needed.");
          const p = String(i.passphrase || "");
          if (p.length < MIN_PASSPHRASE) return fail(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`, "A few ordinary words in a row are easy to remember and hard to guess.");
          if (p !== String(i.confirm || "")) return fail("The two passphrases are not the same.", "Type the same passphrase in both fields.");
          await vault.create(p);
          return { ok: true, state: publicState() };
        }
        if (!vault.isUnlocked()) {
          const bad = await tryPassphrase(() => vault.unlock(String(i.passphrase || "")));
          if (bad) return bad;
        }
        return { ok: true, state: publicState() };
      }),
    ),
  );

  ipcMain.handle(
    "compose:send",
    open(
      safe(async (_e, input) => {
        const p = planSend(input);
        if (!p.ok) return p;
        const plan = p.plan;
        if (mode !== "disk" && !ram) return noRamError();
        if (busyInboxes.has(SEND_BUSY)) return fail("The app is busy sending or checking.", "Wait for it to finish, then send again.");
        const routed = await routing();
        if (routed.error) return routed.error;
        busyInboxes.add(SEND_BUSY, "send");
        let r;
        try {
          const args = compose.sendArgs({
            to: plan.lk.address,
            fingerprint: plan.fingerprint,
            type: plan.type,
            profile: plan.profile,
            from: plan.from,
            files: plan.files.map((f) => f.path),
            stateDir: store.uploadsDir(),
            route: cli.routeArgs(routed.app, { via: "auto" }),
            test: cli.testArgs(plan.lk.address, routed.app),
          });
          // The message goes on standard input: it is never written to a file.
          r = await cli.run(args, { stdin: plan.text, timeoutMs: 30 * 60 * 1000 });
        } finally {
          busyInboxes.delete(SEND_BUSY);
        }
        // The words leave the command line's output here, before anything reads it.
        const t = compose.takeWords(r.stderr);
        r.stderr = "";
        const envelopeId = (r.stdout.trim().split("\n").pop() || "").match(/^[a-z2-7]{52}$/) ? r.stdout.trim().split("\n").pop() : null;
        const pid = r.code !== 0 ? compose.pendingId(t.clean) : null;
        const committed = compose.committedLine(t.clean);
        if (r.code !== 0 && !t.words && !pid && !envelopeId) {
          const raw = r.timedOut ? `gave up after ${30 * 60} seconds without an answer` : cli.errorLine(t.clean);
          const err = sendError(raw);
          reportRoute(routed.route, { ok: false, error: err });
          return { ok: false, error: err };
        }
        reportRoute(routed.route, { ok: true });
        const rec = newRecord(plan, "sent", {
          envelopeId: envelopeId || pid,
          committed: committed ? committed.line : "",
          pendingId: pid,
          status: pid ? "pending" : "sent",
          tor: Boolean(routed.route && routed.route.tor),
        });
        const where = keepWordsFor(rec, t.words);
        saveRecord(rec, plan);
        if (plan.contact) contacts.touch(plan.contact.id);
        const partial = r.code !== 0 && !pid ? sendError(cli.errorLine(t.clean)) : null;
        notifySent();
        return {
          ok: true,
          sent: publicSent(rec),
          wordsWhere: where,
          // Shown once right after sending, only when they are kept in memory
          // (no-trace mode, or a vault that closed meanwhile): owner decision 1.
          words: where === "memory" ? t.words : undefined,
          partial,
        };
      }),
    ),
  );

  // "Seal to a file instead" (spec 15): the envelope written with 'seal', for email or a USB stick.
  ipcMain.handle(
    "compose:seal",
    open(
      safe(async (_e, input) => {
        const p = planSend(input);
        if (!p.ok) return p;
        const plan = p.plan;
        const src = sources.get(plan.lk.token);
        if (!src || !src.bytes) return fail("Check the address again.", "The app looks the address up again before sealing.");
        const armor = Boolean(input && input.armor);
        const host = (() => {
          try {
            return new URL(/^https?:/.test(plan.lk.address) ? plan.lk.address : `https://${plan.lk.address.split("@").pop()}`).hostname;
          } catch {
            return "drop";
          }
        })();
        const d = await dialog.showSaveDialog(win, {
          title: "Save the sealed message",
          defaultPath: path.join(os.homedir(), "Desktop", `${safeFileName(`Sealed message for ${host}`)}${armor ? ".txt" : ".nightside"}`),
          buttonLabel: "Save",
        });
        if (d.canceled || !d.filePath) return { ok: false, cancelled: true };
        let scratch;
        try {
          scratch = await store.sentScratch();
        } catch {
          return noRamError();
        }
        let r;
        try {
          // The descriptor (public) goes through the scratch folder; the message on standard input.
          const desc = path.join(scratch.dir, "descriptor.cbor");
          fs.writeFileSync(desc, src.bytes, { mode: 0o600 });
          // The save dialog already asked whether to replace a file of that name.
          fs.rmSync(d.filePath, { force: true });
          const args = compose.sealArgs({ descriptor: desc, out: d.filePath, fingerprint: plan.fingerprint, type: plan.type, profile: plan.profile, from: plan.from, files: plan.files.map((f) => f.path), armor });
          r = await cli.run(args, { stdin: plan.text, timeoutMs: 10 * 60 * 1000 });
        } finally {
          await scratch.cleanup();
        }
        const t = compose.takeWords(r.stderr);
        r.stderr = "";
        if (r.code !== 0) return { ok: false, error: sendError(cli.errorLine(t.clean)) };
        const rec = newRecord(plan, "sealed", { status: "sealed", tor: torOn(cfg.app), savedAs: path.basename(d.filePath) });
        const where = keepWordsFor(rec, t.words);
        saveRecord(rec, plan);
        notifySent();
        // The saved file can be shown as QR codes (spec 18).
        const qrToken = newSource({ path: d.filePath, name: path.basename(d.filePath) });
        return { ok: true, sent: publicSent(rec), wordsWhere: where, words: where === "memory" ? t.words : undefined, file: path.basename(d.filePath), qrToken };
      }),
    ),
  );

  ipcMain.handle(
    "sent:list",
    open(
      safe(async () => {
        const items = sentBox.list();
        // Sends waiting to be resumed whose sealed copy is gone (the RAM disk
        // went with a lock or a restart) cannot be resumed any more.
        if (items.some((r) => r.status === "pending")) {
          const ids = await pendingUploads();
          if (ids) for (const r of items) if (r.status === "pending" && r.pendingId) r.pendingGone = !ids.has(r.pendingId);
        }
        return {
          ok: true,
          items: items.map(publicSent),
          wordsLocked: !sentBox.sessionOnly && vault.exists() && !vault.isUnlocked() && items.some((r) => r.receipts),
          noTrace: mode === "memory",
          keepCopy: cfg.app.sent.keepCopy !== false,
        };
      }),
      { ok: false, items: [] },
    ),
  );

  ipcMain.handle("sent:get", open(safe((_e, id) => publicSent(sentBox.get(String(id))) || fail("This message is no longer here."))));

  // The person opened the row: the "did not verify" note has been shown once (spec 17).
  ipcMain.handle(
    "sent:seen",
    open(
      safe((_e, id) => {
        const rec = sentBox.get(String(id));
        if (rec && ((rec.badReply && !rec.badReplySeen) || (rec.reply && !rec.replySeen))) {
          if (rec.badReply) rec.badReplySeen = true;
          if (rec.reply) rec.replySeen = true;
          sentBox.put(rec);
        }
        return { ok: true };
      }),
    ),
  );

  ipcMain.handle("sent:check", open(safe((_e, ids) => checkReceipts(Array.isArray(ids) ? ids.map(String) : null, false))));

  // On the inbox timer: at most once every 15 minutes, one request per message (spec 17).
  ipcMain.handle(
    "sent:autoCheck",
    open(
      safe(async () => {
        if (!compose.autoDue(lastAutoReceipts)) return { ok: true, skipped: true };
        lastAutoReceipts = Date.now();
        return checkReceipts(null, true);
      }),
    ),
  );

  // Shows the words: asks for Touch ID or the passphrase every time, even
  // with the vault open (spec 16, decision 2).
  ipcMain.handle(
    "sent:reveal",
    open(
      safe(async (_e, id, auth) => {
        const rec = sentBox.get(String(id));
        if (!rec) return fail("This message is no longer here.");
        if (!sentBox.words(rec.id)) {
          if (sentBox.hasWords(rec.id) === null) return { ok: false, needVault: "unlock" };
          return fail("The receipt words of this message are not on this computer.", rec.wordsWhere === "memory" ? "They were kept in memory only and went when the app closed." : "");
        }
        const a = auth || {};
        if (a.biometric) {
          if (!biometricOk) return fail(`${platform.names.biometric} is not available.`, "Use your passphrase.");
          try {
            await platform.promptBiometric(systemPreferences, "show your receipt words");
          } catch {
            return { ok: false, cancelled: true };
          }
        } else if (vault.exists()) {
          const bad = await tryPassphrase(() => vault.verify(String(a.passphrase || "")));
          if (bad) return bad;
        } else if (!(mode === "memory" && a.confirm === true)) {
          // No passphrase and no fingerprint check exist only in no-trace mode
          // without a vault: a plain confirmation is all there is to ask.
          return fail("Confirm first.");
        }
        return { ok: true, words: sentBox.words(rec.id), showMs: 30000 };
      }),
    ),
  );

  ipcMain.handle("clipboard:secret", (_e, text) => {
    copySecret(String(text || "").slice(0, 400));
    return true;
  });

  // Import receipt (spec 16): ten words and the drop address of a message sent elsewhere.
  ipcMain.handle(
    "sent:import",
    open(
      safe(async (_e, input) => {
        const i = input || {};
        const words = compose.normalizeWords(i.words);
        if (!words) return fail("Type the ten receipt words.", "Ten words, in the order you got them, with spaces between them.");
        const need = sentBox.vaultNeed();
        if (need || (vault.exists() && !vault.isUnlocked())) return { ok: false, needVault: need || "unlock" };
        const lk = await doLookup(String(i.address || "").slice(0, 600), "");
        if (!lk.ok) return lk;
        const m = pinFor(lk);
        if (m.status === "changed") return fail(`The key for ${m.contact.name} changed since you saved it.`, "Look the address up to compare the keys first.");
        const sentAt = new Date().toISOString();
        const ttl = receiptTtl(lk, "");
        const rec = {
          ...newRecord({ lk, fingerprint: m.status === "match" ? m.contact.fingerprint : lk.fingerprint, contact: m.status === "match" ? m.contact : null, files: [], text: "", from: "", chosen: "", type: "" }, "imported", {}),
          keptCopy: false,
          text: null,
          firstLine: String(i.label || "").trim().slice(0, 140),
          sentAt,
          // Sent elsewhere at an unknown time: asked about for as long as the drop could keep it.
          expiresAt: compose.expiry(sentAt, ttl),
          type: "",
          profile: "",
        };
        keepWordsFor(rec, words);
        sentBox.put(rec);
        const c = await checkReceipts([rec.id], false);
        notifySent();
        return { ok: true, sent: publicSent(sentBox.get(rec.id)), check: c };
      }),
    ),
  );

  ipcMain.handle(
    "sent:remove",
    open(
      safe(async (_e, id) => {
        const rec = sentBox.get(String(id));
        if (!rec) return { ok: true };
        if (rec.status === "pending" && rec.pendingId) {
          try {
            await cli.run(["send", "--discard", rec.pendingId, "--state-dir", store.uploadsDir()], { timeoutMs: 20000 });
          } catch {
            // the sealed copy is gone already
          }
        }
        await sentBox.remove(rec.id);
        notifySent();
        return { ok: true };
      }),
    ),
  );

  // A send that stopped half way (spec 15): 'send --resume ID' with the app's own state folder.
  ipcMain.handle(
    "sent:resume",
    open(
      safe(async (_e, id) => {
        const rec = sentBox.get(String(id));
        if (!rec || rec.status !== "pending" || !rec.pendingId) return fail("This message is not waiting to be sent.");
        if (busyInboxes.has(SEND_BUSY)) return fail("The app is busy sending or checking.", "Wait for it to finish, then try again.");
        const routed = await routing();
        if (routed.error) return routed.error;
        if (rec.tor && !routed.route.tor) return fail("This message was started through Tor.", "Turn Tor on to finish sending it.");
        busyInboxes.add(SEND_BUSY, "send");
        let r;
        try {
          // --resume takes only --state-dir, --tor-proxy and the test switch.
          const args = ["send", "--resume", rec.pendingId, "--state-dir", store.uploadsDir()];
          if (routed.route.tor) args.push("--tor-proxy", routed.route.proxy);
          args.push(...cli.testArgs(rec.to, routed.app));
          r = await cli.run(args, { timeoutMs: 30 * 60 * 1000 });
        } finally {
          busyInboxes.delete(SEND_BUSY);
        }
        const t = compose.takeWords(r.stderr);
        r.stderr = "";
        if (r.code !== 0) {
          const err = sendError(cli.errorLine(t.clean));
          reportRoute(routed.route, { ok: false, error: err });
          return { ok: false, error: err };
        }
        reportRoute(routed.route, { ok: true });
        const committed = compose.committedLine(t.clean);
        rec.status = "sent";
        rec.pendingId = null;
        if (committed) rec.committed = committed.line;
        sentBox.put(rec);
        notifySent();
        return { ok: true, sent: publicSent(rec) };
      }),
    ),
  );

  // Stops a send that waits: its sealed copy is deleted. What a drop already holds expires there unread.
  ipcMain.handle(
    "sent:discard",
    open(
      safe(async (_e, id) => {
        const rec = sentBox.get(String(id));
        if (!rec || rec.status !== "pending") return fail("This message is not waiting to be sent.");
        await cli.run(["send", "--discard", rec.pendingId, "--state-dir", store.uploadsDir()], { timeoutMs: 20000 });
        rec.status = "stopped";
        rec.pendingId = null;
        sentBox.put(rec);
        notifySent();
        return { ok: true, sent: publicSent(rec) };
      }),
    ),
  );

  // A kept file or a reply's file: Preview for images and PDFs, Finder for the rest.
  ipcMain.handle(
    "sent:openFile",
    open(
      safe(async (_e, id, which, reveal) => {
        const rec = sentBox.get(String(id));
        if (!rec) return fail("This message is no longer here.");
        const w = String(which || "");
        let name;
        let entry;
        let risky = false;
        let kind = "";
        if (/^file-\d+$/.test(w)) {
          entry = rec.files.find((f) => f.kept === w);
          name = entry && entry.name;
        } else if (/^reply-part-\d+$/.test(w) && rec.reply) {
          entry = rec.reply.files.find((f) => `reply-part-${f.part}` === w);
          name = entry && entry.name;
          risky = Boolean(entry && entry.risky);
          kind = entry ? entry.kind : "";
        }
        if (!entry) return fail("This file is not kept.");
        let p;
        try {
          p = await store.sentExport(rec.id, w, name);
        } catch {
          p = null;
        }
        if (!p) return fail("This file could not be opened.");
        if (!reveal && !risky && (kind === "image" || kind === "pdf")) await openWithPreview(p);
        else shell.showItemInFolder(p);
        return { ok: true, temporary: store.kind !== "disk" };
      }),
    ),
  );

  // "Keep a copy of what I send" (spec 16), on by default.
  ipcMain.handle("sent:setKeepCopy", (_e, on) => {
    try {
      cfg = config.setApp(cfg, { ...cfg.app, sent: { keepCopy: Boolean(on) } });
      return { ok: true, state: publicState() };
    } catch (err) {
      return fail(err.message);
    }
  });
}

// ---------- IPC ----------

// Last time the person used this app's window (spec 06, decision 6).
let lastActivity = Date.now();

function registerIpc() {
  ipcMain.on("app:activity", () => {
    lastActivity = Date.now();
  });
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
    const routed = await routing();
    if (routed.error) return { ...routed.error, step: "source" };
    const r = await inbox.verifyInbox({ ...routed.app, doh }, ib);
    reportRoute(routed.route, r);
    return r;
  });

  ipcMain.handle("inbox:save", open(async (_e, input) => {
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
  }));


  // The inbox that already reads this drop or folder, so the wizard can say so early.
  ipcMain.handle("inbox:duplicate", (_e, input) => {
    const src = input && input.source === "folder" ? "folder" : "drop";
    const dup = config.duplicateOf(cfg.inboxes, { id: String((input && input.id) || ""), source: src, dropUrl: String((input && input.dropUrl) || ""), folder: String((input && input.folder) || "") });
    return dup ? { id: dup.id, name: dup.name } : null;
  });

  ipcMain.handle("inbox:remove", open(async (_e, id, deleteMessages) => {
    const ib = findInbox(String(id));
    const known = store.knownInboxes().find((k) => k.id === String(id));
    if (!ib && !known) return { ok: false };
    if (busyInboxes.has(String(id))) return { ok: false, error: { title: "This inbox is busy.", detail: "", raw: "" } };
    if (ib) cfg = config.removeInbox(cfg, ib.id);
    if (deleteMessages === true) await store.deleteInbox(String(id));
    invalidate();
    updateBadge();
    return { ok: true, state: publicState() };
  }));


  // Network settings: the DNS over HTTPS server, and Tor (spec 09). Turning
  // Tor off clears its custom address, so off really means off.
  ipcMain.handle("app:setNetwork", (_e, input) => {
    try {
      const i = input || {};
      const on = i.torOn === undefined ? torOn(cfg.app) : Boolean(i.torOn);
      const proxy = on ? String(i.torProxy === undefined ? cfg.app.tor.proxy : i.torProxy).trim() : "";
      const doh = i.doh === undefined ? cfg.app.doh : i.doh;
      const changed = on !== torOn(cfg.app) || proxy !== cfg.app.tor.proxy;
      cfg = config.setApp(cfg, { ...cfg.app, doh, tor: { always: on, proxy } });
      if (changed) {
        router.reset();
        sendTor();
      }
      return { ok: true, state: publicState() };
    } catch (err) {
      return { ok: false, error: { title: err.message, detail: "", raw: "" } };
    }
  });

  ipcMain.handle("tor:state", () => torState());
  ipcMain.handle("busy:get", () => busyInboxes.snapshot());
  ipcMain.handle("tor:set", (_e, on) => setTor(Boolean(on)));
  ipcMain.handle("app:openTorDownload", () => shell.openExternal("https://www.torproject.org/download/"));
  ipcMain.handle("tor:check", open((_e, inboxId) => testTor(inboxId ? String(inboxId) : null), null));

  // ---------- address lookup (spec 10) ----------

  ipcMain.handle(
    "lookup:run",
    open(async (_e, address, dohOverride) => {
      const override = /^https:\/\//i.test(String(dohOverride || "")) ? String(dohOverride) : "";
      const r = await doLookup(String(address || "").slice(0, 600), override);
      if (r.ok) r.contact = contactMatch(r);
      return r;
    }),
  );

  // ---------- contacts (spec 11) ----------

  ipcMain.handle("contacts:state", open(() => contactsState()));
  ipcMain.handle(
    "contacts:create",
    open(
      safe(async (_e, input) => {
        if (mode === "memory") return fail("In no-trace mode nothing is saved, so contacts last for this session.");
        if (vault.exists()) return fail("A passphrase is already set. Enter it to open your contacts.");
        const p = String((input && input.passphrase) || "");
        if (p.length < MIN_PASSPHRASE) return fail(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`, "A few ordinary words in a row are easy to remember and hard to guess.");
        if (p !== String((input && input.confirm) || "")) return fail("The two passphrases are not the same.", "Type the same passphrase in both fields.");
        await vault.create(p);
        return { ok: true, contacts: contactsState() };
      }),
    ),
  );
  ipcMain.handle(
    "contacts:unlock",
    open(
      safe(async (_e, passphrase) => {
        if (!vault.exists()) return fail("No passphrase is set yet.");
        if (!vault.isUnlocked()) {
          const bad = await tryPassphrase(() => vault.unlock(String(passphrase || "")));
          if (bad) return bad;
        }
        return { ok: true, contacts: contactsState() };
      }),
    ),
  );
  ipcMain.handle(
    "contacts:add",
    open(
      safe(async (_e, input) => {
        const i = input || {};
        const address = String(i.address || "").trim();
        let fingerprint = String(i.fingerprint || "").replace(/\s+/g, "").toLowerCase();
        let found = null;
        // A key address carries its own pin.
        if (!fingerprint) fingerprint = keyAddressFingerprint(address) || "";
        if (!fingerprint) {
          // Trust on first use: the first lookup pins (decision 1).
          const r = await doLookup(address, "");
          if (!r.ok) return { ok: false, error: { title: `${r.error.title}`, detail: `${r.error.detail ? `${r.error.detail} ` : ""}You can also type the fingerprint the owner gave you.`, raw: "" } };
          fingerprint = r.fingerprint;
          found = r;
        }
        const c = contacts.add({ name: i.name, address: found ? found.address : address, fingerprint, notes: i.notes });
        return { ok: true, contact: c, contacts: contactsState() };
      }),
    ),
  );
  ipcMain.handle(
    "contacts:update",
    open(
      safe((_e, id, input) => {
        contacts.update(String(id), { name: input && input.name, notes: input && input.notes });
        return { ok: true, contacts: contactsState() };
      }),
    ),
  );
  ipcMain.handle(
    "contacts:remove",
    open(
      safe((_e, id) => {
        contacts.remove(String(id));
        return { ok: true, contacts: contactsState() };
      }),
    ),
  );
  // Accept new key: only ever on the person's choice, after the warning (decision 2).
  ipcMain.handle(
    "contacts:accept",
    open(
      safe((_e, id, fingerprint) => {
        const c = contacts.acceptKey(String(id), String(fingerprint || ""));
        return { ok: true, contact: c, contacts: contactsState() };
      }),
    ),
  );
  ipcMain.handle(
    "contacts:export",
    open(
      safe(async () => {
        const data = contacts.exportList();
        const r = await dialog.showSaveDialog(win, { title: "Export contacts", defaultPath: path.join(os.homedir(), "Desktop", "nightside-contacts.json"), buttonLabel: "Export" });
        if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
        fs.writeFileSync(r.filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
        return { ok: true, count: data.contacts.length };
      }),
    ),
  );
  ipcMain.handle(
    "contacts:import",
    open(
      safe(async () => {
        const r = await dialog.showOpenDialog(win, { title: "Import contacts", properties: ["openFile"], filters: [{ name: "Contacts", extensions: ["json"] }] });
        if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
        const st = fs.statSync(r.filePaths[0]);
        if (st.size > 2 * 1024 * 1024) return fail("This file is too large to be a contacts file.");
        let doc;
        try {
          doc = JSON.parse(fs.readFileSync(r.filePaths[0], "utf8"));
        } catch {
          return fail("This file is not a Nightside contacts file.");
        }
        const result = contacts.importList(doc);
        return { ok: true, result, contacts: contactsState() };
      }),
    ),
  );

  // ---------- fingerprint card (spec 12) ----------

  ipcMain.handle(
    "share:card",
    open(
      safe(async (_e, inboxId) => {
        const ib = findInbox(String(inboxId));
        if (!ib) return fail("This inbox no longer exists.");
        return shareInfo(ib);
      }),
    ),
  );
  ipcMain.handle(
    "share:saveSvg",
    open(
      safe(async (_e, inboxId) => {
        const ib = findInbox(String(inboxId));
        if (!ib) return fail("This inbox no longer exists.");
        const key = await inbox.keyFingerprint(ib.keyFile);
        if (!key.ok) return key;
        const r = await dialog.showSaveDialog(win, { title: "Save fingerprint drawing", defaultPath: path.join(os.homedir(), "Desktop", `${safeFileName(ib.name)} fingerprint.svg`), buttonLabel: "Save" });
        if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
        fs.writeFileSync(r.filePath, printMark.toSvg(key.fingerprint), { mode: 0o644 });
        return { ok: true };
      }),
    ),
  );
  ipcMain.handle(
    "share:savePng",
    open(
      safe(async (_e, inboxId, rect) => {
        const ib = findInbox(String(inboxId));
        if (!ib) return fail("This inbox no longer exists.");
        const n = (v) => Math.max(0, Math.round(Number(v) || 0));
        const box = { x: n(rect && rect.x), y: n(rect && rect.y), width: n(rect && rect.width), height: n(rect && rect.height) };
        if (box.width < 50 || box.height < 50) return fail("The card could not be captured.");
        const img = await win.webContents.capturePage(box);
        const r = await dialog.showSaveDialog(win, { title: "Save card", defaultPath: path.join(os.homedir(), "Desktop", `${safeFileName(ib.name)} fingerprint card.png`), buttonLabel: "Save" });
        if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
        fs.writeFileSync(r.filePath, img.toPNG(), { mode: 0o644 });
        return { ok: true };
      }),
    ),
  );

  // ---------- drop health (spec 13) ----------

  ipcMain.handle("health:run", (_e, inboxId) =>
    guardInbox(async (ib) => {
      const routed = await routing();
      const appRouted = routed.error ? routedApp(cfg.app, { tor: true, proxy: null }) : routed.app;
      const h = await checkHealth(appRouted, ib, {
        run: cli.run,
        routeArgs: (a) => cli.routeArgs(a, { via: "auto" }),
        testArgs: cli.testArgs,
        lookup: (addr) => doLookup(addr, ""),
        keyFingerprint: inbox.keyFingerprint,
        storedIds: (id) => store.storedIds(id),
        tor: torOn(cfg.app),
        friendly: cli.friendly,
      });
      if (routed.route && routed.route.tor) reportRoute(routed.route, { ok: h.addresses.some((a) => a.ok) });
      healthTrouble.set(ib.id, { at: h.checkedAt, problem: h.problem });
      return { ok: true, health: h, lastCheck: lastChecks.get(ib.id) || null, rows: inboxRows() };
    }, "health")(inboxId),
  );

  // ---------- envelope inspector (spec 14) ----------

  ipcMain.handle("inspect:open", open(safe((_e, token, full) => (sources.has(String(token)) ? runInspect(String(token), Boolean(full)) : fail("This is no longer available.")))));
  ipcMain.handle(
    "inspect:pick",
    open(
      safe(async () => {
        const r = await dialog.showOpenDialog(win, { title: "Inspect a file", message: "Choose a sealed message, armor block, descriptor or key file.", buttonLabel: "Inspect", properties: ["openFile", "showHiddenFiles"] });
        if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
        return runInspect(newSource({ path: r.filePaths[0], name: path.basename(r.filePaths[0]) }), false);
      }),
    ),
  );
  // A file dropped onto the window: the preload hands over its path; the
  // page itself never names one (F5).
  ipcMain.handle(
    "inspect:dropped",
    open(
      safe(async (_e, p) => {
        const file = String(p || "");
        const st = path.isAbsolute(file) ? fs.statSync(file, { throwIfNoEntry: false }) : null;
        if (!st || !st.isFile()) return fail("Only files can be inspected.");
        return runInspect(newSource({ path: file, name: path.basename(file) }), false);
      }),
    ),
  );
  ipcMain.handle(
    "inspect:key",
    open(
      safe(async (_e, inboxId) => {
        const ib = findInbox(String(inboxId));
        if (!ib) return fail("This inbox no longer exists.");
        return runInspect(newSource({ path: ib.keyFile, as: "key", name: `Key file of ${ib.name}` }), false);
      }),
    ),
  );
  ipcMain.handle(
    "inspect:message",
    open(
      safe((_e, inboxId, id, full) => {
        const manifest = store.rawFile(String(inboxId), String(id), "manifest.txt");
        const replyTo = store.rawFile(String(inboxId), String(id), "reply-to");
        const tabs = [];
        tabs.push({
          id: "manifest",
          title: "Manifest",
          text: manifest ? manifest.toString("utf8").replace(/\s+$/, "") : "No manifest was kept for this message.",
        });
        const facts = replyTo ? inspector.replyFacts(replyTo.toString("utf8"), Boolean(full)) : null;
        if (facts) tabs.push({ id: "header", title: "Header", text: facts });
        return { ok: true, name: "Stored message", tabs, canFull: Boolean(facts), stored: true };
      }),
    ),
  );

  ipcMain.on("menu:context", (_e, ctx) => {
    menuContext = { message: Boolean(ctx && ctx.message) };
    updateMenu();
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
  ipcMain.handle("messages:list", open((_e, scope = {}) => {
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
  }, { items: [], terms: [], rows: [] }));

  ipcMain.handle("messages:get", open((_e, inboxId, id) => store.load(String(inboxId), String(id)), null));

  ipcMain.handle("messages:flags", open((_e, refs, flags) => {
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
  }, { ok: false, updated: [], rows: [] }));

  // Checks one inbox, or every inbox one after another when inboxId is null.
  // With no-trace mode on, messages are fetched into memory only and left on
  // the drop; with it off they are stored (sealed when encryption is on).
  ipcMain.handle(
    "messages:check",
    open(async (_e, inboxId) => {
      const ids = inboxId ? [String(inboxId)] : cfg.inboxes.map((i) => i.id);
      if (mode !== "disk" && !ram) return { results: ids.map((id) => ({ inboxId: id, name: (findInbox(id) || {}).name || "", added: [], ...noRamError() })), rows: inboxRows() };
      const routed = await routing();
      if (routed.error) {
        for (const id of ids) lastChecks.set(id, { at: new Date().toISOString(), ok: false, added: 0, error: routed.error.error.title });
        return { results: ids.map((id) => ({ inboxId: id, name: (findInbox(id) || {}).name || "", added: [], ...routed.error })), rows: inboxRows() };
      }
      const results = [];
      for (const id of ids) {
        const r = await guardInbox((ib) => inbox.checkInbox(store, routed.app, asChecked(ib)), "check")(id);
        reportRoute(routed.route, r);
        lastChecks.set(id, { at: new Date().toISOString(), ok: Boolean(r.ok), added: (r.added || []).length, error: r.ok ? "" : (r.error && r.error.title) || "" });
        results.push({ inboxId: id, name: (findInbox(id) || {}).name || "", ...r });
        if (isClosed()) break;
        invalidate();
      }
      if (isClosed()) return { results, rows: [] };
      updateBadge();
      return { results, rows: inboxRows() };
    }, { results: [], rows: [] }),
  );

  ipcMain.handle("messages:waiting", (_e, inboxId) =>
    guardInbox(async (ib) => {
      const routed = await routing();
      if (routed.error) return routed.error;
      const r = await inbox.listWaiting(store, routed.app, ib);
      reportRoute(routed.route, r);
      return r;
    }, "list")(inboxId),
  );

  ipcMain.handle("messages:reply", (_e, inboxId, id, text, tokens) =>
    guardInbox(async (ib) => {
      const files = (Array.isArray(tokens) ? tokens : []).map((t) => picked.get(String(t))).filter(Boolean);
      if (mode !== "disk" && !ram) return noRamError();
      const routed = await routing();
      if (routed.error) return routed.error;
      const r = await inbox.sendReply(store, routed.app, ib, String(id), String(text || ""), files);
      reportRoute(routed.route, r);
      invalidate();
      return r;
    }, "reply")(inboxId),
  );

  // Burn after reading (spec 08).
  ipcMain.handle("messages:burn", (_e, inboxId, id) =>
    guardInbox(async (ib) => {
      // Burning on this Mac never waits for Tor: with Tor down, a drop
      // acknowledgement waits as pending (spec 08).
      const routed = await routing();
      const r = await inbox.burnMessage(store, routed.error ? routedApp(cfg.app, { tor: true, proxy: null }) : routed.app, asChecked(ib), String(id));
      invalidate();
      updateBadge();
      return { ...r, rows: inboxRows() };
    }, "burn")(inboxId),
  );

  ipcMain.handle("files:image", open((_e, inboxId, id, part) => store.imageDataUrl(String(inboxId), String(id), Number(part)), null));
  ipcMain.handle("files:text", open((_e, inboxId, id, part) => store.textPreview(String(inboxId), String(id), Number(part)), null));
  // With the encrypted or memory store, Preview and Finder get a plain copy
  // on the RAM disk, removed when the app locks or quits (specs 05 and 07).
  // Without a RAM disk they are refused, never written to the SSD.
  async function plainCopy(inboxId, id, part) {
    if (!store.exportCopy) return null;
    try {
      return await store.exportCopy(String(inboxId), String(id), Number(part));
    } catch {
      return null;
    }
  }
  ipcMain.handle(
    "files:reveal",
    open(async (_e, inboxId, id, part) => {
      const p = await plainCopy(inboxId, id, part);
      if (!p) return { ok: false };
      shell.showItemInFolder(p);
      return { ok: true, temporary: store.kind !== "disk" };
    }),
  );
  // Opens images and PDFs in Preview, which runs no scripts. Nothing else is
  // ever opened by the app: other files are shown in Finder.
  ipcMain.handle(
    "files:open",
    open(async (_e, inboxId, id, part) => {
      const info = store.attachmentInfo(String(inboxId), String(id), Number(part));
      if (!info) return { ok: false };
      const p = await plainCopy(inboxId, id, part);
      if (!p) return { ok: false };
      if (!info.risky && (info.kind === "image" || info.kind === "pdf")) await openWithPreview(p);
      else shell.showItemInFolder(p);
      return { ok: true, temporary: store.kind !== "disk" };
    }),
  );

  ipcMain.handle("clipboard:write", (_e, text) => {
    // Up to 2 MiB: the inspector copies whole command line printouts (spec 14).
    clipboard.writeText(String(text || "").slice(0, 2 * 1024 * 1024));
    return true;
  });
  ipcMain.handle("app:openDocs", () => shell.openExternal(DOCS_URL));
  ipcMain.handle(
    "store:reveal",
    open(() => (mode === "memory" ? false : shell.openPath(store.root.inbox))),
  );

  // ---------- privacy ----------

  ipcMain.handle("lock:now", () => lock());

  ipcMain.handle("lock:passphrase", async (_e, passphrase) => {
    if (!locked) return { ok: true };
    if (brokenVault) return { ok: false, error: { title: "The vault file is missing.", detail: "The encrypted messages cannot be opened without it.", raw: "" } };
    const bad = await tryPassphrase(() => vault.unlock(String(passphrase || "")));
    return bad || finishUnlock();
  });

  ipcMain.handle("lock:touchId", async () => {
    if (!locked) return { ok: true };
    if (!privacyState().touchIdReady) return { ok: false, error: { title: `${platform.names.biometric} is not set up.`, detail: "Use your passphrase.", raw: "" } };
    try {
      await platform.promptBiometric(systemPreferences, "unlock Nightside");
    } catch {
      return { ok: false, cancelled: true };
    }
    try {
      vault.unlockWithKeychain(keychain);
    } catch (err) {
      return { ok: false, error: { title: err.message, detail: "", raw: "" } };
    }
    return finishUnlock();
  });

  /** Makes the vault, or unlocks it, so a privacy setting can use it. */
  async function readyVault(passphrase, confirm) {
    if (!vault.exists()) {
      const p = String(passphrase || "");
      if (p.length < MIN_PASSPHRASE) return fail(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`, "A few ordinary words in a row are easy to remember and hard to guess.");
      if (p !== String(confirm || "")) return fail("The two passphrases are not the same.", "Type the same passphrase in both fields.");
      await vault.create(p);
      return null;
    }
    if (vault.isUnlocked()) return null;
    return tryPassphrase(() => vault.unlock(String(passphrase || "")));
  }

  ipcMain.handle(
    "privacy:encryption",
    open(async (_e, input) => {
      const on = Boolean(input && input.on);
      if (on) {
        if (mode !== "disk") return fail("Turn off no-trace mode first.", "No-trace mode keeps nothing on this Mac, so there is nothing to encrypt.");
        const bad = await readyVault(input.passphrase, input.confirm);
        if (bad) return bad;
        if (!(await ensureRam())) return { ...noRamError(), error: { ...noRamError().error, title: `Encryption needs a private scratch space, and ${platform.names.computer} could not make one.` } };
        if (!vault.get("storeKey")) vault.set("storeKey", crypto.randomBytes(32).toString("base64"));
        cfg = config.setApp(cfg, { ...cfg.app, storage: "encrypted" });
        await whenIdle();
        await closeStore();
        mode = "encrypted";
      } else {
        if (mode !== "encrypted") return fail("Encryption is already off.");
        const bad = await tryPassphrase(() => vault.verify(String(input.passphrase || "")));
        if (bad) return bad;
        cfg = config.setApp(cfg, { ...cfg.app, storage: "disk" });
        await whenIdle();
        await closeStore();
        mode = "disk";
      }
      try {
        await openStore();
      } catch (err) {
        return { ok: false, error: { title: "The messages could not be converted.", detail: "Nothing was lost. Quit the app and open it again to finish.", raw: err.message } };
      }
      updateMenu();
      return { ok: true, state: publicState() };
    }),
  );

  ipcMain.handle(
    "privacy:lock",
    open(async (_e, input) => {
      const want = {
        enabled: cfg.app.storage === "encrypted" ? true : Boolean(input && input.enabled),
        touchId: Boolean(input && input.touchId),
        idleMinutes: Number(input && input.idleMinutes) || 0,
      };
      if (!config.IDLE_MINUTES.includes(want.idleMinutes)) return fail("Choose when the app locks.");
      if (want.enabled && !vault.isUnlocked()) {
        const bad = await readyVault(input.passphrase, input.confirm);
        if (bad) return bad;
      }
      if (want.enabled && want.touchId && !(cfg.app.lock.touchId && vault.hasKeychain())) {
        if (!touchIdAvailable()) return fail(`${platform.names.biometric} is not available on ${platform.names.computer}.`);
        try {
          await platform.promptBiometric(systemPreferences, `use ${platform.names.biometric} to unlock Nightside`);
        } catch {
          return fail(`${platform.names.biometric} was not turned on.`, "The check was cancelled.");
        }
        vault.enableKeychain(keychain);
      }
      if ((!want.enabled || !want.touchId) && vault.isUnlocked() && vault.hasKeychain()) vault.disableKeychain();
      if (!want.enabled) want.touchId = false;
      cfg = config.setApp(cfg, { ...cfg.app, lock: want });
      updateMenu();
      return { ok: true, state: publicState() };
    }),
  );

  // Switching to or from no-trace mode restarts the app, so the window opens
  // with the right kind of session (spec 07, decision 4).
  ipcMain.handle(
    "privacy:noTrace",
    open(async (_e, input) => {
      const on = Boolean(input && input.on);
      if (on) {
        if (input.deleteStored) {
          await whenIdle();
          if (mode !== "memory") await closeStore();
          await wipeStore(DATA);
          if (vault.isUnlocked()) vault.remove("storeKey");
        }
        cfg = config.setApp(cfg, { ...cfg.app, storage: "memory" });
      } else {
        const back = hasSealed(DATA) && vault.exists() ? "encrypted" : "disk";
        cfg = config.setApp(cfg, { ...cfg.app, storage: back });
      }
      if (cfg.app.storage !== mode || (on && input.deleteStored && mode !== "memory")) {
        relaunch(Boolean(input.wizard));
        return { ok: true, restarting: true };
      }
      return { ok: true, state: publicState() };
    }),
  );

  registerSendingIpc();
  qrIpc = registerQrIpc({
    ipcMain,
    dialog,
    shell,
    BrowserWindow,
    session,
    systemPreferences,
    app,
    cli,
    open,
    safe,
    fail,
    noScratch: () => (mode !== "disk" && !ram ? noRamError() : null),
    noRamError,
    store: () => store,
    win: () => win,
    sources,
    newSource,
    findInbox,
    inboxes: () => cfg.inboxes,
    keyFingerprint: inbox.keyFingerprint,
    lookup: (address) => doLookup(address, ""),
    parseAddress: lookups.parseAddress,
    parseDescriptorText: lookups.parseDescriptorText,
    parseManifests: inbox.parseManifests,
    contactMatch,
    busy: busyInboxes,
    changed: () => {
      invalidate();
      updateBadge();
    },
    mode: () => mode,
  });

  // ---------- new drop wizard (spec 20), all in newdrop.js ----------
  require("./newdrop").register({ ipcMain, run: cli.run, shell, describeKey, docsUrl: DOCS_URL, platform });
}

app.whenReady().then(async () => {
  harden(session.defaultSession);
  try {
    keychainReady = Boolean(await safeStorage.isAsyncEncryptionAvailable());
  } catch {
    keychainReady = false;
  }
  // Touch ID answers at once; Windows Hello is asked once, in the background.
  platform.biometricAvailable(systemPreferences).then((v) => (biometricOk = Boolean(v)), () => (biometricOk = false));
  platform.diskEncrypted().then((v) => (diskEncrypted = v), () => (diskEncrypted = null));
  // The app asks for the passphrase first when one guards it, when the store
  // is encrypted, and when turning encryption off has to be finished.
  locked = brokenVault || isProtected() || (mode === "disk" && hasSealed(DATA) && vault.exists());
  if (!locked) {
    try {
      await openStore();
    } catch (err) {
      console.error(`nightside: ${err.message}`);
    }
  }
  cli.supportsAck().then((v) => (ackSupported = v));
  registerIpc();
  buildMenu();
  // Locks on sleep, on screen lock (spec 06) and after the idle time.
  powerMonitor.on("suspend", () => {
    lockVaultOnly();
    lock();
  });
  powerMonitor.on("lock-screen", () => {
    lockVaultOnly();
    lock();
  });
  // Idle means away from this app: no click, key or scroll in its window for
  // the chosen time, even while the Mac is busy with other apps. The Mac
  // being idle counts too.
  setInterval(() => {
    const m = cfg.app.lock.idleMinutes;
    if (m <= 0 || locked || !isProtected()) return;
    const away = (Date.now() - lastActivity) / 1000;
    if (away >= m * 60 || powerMonitor.getSystemIdleTime() >= m * 60) lock();
  }, 5000);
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

// Nothing plain outlives the app: open copies go with the RAM disk. The
// detach is asynchronous (see ramdisk.js), so quitting waits for it.
let quitting = false;
app.on("will-quit", (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  (async () => {
    try {
      // A conversion or a check finishes first, so nothing is left half written.
      await whenIdle();
      if (qrIpc) await qrIpc.closeAll();
      await closeStore();
      await dropRam();
    } finally {
      clearSecretClipboard();
      vault.lock();
      app.exit(0);
    }
  })();
});
