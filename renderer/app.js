"use strict";

const api = window.nightside;
const $ = (id) => document.getElementById(id);

let st = null; // public state from the main process
let scope = { inboxId: null, filter: "inbox", query: "" };
let items = [];
let terms = [];
let selected = new Set(); // refs "inboxId/id"
let anchor = null; // last single selection, for shift-click
let current = null; // the message shown
let replyFiles = [];
const timers = new Map();

const refOf = (m) => `${m.inboxId}/${m.id}`;
const splitRef = (r) => ({ inboxId: r.slice(0, 6), id: r.slice(7) });

// ---------- helpers ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

function formatFull(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString([], { dateStyle: "full", timeStyle: "short" });
}

function formatSize(n) {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function initials(from) {
  const words = String(from).replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  return (words[0][0] + (words[1] ? words[1][0] : "")).toUpperCase();
}

function avatar(node, from) {
  node.replaceChildren();
  node.classList.toggle("anon", !from);
  if (from) node.textContent = initials(from);
  else {
    const img = el("img");
    img.src = "satellite.svg";
    img.alt = "";
    node.append(img);
  }
}

/** Text with the search terms wrapped in <mark>, built from text nodes only. */
function highlighted(text, cls) {
  const span = el("span", cls);
  const t = String(text);
  if (!terms.length) {
    span.textContent = t;
    return span;
  }
  const lower = t.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  // Folding can change length for some characters; fall back to plain text then.
  if (lower.length !== t.length) {
    span.textContent = t;
    return span;
  }
  let i = 0;
  while (i < t.length) {
    let best = -1;
    let len = 0;
    for (const term of terms) {
      const j = lower.indexOf(term, i);
      if (j !== -1 && (best === -1 || j < best)) {
        best = j;
        len = term.length;
      }
    }
    if (best === -1) {
      span.append(t.slice(i));
      break;
    }
    if (best > i) span.append(t.slice(i, best));
    span.append(el("mark", "", t.slice(best, best + len)));
    i = best + len;
  }
  return span;
}

function showError(err) {
  const box = $("error");
  if (!err) {
    box.hidden = true;
    return;
  }
  const e = typeof err === "string" ? { title: err, detail: "", raw: "" } : err;
  $("error-title").textContent = e.title || "Something went wrong.";
  $("error-detail").textContent = e.detail || "";
  $("error-raw").textContent = e.raw || "";
  $("error-raw-box").hidden = !e.raw;
  box.hidden = false;
}

function setStatus(text) {
  $("status").textContent = text || "";
}

function busy(on) {
  document.body.classList.toggle("busy", on);
}

// The satellite talks to the planet while the drop is being asked, also for
// background checks that do not lock the buttons. A short flash when news landed.
let signals = 0;
function signal(on) {
  signals = Math.max(0, signals + (on ? 1 : -1));
  document.body.classList.toggle("signalling", signals > 0);
}
function arrived() {
  document.body.classList.remove("arrived");
  void document.body.offsetWidth;
  document.body.classList.add("arrived");
  setTimeout(() => document.body.classList.remove("arrived"), 1600);
}

function inboxName(id) {
  const r = (st.rows || []).find((x) => x.id === id);
  return r ? r.name : "";
}

/** A small in-page confirm dialog. Resolves true when confirmed. */
function confirmDialog({ title, text, ok, danger, extra }) {
  return new Promise((resolve) => {
    $("dialog-title").textContent = title;
    $("dialog-text").textContent = text || "";
    $("dialog-extra").replaceChildren(...(extra ? [extra] : []));
    $("dialog-ok").textContent = ok || "OK";
    $("dialog-ok").classList.toggle("danger", Boolean(danger));
    $("dialog-ok").classList.toggle("primary", !danger);
    $("dialog").hidden = false;
    const prev = document.activeElement;
    $("dialog-cancel").focus();
    const done = (v) => {
      $("dialog").hidden = true;
      $("dialog-ok").onclick = null;
      $("dialog-cancel").onclick = null;
      document.removeEventListener("keydown", onKey, true);
      if (prev && prev.focus) prev.focus();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        done(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    $("dialog-ok").onclick = () => done(true);
    $("dialog-cancel").onclick = () => done(false);
  });
}

// ---------- views ----------

function showView(name) {
  for (const v of ["lock", "welcome", "wizard", "inbox", "settings"]) $(`view-${v}`).hidden = v !== name;
  $("bar-actions").hidden = name === "welcome" || name === "wizard" || name === "lock";
  $("settings-btn").setAttribute("aria-pressed", String(name === "settings"));
  if (name !== "inbox") showError(null);
}

// ---------- inbox switcher ----------

function renderRows() {
  const ul = $("inbox-rows");
  ul.replaceChildren();
  const rows = st.rows || [];
  const live = rows.filter((r) => !r.removed);
  if (scope.inboxId && !rows.some((r) => r.id === scope.inboxId)) scope.inboxId = null;
  if (!scope.inboxId && live.length === 1 && rows.length === 1) scope.inboxId = live[0].id;
  const add = (id, name, unread, cls) => {
    const li = el("li");
    const b = el("button", `inbox-row ${cls || ""}`);
    b.type = "button";
    b.setAttribute("aria-current", String(scope.inboxId === id));
    b.append(el("span", "inbox-name", name));
    if (unread) b.append(el("span", "inbox-count", String(unread)));
    b.addEventListener("click", () => {
      scope.inboxId = id;
      selected.clear();
      renderRows();
      loadList();
    });
    li.append(b);
    ul.append(li);
  };
  if (rows.length > 1) add(null, "All inboxes", rows.reduce((n, r) => n + r.unread, 0), "all");
  for (const r of rows) add(r.id, r.removed ? `${r.name} (removed)` : r.name, r.unread, r.removed ? "removed" : "");
}

// ---------- list ----------

async function loadList() {
  const r = await api.list(scope);
  items = r.items;
  terms = r.terms;
  st.rows = r.rows;
  renderRows();
  // Keep only selections still visible.
  selected = new Set([...selected].filter((ref) => items.some((m) => refOf(m) === ref)));
  renderList();
  await renderDetail();
}

function countLine() {
  const unread = items.filter((m) => !m.read).length;
  const n = items.length;
  const label = scope.query ? (n === 1 ? "1 result" : `${n} results`) : n === 1 ? "1 message" : `${n} messages`;
  return label + (unread && !scope.query ? `  \u00b7  ${unread} unread` : "");
}

function renderList() {
  const list = $("list");
  list.replaceChildren();
  $("count").textContent = countLine();
  $("empty").hidden = items.length > 0;
  $("empty-text").textContent = scope.query
    ? "Nothing matches your search."
    : { inbox: "No messages yet.", starred: "No starred messages.", done: "Nothing marked done.", archived: "Nothing archived.", all: "No messages yet." }[scope.filter];
  const multi = (st.inboxes || []).length > 1 && !scope.inboxId;
  items.forEach((m, i) => {
    const ref = refOf(m);
    const li = el("li");
    li.tabIndex = 0;
    li.dataset.ref = ref;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(selected.has(ref)));
    li.style.animationDelay = `${Math.min(i, 12) * 20}ms`;
    li.classList.toggle("selected", selected.has(ref));
    li.classList.toggle("unread", !m.read);
    li.classList.toggle("is-done", m.done);
    const av = el("div", "avatar");
    av.setAttribute("aria-hidden", "true");
    avatar(av, m.from);
    const main = el("div", "item-main");
    const top = el("div", "item-top");
    const from = highlighted(m.from || "No contact details", "item-from");
    const right = el("span", "item-right");
    if (m.starred) right.append(el("span", "star-mark", "\u2605"));
    right.append(formatTime(m.receivedAt));
    top.append(from, right);
    main.append(top, highlighted(m.preview || "(empty message)", "item-preview"));
    const marks = [];
    if (multi) marks.push(["", inboxName(m.inboxId)]);
    if (m.done) marks.push(["", "Done \u2713"]);
    if (m.attachmentCount) marks.push(["", m.attachmentCount === 1 ? "1 file" : `${m.attachmentCount} files`]);
    if (m.riskyCount) marks.push(["warn", "Check files"]);
    if (m.replied) marks.push(["", "Replied"]);
    if (marks.length) {
      const row = el("div", "item-marks");
      for (const [c, t] of marks) row.append(el("span", c, t));
      main.append(row);
    }
    li.append(av, main);
    li.addEventListener("click", (e) => clickItem(ref, e));
    li.addEventListener("keydown", (e) => listKey(e, li));
    list.append(li);
  });
}

function clickItem(ref, e) {
  if (e.metaKey || e.ctrlKey) {
    if (selected.has(ref)) selected.delete(ref);
    else selected.add(ref);
    anchor = ref;
  } else if (e.shiftKey && anchor) {
    const a = items.findIndex((m) => refOf(m) === anchor);
    const b = items.findIndex((m) => refOf(m) === ref);
    selected = new Set(items.slice(Math.min(a, b), Math.max(a, b) + 1).map(refOf));
  } else {
    selected = new Set([ref]);
    anchor = ref;
  }
  paintSelection();
  renderDetail();
}

function paintSelection() {
  for (const li of $("list").children) {
    const on = selected.has(li.dataset.ref);
    li.classList.toggle("selected", on);
    li.setAttribute("aria-selected", String(on));
  }
}

function listKey(e, li) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    clickItem(li.dataset.ref, e);
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = e.key === "ArrowDown" ? li.nextElementSibling : li.previousElementSibling;
    if (next) {
      next.focus();
      clickItem(next.dataset.ref, { shiftKey: e.shiftKey });
    }
  }
}

