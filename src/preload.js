"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("nightside", {
  getConfig: () => ipcRenderer.invoke("config:get"),
  setConfig: (cfg) => ipcRenderer.invoke("config:set", cfg),
  pickKeyFile: () => ipcRenderer.invoke("config:pickKey"),
  list: () => ipcRenderer.invoke("messages:list"),
  get: (id) => ipcRenderer.invoke("messages:get", id),
  check: () => ipcRenderer.invoke("messages:check"),
  pickFolder: () => ipcRenderer.invoke("config:pickFolder"),
  pickReplyFiles: () => ipcRenderer.invoke("reply:pickFiles"),
  waiting: () => ipcRenderer.invoke("messages:waiting"),
  reply: (id, text, tokens) => ipcRenderer.invoke("messages:reply", id, text, tokens),
  reveal: (id, part) => ipcRenderer.invoke("messages:reveal", id, part),
  image: (id, part) => ipcRenderer.invoke("messages:image", id, part),
  open: (id, part) => ipcRenderer.invoke("messages:open", id, part),
  info: () => ipcRenderer.invoke("app:info"),
  markRead: (id) => ipcRenderer.invoke("messages:markRead", id),
  setBadge: (n) => ipcRenderer.invoke("app:badge", n),
  revealStore: () => ipcRenderer.invoke("store:reveal"),
});
