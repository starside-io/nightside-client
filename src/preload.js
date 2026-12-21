"use strict";

const { contextBridge, ipcRenderer } = require("electron");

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
});