// ---------- detail ----------

async function renderDetail() {
  const refs = [...selected];
  $("multi").hidden = refs.length < 2;
  if (refs.length >= 2) {
    $("message").hidden = true;
    $("placeholder").hidden = true;
    $("multi-title").textContent = `${refs.length} messages selected`;
    current = null;
    return;
  }
  if (refs.length === 0) {
    $("message").hidden = true;
    $("placeholder").hidden = false;
    $("placeholder-text").textContent = items.length ? "Select a message to read it." : scope.query ? "Nothing matches your search." : "Waiting for the first message.";
    current = null;
    return;
  }
  const { inboxId, id } = splitRef(refs[0]);
  const m = await api.get(inboxId, id);
  current = m;
  if (!m) {
    $("message").hidden = true;
    $("placeholder").hidden = false;
    return;
  }
  const article = $("message");
  $("placeholder").hidden = true;
  if (article.dataset.ref !== refs[0]) {
    article.hidden = true;
    void article.offsetWidth;
    article.dataset.ref = refs[0];
  }
  article.hidden = false;
  avatar($("msg-avatar"), m.from);
  $("msg-from").textContent = m.from || "No contact details";
  $("msg-meta").textContent = `Received ${formatFull(m.receivedAt)}  \u00b7  ${inboxName(m.inboxId)}`;
  $("msg-meta").title = m.id;
  $("msg-body").replaceChildren(highlighted(m.body || "(empty message)", ""));
  paintActions(m);

  const grid = $("attachment-list");
  grid.replaceChildren(...m.attachments.map((a) => fileTile(m, a)));
  $("attachments").hidden = m.attachments.length === 0;
  const risky = m.attachments.filter((a) => a.risky).length;
  $("risky-note").hidden = risky === 0;
  $("risky-note").textContent =
    risky === 1
      ? "One file could be harmful, so the app will not open it. If you must look at it, do so on a separate computer that holds nothing important."
      : `${risky} files could be harmful, so the app will not open them. If you must look at them, do so on a separate computer that holds nothing important.`;

  if (m.reply) {
    $("replied").hidden = false;
    $("replied-title").textContent = `Replied on ${formatFull(m.reply.sentAt)}`;
    $("replied-text").textContent = m.reply.text;
    const files = m.reply.files || [];
    $("replied-files").hidden = files.length === 0;
    $("replied-files").textContent = files.length ? `Attached: ${files.join(", ")}` : "";
    $("reply-form").hidden = true;
    $("no-reply").hidden = true;
  } else {
    $("replied").hidden = true;
    $("no-reply").hidden = m.canReply;
    const form = $("reply-form");
    if (form.dataset.ref !== refs[0]) {
      $("reply-text").value = "";
      replyFiles = [];
      renderReplyFiles();
      form.dataset.ref = refs[0];
    }
    form.hidden = !m.canReply;
  }

  if (!m.read) await setFlags([refs[0]], { read: true }, true);
}

function paintActions(m) {
  const set = (id, on, onText, offText) => {
    $(id).setAttribute("aria-pressed", String(on));
    $(id).textContent = on ? onText : offText;
  };
  set("act-star", m.starred, "\u2605 Starred", "\u2606 Star");
  set("act-done", m.done, "\u2713 Done", "Mark done");
  set("act-archive", m.archived, "Move to inbox", "Archive");
}

async function setFlags(refs, flags, quiet) {
  const r = await api.flags(refs.map(splitRef), flags);
  st.rows = r.rows;
  for (const u of r.updated) {
    const m = items.find((x) => x.inboxId === u.inboxId && x.id === u.id);
    if (m) Object.assign(m, { read: u.read, starred: u.starred, done: u.done, archived: u.archived });
    if (current && current.inboxId === u.inboxId && current.id === u.id) Object.assign(current, u);
  }
  if (quiet) {
    // Only read changed: update in place, so the list does not replay its entrance.
    for (const li of $("list").children) {
      const m = items.find((x) => refOf(x) === li.dataset.ref);
      if (m) li.classList.toggle("unread", !m.read);
    }
    $("count").textContent = countLine();
    renderRows();
    return;
  }
  // A message that no longer fits the filter leaves the list.
  await loadList();
}

async function toggle(flag) {
  if (!current) return;
  await setFlags([refOf(current)], { [flag]: !current[flag] });
}

function fileTile(m, a) {
  const li = el("li", `file${a.risky ? " risky" : ""}`);
  let thumb;
  if (a.preview && !a.risky) {
    thumb = el("button", "thumb");
    thumb.type = "button";
    thumb.setAttribute("aria-label", `Preview ${a.name}`);
    const img = el("img");
    img.alt = "";
    thumb.append(img);
    api.image(m.inboxId, m.id, a.part).then((url) => url && (img.src = url));
    thumb.addEventListener("click", () => openImage(m, a));
  } else {
    const short = { pdf: "PDF", text: "TEXT", program: "PROGRAM", script: "SCRIPT", archive: "ARCHIVE", office: "OFFICE", image: "IMAGE" }[a.kind] || "FILE";
    thumb = el("div", "thumb doc", a.risky ? `\u26a0 ${short}` : short);
  }
  const info = el("div", "file-info");
  const name = el("span", "file-name", a.name);
  name.title = a.originalName && a.originalName !== a.name ? `Sent as: ${a.originalName}` : a.name;
  info.append(name, el("span", "file-size", `${a.label}  \u00b7  ${formatSize(a.size)}`));
  if (a.risky) info.append(el("p", "file-warn", a.reason));
  if (a.sha256) {
    const h = el("div", "file-hash");
    h.append(el("span", "", `SHA-256 ${a.sha256.slice(0, 12)}\u2026`));
    const copy = el("button", "link small", "Copy");
    copy.type = "button";
    copy.title = "Copy the full SHA-256 fingerprint of this file";
    copy.addEventListener("click", async () => {
      await api.copy(a.sha256);
      copy.textContent = "Copied";
      setTimeout(() => (copy.textContent = "Copy"), 1500);
    });
    h.append(copy);
    info.append(h);
  }
  const actions = el("div", "file-actions");
  const btn = (label, fn) => {
    const b = el("button", "", label);
    b.type = "button";
    b.addEventListener("click", fn);
    actions.append(b);
  };
  if (!a.risky && a.kind === "image" && a.preview) btn("View", () => openImage(m, a));
  if (!a.risky && a.kind === "text") btn("View", () => openText(m, a));
  // With the encrypted or memory store these make a plain copy in memory;
  // without a memory disk they are not offered at all.
  if (st.privacy.canExport) {
    if (!a.risky && (a.kind === "image" || a.kind === "pdf")) btn("Open in Preview", () => openFile(api.open, m.inboxId, m.id, a.part));
    btn("Show in Finder", () => openFile(api.reveal, m.inboxId, m.id, a.part));
  }
  info.append(actions);
  li.append(thumb, info);
  return li;
}

