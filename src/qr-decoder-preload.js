// Preload of the QR decoder window (docs/specs/19-qr-read.md). The page gets
// two calls and nothing else: take a job, give back the texts it found.

"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("decoder", {
  onJob: (fn) => ipcRenderer.on("qr-decoder:job", (_e, job) => fn(job)),
  done: (id, result) => ipcRenderer.send("qr-decoder:done", id, result),
});
