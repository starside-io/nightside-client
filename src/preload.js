"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld("nightside", {
  activity: () => ipcRenderer.send("app:activity"),
  state: call("state:get"),
  verifyInbox: call("inbox:verify"),
  saveInbox: call("inbox:save"),
  duplicateInbox: call("inbox:duplicate"),
  removeInbox: call("inbox:remove"),
  setNetwork: call("app:setNetwork"),
  pickKey: call("pick:key"),
  describeKey: call("pick:describeKey"),
  protectKey: call("pick:protectKey"),
  pickFolder: call("pick:folder"),
  pickReplyFiles: call("pick:replyFiles"),
  list: call("messages:list"),
  get: call("messages:get"),
  flags: call("messages:flags"),
  check: call("messages:check"),
  waiting: call("messages:waiting"),
  reply: call("messages:reply"),
  image: call("files:image"),
  text: call("files:text"),
  reveal: call("files:reveal"),
  open: call("files:open"),
  copy: call("clipboard:write"),
  openDocs: call("app:openDocs"),
  revealStore: call("store:reveal"),
  burn: call("messages:burn"),
  lockNow: call("lock:now"),
  unlock: call("lock:passphrase"),
  unlockTouchId: call("lock:touchId"),
  setEncryption: call("privacy:encryption"),
  setLock: call("privacy:lock"),
  setNoTrace: call("privacy:noTrace"),
  // Progress of converting the store: { what, done, total }. No message content.
  onProgress: (fn) => ipcRenderer.on("privacy:progress", (_e, p) => fn({ what: p.what, done: p.done, total: p.total })),

  // Tor (spec 09)
  torState: call("tor:state"),
  setTor: call("tor:set"),
  openTorDownload: call("app:openTorDownload"),
  checkTor: call("tor:check"),
  onTor: (fn) => ipcRenderer.on("tor:changed", (_e, t) => fn(t)),
  busyState: call("busy:get"),
  onBusy: (fn) => ipcRenderer.on("busy:changed", (_e, b) => fn(b)),
  // Address lookup (spec 10)
  lookup: call("lookup:run"),
  // Contacts (spec 11)
  contacts: call("contacts:state"),
  createContactsVault: call("contacts:create"),
  unlockContacts: call("contacts:unlock"),
  addContact: call("contacts:add"),
  updateContact: call("contacts:update"),
  removeContact: call("contacts:remove"),
  acceptContactKey: call("contacts:accept"),
  exportContacts: call("contacts:export"),
  importContacts: call("contacts:import"),
  onVaultLocked: (fn) => ipcRenderer.on("vault:locked", () => fn()),
  // Fingerprint card (spec 12)
  shareCard: call("share:card"),
  saveCardPng: call("share:savePng"),
  saveChartSvg: call("share:saveSvg"),
  // Drop health (spec 13)
  health: call("health:run"),
  // Envelope inspector (spec 14)
  inspectOpen: call("inspect:open"),
  inspectPick: call("inspect:pick"),
  inspectKey: call("inspect:key"),
  inspectMessage: call("inspect:message"),
  // Files dropped onto the window are inspected. The path goes from here to
  // the main process; the page only gets the result.
  onDropInspect: (fn) => {
    dropHandler = fn;
  },
  // Compose (spec 15), sent box (16) and replies (17). Receipt words reach
  // the page only from revealWords (after Touch ID or the passphrase) and,
  // in no-trace mode, once in the answer of a send.
  composeLookup: call("compose:lookup"),
  pickComposeFiles: call("compose:pickFiles"),
  send: call("compose:send"),
  seal: call("compose:seal"),
  sentVault: call("sent:vault"),
  sentList: call("sent:list"),
  sentGet: call("sent:get"),
  sentSeen: call("sent:seen"),
  sentCheck: call("sent:check"),
  sentAutoCheck: call("sent:autoCheck"),
  revealWords: call("sent:reveal"),
  copySecret: call("clipboard:secret"),
  importReceipt: call("sent:import"),
  removeSent: call("sent:remove"),
  resumeSent: call("sent:resume"),
  discardSent: call("sent:discard"),
  openSentFile: call("sent:openFile"),
  setKeepCopy: call("sent:setKeepCopy"),
  onSentChanged: (fn) => ipcRenderer.on("sent:changed", () => fn()),
  // New drop wizard (spec 20). The page gets a token for the drop being made, never its paths.
  newDropPresets: call("newdrop:presets"),
  newDropFolder: call("newdrop:folder"),
  newDropMakeKey: call("newdrop:makeKey"),
  newDropSign: call("newdrop:sign"),
  newDropDns: call("newdrop:dns"),
  newDropReveal: call("newdrop:reveal"),
  newDropDocs: call("newdrop:docs"),
  newDropInbox: call("newdrop:inbox"),
  newDropForget: call("newdrop:forget"),
  // Menu
  onMenu: (fn) => ipcRenderer.on("menu", (_e, action) => fn(String(action))),
  setMenuContext: (ctx) => ipcRenderer.send("menu:context", { message: Boolean(ctx && ctx.message) }),
  // QR codes (specs 18 and 19). Camera frames go to the main process as
  // pixels; pictures dropped on the reader as paths, like the inspector's.
  qrPrepare: call("qr:prepare"),
  qrShare: call("qr:share"),
  qrCodes: call("qr:codes"),
  qrSave: call("qr:save"),
  qrReveal: call("qr:reveal"),
  qrClose: call("qr:close"),
  qrReadStart: call("qr:readStart"),
  qrReadStop: call("qr:readStop"),
  qrPickImages: call("qr:pickImages"),
  qrFrame: (f) => ipcRenderer.invoke("qr:frame", { width: f.width, height: f.height, data: f.data }),
  qrCamera: call("qr:camera"),
  qrSaveRebuilt: call("qr:saveRebuilt"),
  // While the reader is open, files dropped on the window go to it instead of the inspector.
  onDropQr: (fn) => {
    qrDropHandler = typeof fn === "function" ? fn : null;
  },
  onAppError: (fn) => ipcRenderer.on("app:error", (_e, e) => fn({ title: String(e.title || ""), detail: String(e.detail || ""), raw: "" })),
});

let dropHandler = null;
let qrDropHandler = null;
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  if (qrDropHandler) {
    const paths = [...((e.dataTransfer && e.dataTransfer.files) || [])].map((f) => webUtils.getPathForFile(f)).filter(Boolean);
    const fn = qrDropHandler;
    if (paths.length) ipcRenderer.invoke("qr:dropped", paths).then((r) => fn(r));
    return;
  }
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!file || !dropHandler) return;
  const p = webUtils.getPathForFile(file);
  if (!p) return;
  ipcRenderer.invoke("inspect:dropped", p).then((r) => dropHandler(r));
});