async function openFile(fn, inboxId, id, part) {
  const r = await fn(inboxId, id, part);
  if (r && r.temporary) setStatus("Opened a temporary copy kept in memory. It is removed when the app locks or quits.");
}

// ---------- lightbox ----------

let lightboxFile = null;

async function openImage(m, a) {
  lightboxFile = { inboxId: m.inboxId, id: m.id, part: a.part };
  $("lightbox-name").textContent = a.name;
  $("lightbox-text").hidden = true;
  $("lightbox-img").hidden = false;
  $("lightbox-img").src = (await api.image(m.inboxId, m.id, a.part)) || "";
  $("lightbox-open").hidden = !st.privacy.canExport;
  $("lightbox-finder").hidden = !st.privacy.canExport;
  $("lightbox").hidden = false;
  $("lightbox-close").focus();
}

async function openText(m, a) {
  lightboxFile = { inboxId: m.inboxId, id: m.id, part: a.part };
  const t = await api.text(m.inboxId, m.id, a.part);
  $("lightbox-name").textContent = a.name;
  $("lightbox-img").hidden = true;
  $("lightbox-img").removeAttribute("src");
  $("lightbox-text").hidden = false;
  $("lightbox-text").textContent = t ? t.text + (t.truncated ? "\n\n[The rest of the file is not shown.]" : "") : "";
  $("lightbox-open").hidden = true;
  $("lightbox-finder").hidden = !st.privacy.canExport;
  $("lightbox").hidden = false;
  $("lightbox-close").focus();
}

function closeLightbox() {
  $("lightbox").hidden = true;
  $("lightbox-img").removeAttribute("src");
  $("lightbox-text").textContent = "";
  lightboxFile = null;
}

// ---------- actions ----------

function summarize(results) {
  const added = results.reduce((n, r) => n + (r.added ? r.added.length : 0), 0);
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    const f = failed[0];
    showError({
      title: results.length > 1 ? `${f.name}: ${f.error.title}` : f.error.title,
      detail: f.error.detail + (failed.length > 1 ? ` (${failed.length - 1} more inbox${failed.length > 2 ? "es" : ""} also failed.)` : ""),
      raw: f.error.raw,
    });
  }
  const time = formatTime(new Date().toISOString());
  if (added === 0) return failed.length === results.length ? "" : `No new messages  \u00b7  ${time}`;
  return added === 1 ? "1 new message" : `${added} new messages`;
}

async function check(inboxId, quiet) {
  const btn = $("check");
  if (!quiet) {
    btn.disabled = true;
    busy(true);
    setStatus(inboxId ? `Checking ${inboxName(inboxId)}...` : "Checking for messages...");
    showError(null);
  }
  signal(true);
  try {
    const r = await api.check(inboxId || null);
    st.rows = r.rows;
    if (r.results.some((x) => x.added && x.added.length)) arrived();
    const s = summarize(r.results);
    if (!quiet || r.results.some((x) => x.added && x.added.length)) setStatus(s);
    await loadList();
  } finally {
    signal(false);
    if (!quiet) {
      btn.disabled = false;
      busy(false);
    }
  }
}

function renderReplyFiles() {
  const ul = $("reply-files");
  ul.replaceChildren();
  for (const f of replyFiles) {
    const li = el("li");
    li.append(el("span", "", f.name));
    const b = el("button", "", "\u00d7");
    b.type = "button";
    b.setAttribute("aria-label", `Remove ${f.name}`);
    b.addEventListener("click", () => {
      replyFiles = replyFiles.filter((x) => x.token !== f.token);
      renderReplyFiles();
    });
    li.append(b);
    ul.append(li);
  }
}

async function sendReply(e) {
  e.preventDefault();
  if (!current) return;
  const text = $("reply-text").value;
  if (!text.trim()) return;
  const ok = await confirmDialog({
    title: "Send this reply?",
    text: "A message takes one reply only, and it cannot be changed once sent.",
    ok: "Send reply",
  });
  if (!ok) return;
  const btn = $("send");
  btn.disabled = true;
  busy(true);
  showError(null);
  setStatus("Sending the reply...");
  try {
    const r = await api.reply(current.inboxId, current.id, text, replyFiles.map((f) => f.token));
    if (!r.ok) {
      showError(r.error);
      setStatus("");
    } else {
      setStatus("Reply sent");
      replyFiles = [];
      renderReplyFiles();
      await loadList();
    }
  } finally {
    btn.disabled = false;
    busy(false);
  }
}

// ---------- auto checks ----------

function schedule() {
  for (const t of timers.values()) clearInterval(t);
  timers.clear();
  for (const ib of st.inboxes) {
    if (ib.autoCheckMinutes > 0) timers.set(ib.id, setInterval(() => check(ib.id, true), ib.autoCheckMinutes * 60 * 1000));
  }
}

// ---------- wizard ----------

const STEPS = [
  ["name", "Name"],
  ["source", "Address"],
  ["key", "Key"],
  ["check", "Check"],
  ["after", "Reading"],
  ["done", "Done"],
];
let wz = null;

function startWizard(returnTo) {
  wz = {
    step: 0,
    returnTo,
    data: { name: "", source: "drop", dropUrl: "", folder: "", keyFile: "", afterRead: "keep", checkOnLaunch: true, autoCheckMinutes: 0 },
    key: null,
    doh: "",
    verified: null,
    saved: null,
  };
  $("wiz-name").value = "";
  $("wiz-address").value = "";
  $("wiz-folder").value = "";
  $("wiz-doh").value = st.app.doh || "";
  paintWizDoh();
  paintWizName();
  for (const r of document.querySelectorAll('input[name="wiz-source"]')) r.checked = r.value === "drop";
  for (const r of document.querySelectorAll('input[name="wiz-after"]')) r.checked = r.value === "keep";
  $("wiz-launch").checked = true;
  $("wiz-every").value = "0";
  $("wiz-key-chosen").hidden = true;
  $("wiz-key-warn").hidden = true;
  $("wiz-notrace-hint").hidden = st.privacy.mode !== "memory";
  showView("wizard");
  gotoStep(0);
}

function isNameAddress(s) {
  return /^[^@\s/:]+@[^@\s/]+\.[^@\s/]+$/.test(s);
}

function wizardSync() {
  const src = (document.querySelector('input[name="wiz-source"]:checked') || {}).value || "drop";
  $("wiz-drop-row").hidden = src !== "drop";
  $("wiz-folder-row").hidden = src !== "folder";
  $("wiz-doh-row").hidden = !(src === "drop" && isNameAddress($("wiz-address").value.trim()) && !st.app.doh);
}

