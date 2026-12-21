"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld("nightside", {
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
});
