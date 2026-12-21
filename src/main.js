"use strict";

const path = require("node:path");
const { app, BrowserWindow, ipcMain, shell, dialog, session } = require("electron");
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
let win = null;
let busy = false;

function dataDir() {
  return app.getPath("userData");
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 760,
    minHeight: 480,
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
  if (SMOKE) {
    win.webContents.on("console-message", (e) => {
      console.log(`[renderer ${e.level}] ${e.message}`);
    });
  }
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
}

const picked = new Map();

function guard(fn) {
  return async (...args) => {
    if (busy) return { ok: false, error: "another operation is still running" };
    busy = true;
    try {
      return await fn(...args);
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    } finally {
      busy = false;
    }
  };
}

function registerIpc() {
  ipcMain.handle("config:get", () => inbox.readConfig());
  ipcMain.handle("config:set", (_e, cfg) => {
    try {
      return { ok: true, config: inbox.writeConfig(cfg || {}) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle("config:pickKey", async () => {
    const r = await dialog.showOpenDialog(win, {
      title: "Choose the key file",
      properties: ["openFile", "showHiddenFiles"],
      defaultPath: inbox.readConfig().keyFile ? path.dirname(inbox.readConfig().keyFile) : path.join(require("node:os").homedir(), ".nightside"),
    });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  ipcMain.handle("config:pickFolder", async () => {
    const r = await dialog.showOpenDialog(win, {
      title: "Choose the folder senders write into",
      properties: ["openDirectory", "showHiddenFiles"],
    });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  // Files to attach to a reply come only from this dialog: the renderer gets
  // a token per pick and never names a path itself.
  ipcMain.handle("reply:pickFiles", async () => {
    const r = await dialog.showOpenDialog(win, { title: "Attach files to the reply", properties: ["openFile", "multiSelections"] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      const token = require("node:crypto").randomUUID();
      picked.set(token, p);
      return { token, name: path.basename(p) };
    });
  });
  ipcMain.handle("messages:waiting", guard(() => inbox.listWaiting(dataDir())));
  ipcMain.handle("messages:list", () => inbox.listMessages(dataDir()));
  ipcMain.handle("messages:get", (_e, id) => inbox.loadMessage(dataDir(), String(id)));
  ipcMain.handle("messages:check", guard(() => inbox.checkInbox(dataDir())));
  ipcMain.handle(
    "messages:reply",
    guard((_e, id, text, tokens) => {
      const files = (Array.isArray(tokens) ? tokens : []).map((t) => picked.get(String(t))).filter(Boolean);
      return inbox.sendReply(dataDir(), String(id), String(text || ""), files);
    }),
  );
  ipcMain.handle("messages:reveal", (_e, id, part) => {
    const p = inbox.attachmentPath(dataDir(), String(id), Number(part));
    if (!p) return false;
    shell.showItemInFolder(p);
    return true;
  });
  ipcMain.handle("messages:image", (_e, id, part) => inbox.imageDataUrl(dataDir(), String(id), Number(part)));
  ipcMain.handle("messages:open", async (_e, id, part) => {
    const p = inbox.attachmentPath(dataDir(), String(id), Number(part));
    if (!p) return false;
    // Images open in the default viewer; anything else is shown in Finder,
    // never run.
    if (!inbox.imageDataUrl(dataDir(), String(id), Number(part))) {
      shell.showItemInFolder(p);
      return true;
    }
    return (await shell.openPath(p)) === "";
  });
  ipcMain.handle("messages:markRead", (_e, id) => inbox.markRead(dataDir(), String(id)));
  ipcMain.handle("app:badge", (_e, n) => {
    const count = Math.max(0, Math.min(9999, Number(n) || 0));
    app.setBadgeCount(count);
    return count;
  });
  ipcMain.handle("app:info", () => ({ version: app.getVersion(), store: path.join(dataDir(), "inbox"), config: inbox.configFile() }));
  ipcMain.handle("store:reveal", () => {
    shell.openPath(path.join(dataDir(), "inbox"));
    return true;
  });
}

app.whenReady().then(() => {
  // No remote content: only the app's own files load, and no permission is granted.
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    cb({ cancel: !details.url.startsWith("file://") && !details.url.startsWith("devtools://") });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  registerIpc();
  // The packaged app takes its icon from the bundle; in development, show
  // the Nightside icon in the dock instead of the Electron one.
  if (process.platform === "darwin" && !app.isPackaged) {
    app.dock.setIcon(path.join(__dirname, "..", "build", "icon.png"));
  }
  createWindow();
  if (SMOKE) {
    setTimeout(async () => {
      try {
        const state = await win.webContents.executeJavaScript(
          `({ items: document.querySelectorAll('#list li').length, status: document.getElementById('status').textContent, error: document.getElementById('error').textContent, title: document.querySelector('h1').textContent })`,
        );
        console.log(`[smoke] ${JSON.stringify(state)}`);
        if (process.env.NIGHTSIDE_CLIENT_SHOT) {
          await win.webContents.executeJavaScript(
            `(document.querySelector('#list li:last-child') || document.body).click()`,
          );
          await new Promise((r) => setTimeout(r, 800));
          const img = await win.webContents.capturePage();
          require("node:fs").writeFileSync(process.env.NIGHTSIDE_CLIENT_SHOT, img.toPNG());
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