function gotoStep(i) {
  wz.step = i;
  const [name] = STEPS[i];
  for (const s of document.querySelectorAll(".wiz-step")) s.hidden = s.dataset.step !== name;
  const ol = $("wiz-steps");
  ol.replaceChildren(
    ...STEPS.map(([, label], k) => {
      const li = el("li", k < i ? "past" : k === i ? "now" : "", label);
      if (k === i) li.setAttribute("aria-current", "step");
      return li;
    }),
  );
  $("wiz-error").hidden = true;
  $("wiz-back").hidden = i === 0 || name === "done";
  $("wiz-cancel").hidden = name === "done";
  $("wiz-next").textContent = name === "after" ? "Save inbox" : name === "done" ? "Open my inbox" : "Continue";
  $("wiz-next").disabled = name === "check";
  wizardSync();
  const section = document.querySelector(`.wiz-step[data-step="${name}"]`);
  const h = section.querySelector("h2");
  if (h) h.focus();
  const first = section.querySelector("input[type=text]:not([readonly])");
  if (first && name !== "check") setTimeout(() => first.focus(), 30);
  if (name === "check") runCheck();
  if (name === "done") renderDone();
}

function wizError(text) {
  $("wiz-error").textContent = text;
  $("wiz-error").hidden = !text;
}

