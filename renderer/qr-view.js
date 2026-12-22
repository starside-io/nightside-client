// QR codes: the viewer that shows a sealed message or a drop's address card
// as codes (docs/specs/18-qr-show.md), and the reader that rebuilds them from
// pictures or the camera (docs/specs/19-qr-read.md).
//
// Loaded after app.js and uses its helpers ($, el, api, showError, ...).
// The codes are SVG files the command line drew; they are shown as images,
// never as markup in the page. Camera pictures are read from the video in
// memory and handed to the decoder; none is ever saved.

"use strict";

(() => {
  const PLAY_DEFAULT = 0.8;
  const CAMERA_GAP_MS = 120;

  // ---------- small DOM helpers ----------

  function button(text, cls, onClick) {
    const b = el("button", cls || "", text);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  function overlay(id, title) {
    const back = el("div", "qr-back");
    back.id = id;
    back.hidden = true;
    const box = el("div", "qr-box");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    const head = el("header", "qr-head");
    const h = el("h2", "", title);
    h.id = `${id}-title`;
    box.setAttribute("aria-labelledby", h.id);
    const close = button("Close", "primary");
    head.append(h, el("span", "grow"), close);
    const body = el("div", "qr-body");
    box.append(head, body);
    back.append(box);
    document.body.append(back);
    return { back, box, head, h, close, body };
  }

  function card(cls, title, text) {
    const c = el("div", `card ${cls || ""}`);
    if (title) c.append(el("h3", "", title));
    if (text) c.append(el("p", "", text));
    return c;
  }

  const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many || `${one}s`}`);

  // ---------- the viewer (spec 18) ----------

  const V = overlay("qr-viewer", "Show as QR codes");
  let view = null; // { id, kind, counts, receipt, density, codes, at, playing, timer, speed }

  const intro = el("div", "qr-intro");
  const stage = el("div", "qr-stage");
  const codeImg = el("img", "qr-code");
  codeImg.alt = "";
  stage.append(codeImg);
  const foot = el("footer", "qr-foot");
  V.body.append(intro, stage, foot);

  const which = el("span", "qr-which");
  which.setAttribute("aria-live", "polite");
  const prev = button("Previous", "", () => step(-1));
  const play = button("Play", "", () => setPlaying(!view.playing));
  const next = button("Next", "", () => step(1));
  const speedLabel = el("label", "qr-speed");
  const speed = el("input");
  speed.type = "range";
  speed.min = "0.3";
  speed.max = "3";
  speed.step = "0.1";
  speed.value = String(PLAY_DEFAULT);
  const speedText = el("span", "", `${PLAY_DEFAULT} s`);
  speedLabel.append(el("span", "", "Speed"), speed, speedText);
  const density = el("div", "qr-density");
  density.setAttribute("role", "radiogroup");
  density.setAttribute("aria-label", "How much each code holds");
  const most = button("Most data", "", () => useDensity("most"));
  const easier = button("Easier to scan", "", () => useDensity("easier"));
  most.setAttribute("role", "radio");
  easier.setAttribute("role", "radio");
  density.append(most, easier);
  const saveBtn = button("Save for printing...", "", () => savePrint());
  const saved = el("span", "saved-note");
  saved.setAttribute("role", "status");
  foot.append(which, prev, play, next, speedLabel, el("span", "grow"), density, saveBtn, saved);

  speed.addEventListener("input", () => {
    speedText.textContent = `${Number(speed.value).toFixed(1)} s`;
    if (view && view.playing) setPlaying(true);
  });

  function what(kind) {
    return kind === "descriptor" ? "your drop's address card" : "this sealed message";
  }

  /** Opens the viewer for a source token (a sealed file, a dropped file, a lookup). */
  async function show(token, name) {
    return open(api.qrPrepare(token), name);
  }

  async function open(pending, name) {
    setStatus("Making the codes...");
    let r;
    try {
      r = await pending;
    } finally {
      setStatus("");
    }
    if (!r || r.cancelled || r.locked) return;
    if (!r.ok) return showError(r.error);
    if (!$("inspector").hidden) closeInspector();
    view = { id: r.view, kind: r.kind, counts: r.counts, receipt: r.receipt, density: "most", codes: [], at: 0, playing: false, timer: null, name: name || r.name };
    V.h.textContent = r.kind === "descriptor" ? "Your drop's address card as QR codes" : "Sealed message as QR codes";
    paintIntro();
    intro.hidden = false;
    stage.hidden = true;
    foot.hidden = true;
    V.back.hidden = false;
    V.close.focus();
  }

  function paintIntro() {
    const c = view.counts;
    const lead = el(
      "p",
      "lead",
      c.most === c.easier
        ? `${what(view.kind)[0].toUpperCase()}${what(view.kind).slice(1)} fits in ${plural(c.most, "code")}.`
        : `${what(view.kind)[0].toUpperCase()}${what(view.kind).slice(1)} needs ${plural(c.most, "code")} with Most data, or ${plural(c.easier, "code")} with Easier to scan.`,
    );
    const how = el(
      "p",
      "hint",
      view.kind === "descriptor"
        ? "Someone who wants to write to you scans the codes with the Nightside app, in any order. Tell them to check your fingerprint too: a code on a screen or on paper can be swapped."
        : "The person who reads it scans the codes with the Nightside app, in any order. Only the owner's key opens the message; the codes show nothing of what it says.",
    );
    const cards = el("div", "choice-cards");
    for (const [value, title, small] of [
      ["most", "Most data", `${plural(c.most, "code")}. Fewest codes, each one dense. Best on a clean screen held close to the camera.`],
      ["easier", "Easier to scan", `${plural(c.easier, "code")}. Simpler codes, for older phones or a camera that struggles.`],
    ]) {
      const label = el("label", "choice-card");
      const input = el("input");
      input.type = "radio";
      input.name = "qr-density";
      input.value = value;
      input.checked = value === view.density;
      input.addEventListener("change", () => (view.density = value));
      const span = el("span");
      span.append(el("b", "", title), el("small", "", small));
      label.append(input, span);
      cards.append(label);
    }
    const nodes = [lead, how, cards];
    if (view.receipt) {
      nodes.push(
        card(
          "warn",
          "Receipt words do not travel with codes",
          "This message carries receipt words. They only work once the message reaches a drop, which codes alone never do. Whoever reads the codes can still carry the message to the drop.",
        ),
      );
    }
    const row = el("div", "row");
    row.append(
      button("Show the codes", "primary", () => startCodes()),
      button("Save for printing...", "", () => savePrint()),
    );
    const note = el("p", "hint", `Printed codes use stronger error correction, so paper that gets folded still scans: ${plural(c.print, "code")} for printing.`);
    const savedHere = el("p", "saved-note qr-intro-saved");
    savedHere.setAttribute("role", "status");
    nodes.push(row, savedHere, note);
    intro.replaceChildren(...nodes);
  }

  async function startCodes() {
    intro.hidden = true;
    stage.hidden = false;
    foot.hidden = false;
    await useDensity(view.density);
  }

  async function useDensity(d) {
    if (!view) return;
    const keepPlaying = view.playing;
    setPlaying(false);
    const r = await api.qrCodes(view.id, d);
    if (!view) return;
    if (!r.ok) return showError(r.error);
    view.density = d;
    view.codes = r.codes.map((c) => ({ ...c, url: `data:image/svg+xml;base64,${btoa(c.svg)}`, modules: Number((c.svg.match(/viewBox="0 0 (\d+) /) || [])[1]) || 0 }));
    view.at = Math.min(view.at, view.codes.length - 1);
    most.setAttribute("aria-checked", String(d === "most"));
    easier.setAttribute("aria-checked", String(d === "easier"));
    most.classList.toggle("on", d === "most");
    easier.classList.toggle("on", d === "easier");
    const one = view.codes.length <= 1;
    prev.disabled = one;
    next.disabled = one;
    play.disabled = one;
    speed.disabled = one;
    paintCode();
    if (keepPlaying && !one) setPlaying(true);
  }

  /** The code as large as the window's shorter side allows, whole pixels per module. */
  function fitCode() {
    if (!view || stage.hidden || !view.codes.length) return;
    const c = view.codes[view.at];
    const room = Math.max(120, Math.floor(Math.min(stage.clientWidth, stage.clientHeight)));
    const per = c.modules ? Math.max(1, Math.floor((room * devicePixelRatio) / c.modules)) / devicePixelRatio : 0;
    const size = per ? Math.floor(per * c.modules) : room;
    codeImg.style.width = `${size}px`;
    codeImg.style.height = `${size}px`;
  }

  function paintCode() {
    const c = view.codes[view.at];
    if (!c) return;
    codeImg.src = c.url;
    codeImg.alt = `QR code ${c.index} of ${c.count}`;
    which.textContent = `Code ${c.index} of ${c.count}`;
    fitCode();
  }

  function step(d) {
    if (!view || !view.codes.length) return;
    view.at = (view.at + d + view.codes.length) % view.codes.length;
    paintCode();
  }

  function setPlaying(on) {
    if (!view) return;
    clearInterval(view.timer);
    view.timer = null;
    view.playing = Boolean(on) && view.codes.length > 1;
    play.textContent = view.playing ? "Pause" : "Play";
    if (view.playing) view.timer = setInterval(() => step(1), Math.round(Number(speed.value) * 1000));
  }

  async function savePrint() {
    if (!view) return;
    setPlaying(false);
    const r = await api.qrSave(view.id);
    const note = intro.hidden ? saved : intro.querySelector(".qr-intro-saved");
    if (!r || r.cancelled) return;
    if (!r.ok) return showError(r.error);
    note.replaceChildren(
      document.createTextNode(`Saved ${plural(r.count, "code")} for printing in the folder "${r.folder}". `),
      button("Show in Finder", "link", () => api.qrReveal(view.id)),
    );
  }

  async function closeViewer() {
    if (!view) return;
    setPlaying(false);
    const id = view.id;
    view = null;
    V.back.hidden = true;
    codeImg.removeAttribute("src");
    intro.replaceChildren();
    saved.textContent = "";
    await api.qrClose(id);
  }

  V.close.addEventListener("click", closeViewer);
  window.addEventListener("resize", fitCode);

  // ---------- the reader (spec 19) ----------

  const R = overlay("qr-reader", "Read QR codes");
  let reader = null; // { camera: { stream, video, canvas, stop } }

  const rLead = el("p", "lead", "Add screenshots or photos of the codes, or hold them up to the camera. The codes can come in any order, and pictures are forgotten once read.");
  const drop = el("div", "qr-drop");
  const dropText = el("p", "", "Drop pictures of the codes here");
  const dropRow = el("div", "row");
  const pickBtn = button("Choose pictures...", "primary", () => pickImages());
  const camBtn = button("Use camera", "", () => (reader && reader.camera ? stopCamera() : startCamera()));
  dropRow.append(pickBtn, camBtn);
  drop.append(dropText, dropRow);
  const camBox = el("div", "qr-camera");
  camBox.hidden = true;
  const video = el("video");
  video.muted = true;
  video.playsInline = true;
  video.setAttribute("aria-label", "Camera picture");
  const camHint = el("p", "hint", "Hold each code steady in the middle of the picture. Nothing from the camera is saved.");
  camBox.append(video, camHint);
  const busyLine = el("p", "lock-busy");
  busyLine.hidden = true;
  busyLine.append(el("span", "spinner"), el("span", "", "Reading the pictures..."));
  const progressBox = el("div", "qr-progress");
  progressBox.setAttribute("aria-live", "polite");
  const notesBox = el("div", "qr-notes");
  const resultBox = el("div", "qr-result");
  R.body.append(rLead, drop, camBox, busyLine, progressBox, notesBox, resultBox);

  async function openReader() {
    if (!R.back.hidden) return;
    const r = await api.qrReadStart();
    if (!r || r.locked) return;
    if (!r.ok) return showError(r.error);
    if (!$("inspector").hidden) closeInspector();
    reader = { camera: null };
    progressBox.replaceChildren();
    notesBox.replaceChildren();
    resultBox.replaceChildren();
    drop.hidden = false;
    camBtn.textContent = "Use camera";
    R.back.hidden = false;
    api.onDropQr((res) => took(res));
    pickBtn.focus();
  }

  async function closeReader() {
    if (R.back.hidden) return;
    stopCamera();
    api.onDropQr(null);
    reader = null;
    R.back.hidden = true;
    progressBox.replaceChildren();
    notesBox.replaceChildren();
    resultBox.replaceChildren();
    await api.qrReadStop();
  }

  async function pickImages() {
    busyLine.hidden = false;
    let r;
    try {
      r = await api.qrPickImages();
    } finally {
      busyLine.hidden = true;
    }
    took(r);
  }

  function paintProgress(sets) {
    progressBox.replaceChildren(
      ...sets.map((s) => {
        const box = el("div", "card qr-set");
        box.append(el("h3", "", s.kind === "descriptor" ? "A drop address card" : "A sealed message"));
        const grid = el("div", "qr-grid");
        grid.setAttribute("aria-hidden", "true");
        const missing = new Set(s.missing);
        for (let i = 1; i <= s.count; i++) {
          const cell = el("span", missing.has(i) ? "" : "got", String(i));
          cell.title = missing.has(i) ? `Code ${i} is still missing` : `Code ${i} is read`;
          grid.append(cell);
        }
        box.append(grid, el("p", "", s.line));
        return box;
      }),
    );
  }

  function paintNotes(r) {
    const notes = [];
    for (const im of r.images || []) {
      if (im.problem) notes.push(el("li", "", `${im.name}: ${im.problem}`));
      else notes.push(el("li", "", `${im.name}: ${plural(im.codes, "code")} found.`));
    }
    if (r.damaged) notes.push(el("li", "", r.damaged === 1 ? "One code was not read cleanly. Scan it again." : `${r.damaged} codes were not read cleanly. Scan them again.`));
    if (r.dropped) notes.push(el("li", "warn-text", "Some codes did not fit together, so they were all cleared. Scan every code of that message again."));
    if (r.other) notes.push(el("li", "", r.other === 1 ? "One code was not a Nightside code and was skipped." : `${r.other} codes were not Nightside codes and were skipped.`));
    if (notes.length) {
      const ul = el("ul", "qr-note-list");
      ul.append(...notes);
      notesBox.replaceChildren(ul);
    }
    if ((r.addresses || []).length && !resultBox.querySelector(".qr-address")) {
      const a = r.addresses[r.addresses.length - 1];
      const c = card("soft qr-address", "This code holds a drop address", a);
      const row = el("div", "row");
      row.append(
        button("Look it up", "", async () => {
          await closeReader();
          openLookup(a);
        }),
      );
      c.append(row);
      resultBox.append(c);
    }
  }

  // Pictures dropped on the reader: the preload sends them on; show that they are being read.
  window.addEventListener("drop", () => {
    if (!R.back.hidden) busyLine.hidden = false;
  });

  function took(r) {
    if (r && !r.camera) busyLine.hidden = true;
    if (!r || r.cancelled || r.locked) return;
    if (!r.ok) return showError(r.error);
    if (r.busy || r.none) return;
    // A new set started after one was read: the old result goes.
    if ((r.sets || []).length) for (const c of resultBox.querySelectorAll(".card:not(.qr-address)")) c.remove();
    paintProgress(r.sets || []);
    paintNotes(r);
    if (r.done) done(r.done);
  }

  function goToMessage(inboxId, id) {
    leaveSent();
    scope.inboxId = inboxId;
    scope.filter = "inbox";
    scope.query = "";
    $("search").value = "";
    selected = new Set([`${inboxId}/${id}`]);
    anchor = selected.values().next().value;
    paintFilters();
    showView("inbox");
    loadList();
  }

  function done(d) {
    stopCamera();
    if (d.kind === "descriptor") {
      if (d.error) {
        resultBox.replaceChildren(card("bad", d.error.title, d.error.detail));
        return;
      }
      closeReader().then(() => showFoundCard(d.found));
      return;
    }
    const c = el("div");
    const row = el("div", "row");
    if (d.opened || d.already) {
      const o = d.opened || d.already;
      c.className = "card ok";
      c.append(el("h3", "", d.opened ? "The message is read" : "You already have this message"));
      c.append(el("p", "", d.opened ? `It is in your inbox ${o.name}, with your other messages.` : `It is in your inbox ${o.name}, so it was not added again.`));
      if (d.noTrace) c.append(el("p", "hint", "No-trace mode is on, so it is kept until the app quits. Save the sealed message to keep it."));
      row.append(
        button("Open the message", "primary", async () => {
          await closeReader();
          goToMessage(o.inboxId, o.id);
        }),
      );
      row.append(button("Save the sealed message...", "", () => saveRebuilt(d.token, c)));
    } else if (d.burned) {
      c.className = "card warn";
      c.append(el("h3", "", "You burned this message before"));
      c.append(el("p", "", `It was in your inbox ${d.burned.name} and was burned after reading, so it is not opened again.`));
    } else {
      c.className = "card warn";
      c.append(el("h3", "", "Every code is read, but none of your keys opens this message"));
      const why = {
        "no-inbox": "Set up the inbox it was written to first, then read the codes again. Or save it for later.",
        scratch: d.error ? `${d.error.title} ${d.error.detail}` : "",
        unreadable: "The rebuilt file is not a sealed message this app can read.",
      }[d.reason];
      c.append(el("p", "", why || "It may be for someone else, or for an inbox this app does not have. You can save it, or look at what it shows from the outside."));
      row.append(button("Save the sealed message...", "primary", () => saveRebuilt(d.token, c)));
      row.append(
        button("Inspect", "", async () => {
          openInspector(await api.inspectOpen(d.token, false), { token: d.token });
        }),
      );
    }
    c.append(row);
    resultBox.replaceChildren(c);
    const first = row.querySelector("button");
    if (first) first.focus();
  }

  async function saveRebuilt(token, where) {
    const r = await api.qrSaveRebuilt(token);
    if (!r || r.cancelled) return;
    if (!r.ok) return showError(r.error);
    const note = el("p", "saved-note", `Saved as ${r.file}.`);
    where.append(note);
  }

  /** A drop address card read from codes, in the address lookup (spec 10). */
  function showFoundCard(r) {
    openLookup();
    lookupReset();
    $("lookup-address").value = r.address || "";
    found = r;
    if (r.contact && r.contact.status === "changed") return showChanged(r);
    renderLookup(r);
    $("lookup-dns").hidden = false;
    $("lookup-dns").textContent =
      "Read from QR codes. A code on a screen or on paper can be swapped by anyone who can reach it: before writing anything sensitive, check this fingerprint with the owner another way.";
  }

  // ---------- camera ----------

  async function startCamera() {
    if (!reader) return;
    const ok = await api.qrCamera();
    if (!ok || !ok.ok) return ok && showError(ok.error);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: "environment" } });
    } catch (err) {
      return showError({
        title: "The camera could not be started.",
        detail: /NotFound|Overconstrained/i.test(String(err && err.name)) ? "No camera was found. Add screenshots or photos of the codes instead." : "Another app may be using it, or the camera is not allowed. Add screenshots or photos of the codes instead.",
        raw: "",
      });
    }
    if (!reader) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    video.srcObject = stream;
    await video.play().catch(() => {});
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const cam = { stream, stopped: false };
    reader.camera = cam;
    camBox.hidden = false;
    camBtn.textContent = "Stop camera";
    const loop = async () => {
      if (cam.stopped) return;
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (w && h) {
        // At most 1280 pixels wide: large enough for dense codes, small enough to pass quickly.
        const s = Math.min(1, 1280 / w);
        canvas.width = Math.round(w * s);
        canvas.height = Math.round(h * s);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        let r;
        try {
          r = await api.qrFrame({ width: img.width, height: img.height, data: img.data });
        } catch {
          r = null;
        }
        img.data.fill(0);
        if (cam.stopped) return;
        took(r);
      }
      setTimeout(loop, CAMERA_GAP_MS);
    };
    loop();
  }

  function stopCamera() {
    if (!reader || !reader.camera) return;
    reader.camera.stopped = true;
    for (const t of reader.camera.stream.getTracks()) t.stop();
    reader.camera = null;
    video.pause();
    video.srcObject = null;
    camBox.hidden = true;
    camBtn.textContent = "Use camera";
  }

  R.close.addEventListener("click", closeReader);

  // ---------- keys: the open viewer or reader takes them first ----------

  document.addEventListener(
    "keydown",
    (e) => {
      const viewerOpen = !V.back.hidden;
      const readerOpen = !R.back.hidden;
      if ((!viewerOpen && !readerOpen) || !$("dialog").hidden || !$("inspector").hidden) return;
      if (e.metaKey || e.ctrlKey) return;
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        if (viewerOpen) closeViewer();
        else closeReader();
        return;
      }
      if (!viewerOpen || !view || stage.hidden) return;
      if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
      else if (e.key === " " && document.activeElement.tagName !== "BUTTON") setPlaying(!view.playing);
      else return;
      e.preventDefault();
    },
    true,
  );

  // ---------- hooks for app.js ----------

  /** "Show as QR codes" in the inspector, for sealed messages and address cards. */
  function inspectorHook(insp) {
    const foot = document.querySelector(".insp-foot");
    let b = $("insp-qr");
    if (!b) {
      b = button("Show as QR codes", "", () => {
        if (b.dataset.token) show(b.dataset.token);
      });
      b.id = "insp-qr";
      foot.append(b);
    }
    const ids = insp && insp.tabs ? insp.tabs.map((t) => t.id) : [];
    const can = Boolean(insp && insp.token && !insp.stored && (ids.includes("descriptor") || (ids.includes("header") && ids.includes("manifest"))));
    b.hidden = !can;
    b.dataset.token = can ? insp.token : "";
  }

  /** After "Seal to a file instead": show the sealed file as codes. */
  function composeHook(token) {
    let row = $("compose-done-qr");
    if (!row) {
      row = el("div", "card soft");
      row.id = "compose-done-qr";
      row.append(
        el("h3", "", "No network where it goes?"),
        el("p", "", "Show the sealed message as QR codes, for a phone camera or for printing."),
      );
      const b = button("Show as QR codes", "", () => {
        if (row.dataset.token) show(row.dataset.token);
      });
      row.append(b);
      $("compose-done-text").after(row);
    }
    row.hidden = !token;
    row.dataset.token = token || "";
  }

  /** In Settings, Share: the drop's address card as codes. */
  function shareHook(ib) {
    let b = $("share-qr-codes");
    if (!b) {
      b = button("Show my drop's address card as QR codes", "", () => {
        if (b.dataset.inbox) open(api.qrShare(b.dataset.inbox));
      });
      b.id = "share-qr-codes";
      $("share-actions").append(b);
    }
    b.hidden = !ib || ib.source !== "drop";
    b.dataset.inbox = ib ? ib.id : "";
  }

  window.qrView = { show, openReader, closeReader, inspectorHook, composeHook, shareHook };
})();