async function wizardNext() {
  const [name] = STEPS[wz.step];
  const d = wz.data;
  if (name === "name") {
    d.name = $("wiz-name").value.trim();
    if (!d.name) return wizError("Give this inbox a name. Anything that helps you recognise it.");
  } else if (name === "source") {
    d.source = (document.querySelector('input[name="wiz-source"]:checked') || {}).value || "drop";
    if (d.source === "drop") {
      d.dropUrl = $("wiz-address").value.trim();
      if (!d.dropUrl) return wizError("Paste the drop address you were given.");
      if (/\s/.test(d.dropUrl)) return wizError("The address cannot contain spaces. Check that it was pasted whole.");
      if (/^http:\/\//i.test(d.dropUrl) && !/\.onion(\/|:|$)/i.test(d.dropUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)/i.test(d.dropUrl)) {
        return wizError("The address must start with https:// (with an s). Plain http is only for onion addresses.");
      }
      if (!/^https?:\/\//i.test(d.dropUrl) && !isNameAddress(d.dropUrl) && !/^ns1:[a-z2-7]{52}@\S+$/i.test(d.dropUrl)) {
        return wizError("That does not look like a drop address. Compare it with the examples above.");
      }
      if (isNameAddress(d.dropUrl) && !st.app.doh) {
        wz.doh = $("wiz-doh").value.trim();
        if (!/^https:\/\//i.test(wz.doh)) return wizError("Pick a secure DNS server for this name address, or paste one that starts with https://");
      }
    } else if (!d.folder) return wizError("Choose the folder that sealed messages are put in.");
    const dup = await api.duplicateInbox({ source: d.source, dropUrl: d.dropUrl, folder: d.folder });
    if (dup) return wizError(`You already have this ${d.source === "drop" ? "drop" : "folder"} as "${dup.name}". Open it from the sidebar, or change it under Settings.`);
  } else if (name === "key") {
    if (!d.keyFile) return wizError("Choose your key file to continue.");
  } else if (name === "after") {
    d.afterRead = (document.querySelector('input[name="wiz-after"]:checked') || {}).value || "keep";
    d.checkOnLaunch = $("wiz-launch").checked;
    d.autoCheckMinutes = Number($("wiz-every").value) || 0;
    $("wiz-next").disabled = true;
    try {
      if (wz.doh && !st.app.doh) {
        const n = await api.setNetwork({ doh: wz.doh, torProxy: st.app.tor.proxy });
        if (!n.ok) return wizError(n.error.title);
        st = n.state;
      }
      const r = await api.saveInbox(d);
      if (!r.ok) return wizError(r.error.title);
      st = r.state;
      wz.saved = r.inbox;
      schedule();
    } finally {
      $("wiz-next").disabled = false;
    }
  } else if (name === "done") {
    return finishWizard();
  }
  gotoStep(wz.step + 1);
}

async function runCheck() {
  const marks = $("wiz-checklist").children;
  for (const li of marks) li.className = "";
  marks[0].className = "doing";
  $("wiz-check-ok").hidden = true;
  $("wiz-check-fail").hidden = true;
  $("wiz-check-lead").textContent = "This takes a few seconds. Nothing is fetched or deleted.";
  $("wiz-next").disabled = true;
  const r = await api.verifyInbox(wz.data, { doh: wz.doh });
  if (r.ok) {
    for (const li of marks) li.className = "ok";
    $("wiz-check-ok").hidden = false;
    $("wiz-check-waiting").textContent =
      r.waiting == null
        ? "The folder and the key are ready."
        : r.waiting === 0
          ? "The drop answered. It holds no messages right now."
          : r.waiting === 1
            ? "The drop answered. One message is waiting for you."
            : `The drop answered. ${r.waiting} messages are waiting for you.`;
    $("wiz-fingerprint").textContent = r.fingerprint.match(/.{1,4}/g).join(" ");
    $("wiz-check-lead").textContent = "Everything checks out.";
    wz.verified = r;
    $("wiz-next").disabled = false;
    $("wiz-next").focus();
    return;
  }
  // Mark how far it got.
  const failAt = r.step === "key" && /does not belong/.test(r.error.title) ? 2 : r.step === "key" ? 0 : 1;
  for (let k = 0; k < marks.length; k++) marks[k].className = k < failAt ? "ok" : k === failAt ? "fail" : "";
  $("wiz-fail-title").textContent = r.error.title;
  $("wiz-fail-detail").textContent = r.error.detail;
  $("wiz-fail-raw").textContent = r.error.raw || "";
  $("wiz-check-fail").hidden = false;
  $("wiz-check-lead").textContent = "Something needs your attention.";
  wz.failStep = r.step === "key" ? 2 : 1;
  $("wiz-fix").focus();
}

function renderDone() {
  const d = wz.data;
  $("wiz-done-lead").textContent =
    wz.verified && wz.verified.waiting
      ? "Open your inbox to collect the messages that are waiting."
      : "Messages will appear here as soon as someone writes to you.";
  const dl = $("wiz-summary");
  dl.replaceChildren();
  const row = (k, v) => dl.append(el("dt", "", k), el("dd", "", v));
  row("Name", d.name);
  row(d.source === "drop" ? "Drop" : "Folder", d.source === "drop" ? d.dropUrl : d.folder);
  row("Key file", wz.key ? `${wz.key.name} in ${wz.key.folder}` : d.keyFile);
  row("After reading", d.afterRead === "keep" ? "Left on the drop until it expires" : "Deleted from the drop");
  row("Checking", (d.checkOnLaunch ? "When the app opens" : "Only when you ask") + (d.autoCheckMinutes ? `, and every ${d.autoCheckMinutes} minutes` : ""));
}

async function finishWizard() {
  const id = wz.saved ? wz.saved.id : null;
  wz = null;
  scope = { inboxId: st.inboxes.length > 1 ? null : id, filter: "inbox", query: "" };
  $("search").value = "";
  paintFilters();
  showView("inbox");
  await loadList();
  if (id) await check(id);
}

async function cancelWizard() {
  const d = wz.data;
  const typed = $("wiz-name").value || $("wiz-address").value || d.folder || d.keyFile;
  if (typed) {
    const ok = await confirmDialog({ title: "Stop setting up this inbox?", text: "Nothing has been saved yet.", ok: "Stop", danger: true });
    if (!ok) return;
  }
  const back = wz.returnTo;
  wz = null;
  if (back === "settings") openSettings();
  else if (st.inboxes.length === 0) showView("welcome");
  else {
    showView("inbox");
    loadList();
  }
}

function showKey(info) {
  wz.key = info;
  wz.data.keyFile = info.path;
  $("wiz-key-chosen").hidden = false;
  $("wiz-key-name").textContent = info.name;
  $("wiz-key-folder").textContent = `in ${info.folder}`;
  $("wiz-pick-key").textContent = "Choose another file";
  $("wiz-pick-key").classList.remove("primary");
  const warn = $("wiz-key-warn");
  const notes = [];
  if (info.synced && info.synced !== "maybe") {
    notes.push(`This key is in ${info.synced}, so a copy of it is stored on that company's servers. Consider moving it to a folder on this Mac only, such as ~/.nightside.`);
  } else if (info.synced === "maybe") {
    notes.push("This key is in Desktop or Documents. If iCloud syncs those folders on this Mac, a copy of the key is stored on Apple's servers. A folder such as ~/.nightside is safer.");
  }
  if (info.openToOthers) notes.push("Other accounts on this Mac can read this file, so the Nightside tools will refuse it. Make it private to fix that.");
  warn.hidden = notes.length === 0;
  warn.replaceChildren(el("h3", "", "Worth a look"), ...notes.map((n) => el("p", "", n)));
  if (info.openToOthers) {
    const fix = el("button", "primary", "Make it private");
    fix.type = "button";
    fix.addEventListener("click", async () => {
      const r = await api.protectKey(info.path);
      if (r && r.ok) showKey(r.info);
      else wizError("The key file could not be changed. It may belong to another account on this Mac.");
    });
    warn.append(fix);
  }
}

// ---------- settings ----------

let editing = null; // inbox being edited

function showPane(name) {
  const menu = name === "edit" ? "inboxes" : name;
  for (const b of document.querySelectorAll("#settings-menu button")) {
    if (b.dataset.section === menu) b.setAttribute("aria-current", "true");
    else b.removeAttribute("aria-current");
  }
  for (const p of document.querySelectorAll(".pane")) p.hidden = p.dataset.pane !== name;
}

async function openSettings(pane) {
  st = await api.state();
  renderInboxCards();
  $("net-doh").value = st.app.doh || "";
  $("net-tor").value = st.app.tor.proxy || "";
  paintNetDoh();
  $("net-error").hidden = true;
  $("net-note").textContent = "";
  const pm = st.privacy.mode;
  $("store-lead").textContent =
    pm === "memory"
      ? "No-trace mode: messages are kept in memory only, and nothing from this session is stored on this Mac."
      : pm === "encrypted"
        ? "Messages are kept on this Mac, sealed with your passphrase. The files in this folder cannot be read without it."
        : "Messages are kept on this Mac, one folder each. Back the folder up; the app never deletes anything in it unless you remove an inbox and ask it to.";
  $("store-path").hidden = pm === "memory";
  $("open-store").hidden = pm === "memory";
  $("store-path").textContent = st.paths.store;
  paintPrivacy();
  $("config-path").textContent = st.paths.config;
  $("app-version").textContent = `Nightside Client ${st.version}`;
  showView("settings");
  showPane(pane || "inboxes");
}

function renderInboxCards() {
  const ul = $("inbox-cards");
  ul.replaceChildren();
  if (!st.inboxes.length) ul.append(el("li", "hint", "No inbox yet. Add one to start receiving messages."));
  for (const ib of st.inboxes) {
    const li = el("li", "inbox-card");
    const text = el("div", "grow");
    text.append(
      el("b", "", ib.name),
      el("span", "hint", ib.source === "drop" ? ib.dropUrl : ib.folder),
      el("span", "hint", `Key: ${ib.keyFile.split("/").pop()}  \u00b7  ${ib.afterRead === "keep" ? "kept on the drop" : "deleted from the drop after reading"}`),
    );
    const edit = el("button", "", "Edit");
    edit.type = "button";
    edit.addEventListener("click", () => openEdit(ib));
    li.append(text, edit);
    ul.append(li);
  }
  const removed = (st.rows || []).filter((r) => r.removed);
  $("removed-box").hidden = removed.length === 0;
  $("removed-cards").replaceChildren(
    ...removed.map((r) => {
      const li = el("li", "inbox-card");
      const text = el("div", "grow");
      text.append(el("b", "", r.name), el("span", "hint", r.total === 1 ? "1 message on this Mac" : `${r.total} messages on this Mac`));
      const del = el("button", "danger", "Delete messages");
      del.type = "button";
      del.addEventListener("click", async () => {
        const ok = await confirmDialog({
          title: `Delete the messages of ${r.name}?`,
          text: `${r.total === 1 ? "1 message" : `${r.total} messages`} and their files will be deleted from this Mac. This cannot be undone.`,
          ok: "Delete",
          danger: true,
        });
        if (!ok) return;
        const res = await api.removeInbox(r.id, true);
        if (res.ok) {
          st = res.state;
          renderInboxCards();
        }
      });
      li.append(text, del);
      return li;
    }),
  );
}

function editSync() {
  const src = (document.querySelector('input[name="edit-source"]:checked') || {}).value;
  $("edit-drop-row").hidden = src !== "drop";
  $("edit-folder-row").hidden = src !== "folder";
  const keep = (document.querySelector('input[name="edit-after"]:checked') || {}).value === "keep";
  $("edit-ack-failed").disabled = keep;
  if (keep) $("edit-ack-failed").checked = false;
}

function openEdit(ib) {
  editing = { ...ib };
  $("edit-title").textContent = `Edit ${ib.name}`;
  $("edit-name").value = ib.name;
  for (const r of document.querySelectorAll('input[name="edit-source"]')) r.checked = r.value === ib.source;
  $("edit-address").value = ib.dropUrl;
  $("edit-folder").value = ib.folder;
  $("edit-key").value = ib.keyFile;
  for (const r of document.querySelectorAll('input[name="edit-after"]')) r.checked = r.value === ib.afterRead;
  $("edit-ack-failed").checked = ib.ackFailed;
  $("edit-via").value = ib.via;
  $("edit-launch").checked = ib.checkOnLaunch;
  const every = String(ib.autoCheckMinutes);
  if (![...$("edit-every").options].some((o) => o.value === every)) $("edit-every").append(new Option(`Every ${every} minutes`, every));
  $("edit-every").value = every;
  $("edit-error").hidden = true;
  $("edit-note").textContent = "";
  $("edit-notrace-hint").hidden = st.privacy.mode !== "memory";
  editSync();
  showPane("edit");
}

function readEdit() {
  return {
    id: editing.id,
    name: $("edit-name").value,
    source: (document.querySelector('input[name="edit-source"]:checked') || {}).value,
    dropUrl: $("edit-address").value,
    folder: $("edit-folder").value,
    keyFile: $("edit-key").value,
    afterRead: (document.querySelector('input[name="edit-after"]:checked') || {}).value,
    ackFailed: $("edit-ack-failed").checked,
    via: $("edit-via").value,
    checkOnLaunch: $("edit-launch").checked,
    autoCheckMinutes: Number($("edit-every").value) || 0,
  };
}

async function saveEdit(e) {
  e.preventDefault();
  const next = readEdit();
  $("edit-error").hidden = true;
  $("edit-note").textContent = "";
  const moved = next.source !== editing.source || next.dropUrl.trim() !== editing.dropUrl || next.folder !== editing.folder || next.keyFile !== editing.keyFile;
  if (moved) {
    $("edit-note").textContent = "Checking the drop and key...";
    const v = await api.verifyInbox(next);
    if (!v.ok) {
      $("edit-note").textContent = "";
      $("edit-error").textContent = `${v.error.title} ${v.error.detail || ""}`;
      $("edit-error").hidden = false;
      return;
    }
  }
  const r = await api.saveInbox(next);
  if (!r.ok) {
    $("edit-error").textContent = r.error.title;
    $("edit-error").hidden = false;
    $("edit-note").textContent = "";
    return;
  }
  st = r.state;
  editing = { ...r.inbox };
  $("edit-title").textContent = `Edit ${r.inbox.name}`;
  $("edit-note").textContent = "Saved";
  schedule();
  renderInboxCards();
}

async function removeEditing() {
  const box = el("div", "choice-cards stack");
  const opt = (value, title, small, checked) => {
    const label = el("label", "choice-card");
    const input = el("input");
    input.type = "radio";
    input.name = "remove-mode";
    input.value = value;
    input.checked = checked;
    const span = el("span");
    span.append(el("b", "", title), el("small", "", small));
    label.append(input, span);
    box.append(label);
  };
  opt("keep", "Keep its messages on this Mac", "They stay readable under the inbox's name.", true);
  opt("delete", "Delete its messages from this Mac", "This cannot be undone.", false);
  const ok = await confirmDialog({
    title: `Remove ${editing.name}?`,
    text: "The drop and its key file are not touched, and you can add the inbox again later.",
    ok: "Remove inbox",
    danger: true,
    extra: box,
  });
  if (!ok) return;
  const del = (box.querySelector("input:checked") || {}).value === "delete";
  const r = await api.removeInbox(editing.id, del);
  if (!r.ok) return;
  st = r.state;
  editing = null;
  schedule();
  if (!st.inboxes.length && !(st.rows || []).length) {
    showView("welcome");
    return;
  }
  renderInboxCards();
  showPane("inboxes");
}

async function saveNetwork(e) {
  e.preventDefault();
  const r = await api.setNetwork({ doh: $("net-doh").value, torProxy: $("net-tor").value });
  if (!r.ok) {
    $("net-error").textContent = r.error.title;
    $("net-error").hidden = false;
    return;
  }
  st = r.state;
  $("net-error").hidden = true;
  $("net-note").textContent = "Saved";
}

// ---------- privacy (specs 05, 06, 07) ----------

function paintBand() {
  $("no-trace-band").hidden = !st || st.privacy.mode !== "memory";
}

function progressText(p) {
  const what = p.what === "encrypt" ? "Encrypting messages" : "Decrypting messages";
  return p.total ? `${what}: ${p.done} of ${p.total}` : `${what}...`;
}

function paintProgress(p) {
  for (const k of ["lock", "priv"]) {
    $(`${k}-progress`).hidden = !p;
    if (!p) continue;
    $(`${k}-progress-text`).textContent = progressText(p);
    $(`${k}-progress-bar`).style.width = `${p.total ? Math.round((100 * p.done) / p.total) : 0}%`;
  }
}

/**
 * Asks for the passphrase in the in-page dialog. create: two fields, for a new
 * one. Returns { passphrase, confirm } or null. The fields are emptied at once.
 */
async function askPassphrase({ title, text, ok, create, danger }) {
  const box = el("div", "pass-fields");
  const field = (label) => {
    const l = el("label", "field-label", label);
    const input = el("input");
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        $("dialog-ok").click();
      }
    });
    box.append(l, input);
    return input;
  };
  const one = field(create ? "New passphrase" : "Passphrase");
  const two = create ? field("The same passphrase again") : null;
  setTimeout(() => one.focus(), 30);
  const yes = await confirmDialog({ title, text, ok, danger, extra: box });
  const out = yes ? { passphrase: one.value, confirm: two ? two.value : "" } : null;
  one.value = "";
  if (two) two.value = "";
  box.remove();
  return out;
}

const CREATE_TEXT =
  "Choose a passphrase of at least 10 characters. A few ordinary words in a row work well. If you forget it, your messages cannot be opened by anyone, not you and not us: there is no way to recover it.";

/** The passphrase a privacy change needs, or {} when the vault is already open. */
async function passphraseFor(title, ok) {
  const p = st.privacy;
  if (!p.vault) return askPassphrase({ title, text: CREATE_TEXT, ok, create: true });
  if (!p.protected) return askPassphrase({ title, text: "Enter your passphrase.", ok });
  return {};
}

function privError(r) {
  $("priv-error").textContent = r && r.error ? `${r.error.title} ${r.error.detail || ""}`.trim() : "";
  $("priv-error").hidden = !(r && r.error);
  $("priv-note").textContent = "";
}

function privDone(r) {
  if (!r || !r.ok) {
    privError(r);
    paintPrivacy();
    return false;
  }
  if (r.state) st = r.state;
  privError(null);
  $("priv-note").textContent = r.restarting ? "Restarting..." : "Saved";
  paintPrivacy();
  return true;
}

function paintPrivacy() {
  const p = st.privacy;
  const noTrace = p.storage === "memory";
  for (const r of document.querySelectorAll('input[name="priv-keep"]')) r.checked = r.value === (noTrace ? "notrace" : "keep");
  $("priv-option-note").hidden = !p.sessionNoTrace;
  $("priv-notrace-notes").hidden = !(noTrace || p.sessionNoTrace);
  $("priv-encrypt-box").hidden = p.mode === "memory";
  $("priv-encrypt").checked = p.mode === "encrypted";
  $("priv-lock").checked = p.lock.enabled && p.vault;
  $("priv-lock").disabled = p.mode === "encrypted";
  $("priv-lock-forced").hidden = p.mode !== "encrypted";
  $("priv-lock-plain").hidden = !(p.lock.enabled && p.mode === "disk");
  $("priv-touchid-row").hidden = !p.touchIdAvailable;
  $("priv-touchid").checked = p.touchIdReady;
  $("priv-touchid").disabled = !p.lock.enabled;
  $("priv-idle").value = String(p.lock.idleMinutes);
  $("priv-idle").disabled = !p.lock.enabled;
  paintBand();
}

async function changeKeep() {
  const want = (document.querySelector('input[name="priv-keep"]:checked') || {}).value;
  const p = st.privacy;
  if (want === "notrace") {
    let deleteStored = false;
    const box = el("div", "choice-cards stack");
    if (p.storedOnDisk) {
      for (const [value, title, small, checked] of [
        ["leave", "Leave the stored messages", "They stay on this Mac as they are, and come back when you choose Keep again.", true],
        ["delete", "Delete the stored messages", "Every message stored on this Mac is deleted. This cannot be undone.", false],
      ]) {
        const label = el("label", "choice-card");
        const input = el("input");
        input.type = "radio";
        input.name = "notrace-stored";
        input.value = value;
        input.checked = checked;
        const span = el("span");
        span.append(el("b", "", title), el("small", "", small));
        label.append(input, span);
        box.append(label);
      }
    }
    const ok = await confirmDialog({
      title: "Switch to no-trace mode?",
      text: "Messages will be read from memory and nothing will be stored. The app restarts to switch.",
      ok: "Switch and restart",
      extra: p.storedOnDisk ? box : null,
    });
    if (!ok) return paintPrivacy();
    deleteStored = (box.querySelector("input:checked") || {}).value === "delete";
    if (deleteStored) {
      const sure = await confirmDialog({ title: "Delete every stored message?", text: "This cannot be undone.", ok: "Delete", danger: true });
      if (!sure) return paintPrivacy();
    }
    privDone(await api.setNoTrace({ on: true, deleteStored }));
  } else {
    const ok = await confirmDialog({ title: "Keep messages on this Mac?", text: "From now on, messages you check are stored on this Mac. The app restarts to switch.", ok: "Switch and restart" });
    if (!ok) return paintPrivacy();
    privDone(await api.setNoTrace({ on: false }));
  }
}

async function changeEncryption() {
  const on = $("priv-encrypt").checked;
  let pass;
  if (on) {
    pass = st.privacy.vault && st.privacy.protected
      ? (await confirmDialog({ title: "Encrypt the messages on this Mac?", text: "Every stored message is sealed with your passphrase. This takes a moment.", ok: "Encrypt" })) && {}
      : await passphraseFor("Encrypt the messages on this Mac", "Encrypt");
  } else {
    pass = await askPassphrase({
      title: "Turn off encryption?",
      text: "Your messages will be readable on disk again, by anyone who gets a copy of it. Enter your passphrase to decrypt them.",
      ok: "Decrypt",
      danger: true,
    });
  }
  if (!pass) return paintPrivacy();
  for (const i of document.querySelectorAll("#settings-menu button, [data-pane=privacy] input, [data-pane=privacy] select")) i.disabled = true;
  try {
    privDone(await api.setEncryption({ on, ...pass }));
  } finally {
    paintProgress(null);
    for (const i of document.querySelectorAll("#settings-menu button, [data-pane=privacy] input, [data-pane=privacy] select")) i.disabled = false;
    paintPrivacy();
  }
}

async function changeLock() {
  const p = st.privacy;
  const enabled = $("priv-lock").checked;
  let pass = {};
  if (enabled && !p.lock.enabled) {
    pass = await passphraseFor("Lock the app with a passphrase", "Turn on");
    if (!pass) return paintPrivacy();
  }
  privDone(await api.setLock({ enabled, touchId: enabled && $("priv-touchid").checked, idleMinutes: Number($("priv-idle").value) || 0, ...pass }));
}

// ---------- lock screen ----------

let waitTimer = null;

function lockMessage(text) {
  $("lock-error").textContent = text || "";
  $("lock-error").hidden = !text;
}

function lockWait(ms) {
  clearInterval(waitTimer);
  const until = Date.now() + ms;
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    $("lock-unlock").disabled = left > 0;
    if (left > 0) lockMessage(`Too many wrong tries. Wait ${left} seconds, then try again.`);
    else {
      lockMessage("");
      clearInterval(waitTimer);
    }
  };
  tick();
  waitTimer = setInterval(tick, 500);
}

function showPassForm() {
  $("lock-form").hidden = false;
  $("lock-use-pass").hidden = true;
  setTimeout(() => $("lock-pass").focus(), 30);
}

function showLock() {
  const p = st.privacy;
  showView("lock");
  $("lock-lead").textContent = p.brokenVault
    ? "The vault file is missing, so the encrypted messages cannot be opened."
    : p.pendingDecrypt
      ? "Enter your passphrase to finish turning encryption off."
      : p.touchIdReady
        ? "Unlock with Touch ID, or use your passphrase."
        : "Enter your passphrase to open your messages.";
  $("lock-touchid").hidden = !p.touchIdReady;
  $("lock-use-pass").hidden = !p.touchIdReady;
  $("lock-form").hidden = p.touchIdReady;
  if (!p.touchIdReady) showPassForm();
  if (p.wait > 0) lockWait(p.wait);
}

/** While an unlock runs: a spinner, and nothing to click twice. */
function lockBusy(text) {
  const on = Boolean(text);
  $("lock-busy").hidden = !on;
  $("lock-busy-text").textContent = text || "";
  for (const id of ["lock-touchid", "lock-use-pass", "lock-unlock", "lock-pass"]) $(id).disabled = on;
  document.querySelector(".lock-card").classList.toggle("busy", on);
  if (on) lockMessage("");
}

async function unlockWithPassphrase(e) {
  e.preventDefault();
  if (!$("lock-busy").hidden) return;
  const pass = $("lock-pass").value;
  if (!pass) return;
  lockBusy("Checking your passphrase...");
  let r;
  try {
    r = await api.unlock(pass);
  } finally {
    $("lock-pass").value = "";
  }
  if (r.ok) {
    lockBusy("Opening your messages...");
    return start().finally(() => lockBusy(null));
  }
  lockBusy(null);
  paintProgress(null);
  if (r.wait) lockWait(r.wait);
  else lockMessage(`${r.error.title} ${r.error.detail || ""}`.trim());
  $("lock-pass").focus();
}

async function unlockWithTouchId() {
  if (!$("lock-busy").hidden) return;
  lockBusy("Waiting for Touch ID...");
  const r = await api.unlockTouchId();
  if (r.ok) {
    lockBusy("Opening your messages...");
    return start().finally(() => lockBusy(null));
  }
  lockBusy(null);
  // Cancelled or failed: the passphrase always works.
  showPassForm();
  if (!r.cancelled && r.error) lockMessage(r.error.title);
}

// ---------- burn after reading (spec 08) ----------

function burnText(ib) {
  const end = " This cannot be undone.";
  if (st.privacy.mode === "memory") {
    return ib && ib.source === "folder"
      ? `It is removed from this session and from the shared folder.${end}`
      : `It is removed from this session. The copy on the drop expires on its own, so it can show again in a later session until then.${end}`;
  }
  if (ib && ib.source === "folder") return `It is deleted from this Mac and from the shared folder.${end}`;
  if (ib && ib.afterRead === "delete") return `It is deleted from this Mac. The drop already deleted its copy when the message arrived.${end}`;
  if (st.privacy.ackSupported) return `It is deleted from the drop and from this Mac.${end}`;
  return `It is deleted from this Mac. This app cannot delete the copy on the drop yet: it expires on its own.${end}`;
}

function burnDone(drop) {
  const here = st.privacy.mode === "memory" ? "this session" : "this Mac";
  if (drop === "deleted") return `Burned: deleted from the drop and from ${here}.`;
  if (drop === "pending") return `Deleted from ${here}. The drop is asked to delete its copy at the next check.`;
  if (drop === "gone") return `Deleted from ${here}. The drop had already deleted its copy.`;
  return `Deleted from ${here}. The drop copy expires on its own.`;
}

/** The satellite flies off the edge of the message pane. Skipped with reduced motion. */
function flyAway() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return Promise.resolve();
  const sat = $("burn-sat");
  sat.hidden = false;
  sat.classList.add("fly");
  $("message").classList.add("burning");
  return new Promise((resolve) =>
    setTimeout(() => {
      sat.classList.remove("fly");
      sat.hidden = true;
      $("message").classList.remove("burning");
      resolve();
    }, 700),
  );
}

async function burn() {
  if (!current || selected.size !== 1) return;
  const m = current;
  const ib = (st.inboxes || []).find((i) => i.id === m.inboxId);
  const ok = await confirmDialog({ title: "Burn this message?", text: burnText(ib), ok: "Burn", danger: true });
  if (!ok) return;
  const r = await api.burn(m.inboxId, m.id);
  if (!r.ok) {
    showError(r.error);
    return;
  }
  st.rows = r.rows;
  await flyAway();
  selected.delete(refOf(m));
  current = null;
  $("message").hidden = true;
  $("message").dataset.ref = "";
  setStatus(burnDone(r.drop));
  await loadList();
}

// ---------- filters and search ----------

function paintFilters() {
  for (const b of document.querySelectorAll(".filters button")) b.setAttribute("aria-selected", String(b.dataset.f === scope.filter));
}

let searchTimer = null;

// ---------- wiring ----------

$("check").addEventListener("click", () => check(scope.inboxId));
$("reply-form").addEventListener("submit", sendReply);
$("error-close").addEventListener("click", () => showError(null));
$("settings-btn").addEventListener("click", () => {
  if ($("view-settings").hidden) openSettings();
  else {
    showView("inbox");
    loadList();
  }
});
$("settings-back").addEventListener("click", () => {
  showView("inbox");
  loadList();
});
for (const b of document.querySelectorAll("#settings-menu button")) b.addEventListener("click", () => showPane(b.dataset.section));
$("settings-add").addEventListener("click", () => startWizard("settings"));
$("add-inbox").addEventListener("click", () => startWizard("inbox"));
$("edit-back").addEventListener("click", () => showPane("inboxes"));
$("edit-form").addEventListener("submit", saveEdit);
$("edit-form").addEventListener("change", editSync);
$("edit-remove").addEventListener("click", removeEditing);
$("edit-pick-key").addEventListener("click", async () => {
  const k = await api.pickKey();
  if (k) $("edit-key").value = k.path;
});
$("edit-pick-folder").addEventListener("click", async () => {
  const f = await api.pickFolder();
  if (f) $("edit-folder").value = f;
});
$("network-form").addEventListener("submit", saveNetwork);
$("open-store").addEventListener("click", () => api.revealStore());

// First launch (spec 07): keep messages, or no trace. No trace restarts the
// app into an in-memory session, then opens the setup.
$("welcome-setup").addEventListener("click", async () => {
  const noTrace = (document.querySelector('input[name="welcome-keep"]:checked') || {}).value === "notrace";
  if (noTrace !== (st.privacy.storage === "memory")) {
    $("welcome-setup").disabled = true;
    const r = await api.setNoTrace({ on: noTrace, wizard: true });
    if (r.restarting) return;
    $("welcome-setup").disabled = false;
    if (r.state) st = r.state;
    if (!r.ok) return showError(r.error);
  }
  startWizard("welcome");
});
$("welcome-nodrop").addEventListener("click", () => {
  $("welcome-help").hidden = false;
  $("welcome-help").scrollIntoView({ behavior: "smooth", block: "nearest" });
});
$("welcome-docs").addEventListener("click", () => api.openDocs());

$("wiz-next").addEventListener("click", wizardNext);
$("wiz-back").addEventListener("click", () => gotoStep(Math.max(0, wz.step - (STEPS[wz.step][0] === "after" ? 2 : 1))));
$("wiz-cancel").addEventListener("click", cancelWizard);
$("wiz-fix").addEventListener("click", () => gotoStep(wz.failStep || 1));
$("wiz-retry").addEventListener("click", runCheck);
$("view-wizard").addEventListener("change", wizardSync);
$("wiz-address").addEventListener("input", wizardSync);
$("view-wizard").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.tagName === "INPUT" && e.target.type !== "radio" && e.target.type !== "checkbox") {
    e.preventDefault();
    wizardNext();
  }
});
const paintWizName = suggest("wiz-name-suggest", "wiz-name");
function suggest(boxId, inputId) {
  const box = $(boxId);
  const paint = () => {
    for (const b of box.querySelectorAll("button")) b.setAttribute("aria-pressed", String($(inputId).value.trim() === b.dataset.v));
  };
  for (const b of box.querySelectorAll("button")) {
    b.addEventListener("click", () => {
      $(inputId).value = b.dataset.v;
      paint();
    });
  }
  $(inputId).addEventListener("input", paint);
  return paint;
}
const paintWizDoh = suggest("wiz-doh-suggest", "wiz-doh");
const paintNetDoh = suggest("net-doh-suggest", "net-doh");
$("wiz-pick-key").addEventListener("click", async () => {
  const k = await api.pickKey();
  if (k) {
    showKey(k);
    wizError("");
  }
});
$("wiz-pick-folder").addEventListener("click", async () => {
  const f = await api.pickFolder();
  if (f) {
    wz.data.folder = f;
    $("wiz-folder").value = f;
  }
});

$("act-star").addEventListener("click", () => toggle("starred"));
$("act-done").addEventListener("click", () => toggle("done"));
$("act-archive").addEventListener("click", () => toggle("archived"));
$("act-burn").addEventListener("click", burn);
$("lock-form").addEventListener("submit", unlockWithPassphrase);
$("lock-touchid").addEventListener("click", unlockWithTouchId);
$("lock-use-pass").addEventListener("click", showPassForm);
for (const r of document.querySelectorAll('input[name="priv-keep"]')) r.addEventListener("change", changeKeep);
$("priv-encrypt").addEventListener("change", changeEncryption);
$("priv-lock").addEventListener("change", changeLock);
$("priv-touchid").addEventListener("change", changeLock);
$("priv-idle").addEventListener("change", changeLock);
api.onProgress(paintProgress);
for (const b of document.querySelectorAll("[data-bulk]")) {
  b.addEventListener("click", () => {
    const refs = [...selected];
    const f = { starred: { starred: true }, done: { done: true }, archived: { archived: true }, unarchive: { archived: false }, unread: { read: false } }[b.dataset.bulk];
    setFlags(refs, f);
  });
}
for (const b of document.querySelectorAll(".filters button")) {
  b.addEventListener("click", () => {
    scope.filter = b.dataset.f;
    selected.clear();
    paintFilters();
    loadList();
  });
}
$("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    scope.query = $("search").value.trim();
    loadList();
  }, 120);
});

$("attach").addEventListener("click", async () => {
  replyFiles = replyFiles.concat(await api.pickReplyFiles());
  renderReplyFiles();
});
$("lightbox-close").addEventListener("click", closeLightbox);
$("lightbox-open").addEventListener("click", () => lightboxFile && openFile(api.open, lightboxFile.inboxId, lightboxFile.id, lightboxFile.part));
$("lightbox-finder").addEventListener("click", () => lightboxFile && openFile(api.reveal, lightboxFile.inboxId, lightboxFile.id, lightboxFile.part));
$("lightbox").addEventListener("click", (e) => {
  if (e.target === e.currentTarget || e.target === $("lightbox-img")) closeLightbox();
});

document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName);
  if (e.key === "Escape") {
    if (!$("dialog").hidden) return;
    if (!$("lightbox").hidden) closeLightbox();
    else if (document.activeElement === $("search") && $("search").value) {
      $("search").value = "";
      scope.query = "";
      loadList();
    } else if (!$("view-settings").hidden) {
      showView("inbox");
      loadList();
    }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f" && !$("view-inbox").hidden) {
    e.preventDefault();
    $("search").focus();
    $("search").select();
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey || $("view-inbox").hidden || !$("dialog").hidden || !$("lightbox").hidden) return;
  if (e.shiftKey && (e.key === "Backspace" || e.key === "Delete")) {
    if (current && selected.size === 1) {
      e.preventDefault();
      burn();
    }
    return;
  }
  const k = e.key.toLowerCase();
  if (!["s", "d", "e"].includes(k) || selected.size === 0) return;
  e.preventDefault();
  const flag = { s: "starred", d: "done", e: "archived" }[k];
  const refs = [...selected];
  if (refs.length === 1 && current) toggle(flag);
  else setFlags(refs, { [flag]: true });
});

// ---------- start ----------

async function start() {
  st = await api.state();
  paintBand();
  if (st.locked) {
    showLock();
    return;
  }
  for (const r of document.querySelectorAll('input[name="welcome-keep"]')) r.checked = r.value === (st.privacy.storage === "memory" ? "notrace" : "keep");
  if (st.firstRun && st.startWizard) {
    startWizard("welcome");
    return;
  }
  if (st.firstRun && !(st.rows || []).length) {
    showView("welcome");
    return;
  }
  schedule();
  showView("inbox");
  paintFilters();
  await loadList();
  for (const ib of st.inboxes) if (ib.checkOnLaunch) await check(ib.id);
}

start();

// Tell the main process the app is in use, for the idle lock (spec 06).
{
  let last = 0;
  const ping = () => {
    const now = Date.now();
    if (now - last < 5000 || !document.hasFocus()) return;
    last = now;
    api.activity();
  };
  for (const ev of ["pointerdown", "keydown", "wheel", "mousemove"]) document.addEventListener(ev, ping, { capture: true, passive: true });
  window.addEventListener("focus", ping);
}
