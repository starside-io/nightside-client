"use strict";

const api = window.nightside;
const $ = (id) => document.getElementById(id);

// ---------- Windows words ----------
// The page is written with macOS words. On Windows every text and label,
// including what is added later, says the Windows thing instead.
const IS_WIN = /Windows/i.test(navigator.userAgent);
const WIN_WORDS = [
  ["When memory runs short, macOS may write some of it to the disk (swap). With FileVault on, that is encrypted. Keep FileVault on in System Settings, Privacy and Security.", "When memory runs short, Windows may write some of it to the disk (the page file). With BitLocker (Device encryption) on, that is encrypted. Keep it on in Settings, Privacy and security, Device encryption."],
  ["If iCloud syncs those folders on this Mac, a copy of the key is stored on Apple's servers.", "If OneDrive backs up those folders, a copy of the key is stored on Microsoft's servers."],
  ["Show in Finder", "Show in File Explorer"],
  ["Open in Preview", "Open"],
  ["Touch ID", "Windows Hello"],
  ["this Mac", "this PC"],
  ["because Option was held", "because Shift was held"],
  ["~/.nightside", "the .nightside folder in your user folder"],
  ["Cmd-click", "Ctrl-click"],
  ["Cmd+", "Ctrl+"],
];
function winText(t) {
  let out = t;
  for (const [mac, win] of WIN_WORDS) if (out.includes(mac)) out = out.split(mac).join(win);
  return out;
}
function localize(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    const t = winText(node.nodeValue);
    if (t !== node.nodeValue) node.nodeValue = t;
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  for (const a of ["title", "aria-label", "placeholder"]) {
    const v = node.getAttribute(a);
    if (v) {
      const t = winText(v);
      if (t !== v) node.setAttribute(a, t);
    }
  }
  for (const c of node.childNodes) localize(c);
}
if (IS_WIN) {
  localize(document.body);
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === "characterData" || m.type === "attributes") localize(m.target);
      else for (const n of m.addedNodes) localize(n);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["title", "aria-label", "placeholder"] });
}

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
let working = { inboxes: {}, tor: false }; // what the main process is doing, per inbox
function signal(on) {
  signals = Math.max(0, signals + (on ? 1 : -1));
  document.body.classList.toggle("signalling", signals > 0 || Object.keys(working.inboxes).length > 0);
}

/** What an inbox is doing, in words, for the status line. */
function workText(id, why, tor) {
  const name = inboxName(id) || "the drop";
  const via = tor ? " through Tor" : "";
  return {
    check: `Checking ${name}${via}...`,
    list: `Asking ${name}${via} what it holds...`,
    reply: `Sending the reply${via}...`,
    health: `Checking the health of ${name}${via}...`,
    burn: `Burning the message...`,
    "tor-test": "Testing the Tor connection...",
    send: tor ? "Sending your message through Tor..." : "Sending your message...",
    receipt: `Checking for replies${via}...`,
    qr: "Opening the message read from QR codes...",
  }[why] || `Working on ${name}...`;
}

let workStatus = "";
/** Shows work that started anywhere (launch, timers, Tor test) and blocks a second click. */
function paintBusy(b) {
  working = b && b.inboxes ? b : { inboxes: {}, tor: false };
  const ids = Object.keys(working.inboxes);
  document.body.classList.toggle("signalling", signals > 0 || ids.length > 0);
  const text = ids.length ? workText(ids[0], working.inboxes[ids[0]], working.tor) + (ids.length > 1 ? ` (and ${ids.length - 1} more)` : "") : "";
  if (text) setStatus(text);
  else if ($("status").textContent === workStatus) setStatus("");
  workStatus = text;
  const target = scope && scope.inboxId ? [scope.inboxId] : (st && st.inboxes ? st.inboxes.map((i) => i.id) : []);
  const blocked = target.length > 0 && target.every((id) => working.inboxes[id]);
  const manual = document.body.classList.contains("busy");
  $("check").disabled = blocked || manual;
  $("check").textContent = blocked || (manual && ids.some((id) => working.inboxes[id] === "check")) ? "Checking..." : "Check for messages";
  for (const row of document.querySelectorAll(".inbox-row[data-id]")) row.classList.toggle("working", Boolean(working.inboxes[row.dataset.id]));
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
  for (const v of ["lock", "welcome", "wizard", "newdrop", "inbox", "settings", "lookup", "compose"]) $(`view-${v}`).hidden = v !== name;
  $("bar-actions").hidden = name === "welcome" || name === "wizard" || name === "newdrop" || name === "lock";
  $("settings-btn").setAttribute("aria-pressed", String(name === "settings"));
  if (name !== "inbox") showError(null);
  api.setMenuContext({ message: name === "inbox" && Boolean(current) });
}

// ---------- inbox switcher ----------

function renderRows() {
  const ul = $("inbox-rows");
  ul.replaceChildren();
  const rows = st.rows || [];
  const live = rows.filter((r) => !r.removed);
  if (scope.inboxId && !rows.some((r) => r.id === scope.inboxId)) scope.inboxId = null;
  if (!scope.inboxId && live.length === 1 && rows.length === 1) scope.inboxId = live[0].id;
  const add = (id, name, unread, cls, trouble) => {
    const li = el("li");
    const b = el("button", `inbox-row ${cls || ""}`);
    b.type = "button";
    b.setAttribute("aria-current", String(!sentMode && scope.inboxId === id));
    if (id) b.dataset.id = id;
    b.classList.toggle("working", Boolean(id && working.inboxes[id]));
    b.append(el("span", "inbox-name", name));
    // A small dot when the last check or health run found something wrong (spec 13).
    if (trouble) {
      const dot = el("span", "trouble-dot");
      dot.title = "Something is wrong with this drop. See Settings, Inboxes, Health.";
      dot.setAttribute("aria-label", "Needs attention");
      dot.setAttribute("role", "img");
      b.append(dot);
    }
    if (unread) b.append(el("span", "inbox-count", String(unread)));
    b.addEventListener("click", () => {
      leaveSent();
      scope.inboxId = id;
      selected.clear();
      renderRows();
      loadList();
    });
    li.append(b);
    ul.append(li);
  };
  if (rows.length > 1) add(null, "All inboxes", rows.reduce((n, r) => n + r.unread, 0), "all");
  for (const r of rows) add(r.id, r.removed ? `${r.name} (removed)` : r.name, r.unread, r.removed ? "removed" : "", Boolean(r.trouble));
}

// ---------- list ----------

async function loadList() {
  // The sent box (spec 16) shares the list and detail panes.
  if (sentMode) return loadSent();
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
    api.setMenuContext({ message: false });
    return;
  }
  if (refs.length === 0) {
    $("message").hidden = true;
    $("placeholder").hidden = false;
    $("placeholder-text").textContent = items.length ? "Select a message to read it." : scope.query ? "Nothing matches your search." : "Waiting for the first message.";
    current = null;
    api.setMenuContext({ message: false });
    return;
  }
  const { inboxId, id } = splitRef(refs[0]);
  const m = await api.get(inboxId, id);
  current = m;
  api.setMenuContext({ message: Boolean(m) });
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
  // An inbox still busy after waiting is not an error to shout about: the
  // status line already says what it is doing.
  const failed = results.filter((r) => !r.ok && !r.busy);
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
    paintBusy(working);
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
  nextAuto.clear();
  for (const ib of st.inboxes) {
    if (ib.autoCheckMinutes > 0) {
      const ms = ib.autoCheckMinutes * 60 * 1000;
      nextAuto.set(ib.id, Date.now() + ms);
      timers.set(
        ib.id,
        setInterval(() => {
          nextAuto.set(ib.id, Date.now() + ms);
          check(ib.id, true);
          // Replies to sent messages ride the same timer; the main process
          // keeps them at least 15 minutes apart (spec 17).
          api.sentAutoCheck();
        }, ms),
      );
    }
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
  $("wiz-next").textContent = name === "after" ? "Save inbox" : name === "done" ? (wz.onFinish ? "Continue" : "Open my inbox") : "Continue";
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
    // Groups of four in even rows: 13 groups as 5, 5 and 3. A trailing space
    // in each keeps the spaces when the whole fingerprint is copied.
    $("wiz-fingerprint").replaceChildren(...groups(r.fingerprint).split(" ").map((g) => el("span", "", `${g} `)));
    $("wiz-chart").replaceChildren(window.NightsidePrintMark.element(r.fingerprint));
    $("wiz-drop-facts").hidden = true;
    if (wz.data.source === "drop") wizardFacts(wz.data.dropUrl, r.fingerprint);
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
  // Tor is on but not running: offer to switch it off for now, or to get it.
  const torDown = /^Tor (is not running|is running but cannot reach|could not reach)/i.test(r.error.title || "");
  $("wiz-fix").hidden = torDown;
  $("wiz-tor-off").hidden = !torDown;
  $("wiz-get-tor").hidden = !torDown;
  if (torDown && /^Tor is not running/i.test(r.error.title)) $("wiz-fail-detail").textContent = "Tor is turned on, so the app sends nothing until Tor answers. Turn it off to connect directly for now (you can turn it back on under Settings, Network), or open Tor Browser and try again.";
  (torDown ? $("wiz-tor-off") : $("wiz-fix")).focus();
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
  // Opened by the new drop wizard (spec 20): it takes over from here.
  if (wz.onFinish) {
    const { onFinish, saved } = wz;
    wz = null;
    return onFinish(saved);
  }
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
  if (back === "newdrop") showView("newdrop");
  else if (back === "settings") openSettings();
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
  const menu = name === "edit" || name === "share" || name === "health" ? "inboxes" : name;
  if (name === "contacts") loadContacts();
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
  paintTor(st.tor);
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
    const actions = el("div", "card-actions");
    const btn = (label, fn) => {
      const b = el("button", "", label);
      b.type = "button";
      b.addEventListener("click", fn);
      actions.append(b);
    };
    btn("Share", () => openShare(ib));
    btn("Health", () => openHealth(ib));
    btn("Edit", () => openEdit(ib));
    li.append(text, actions);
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
  const r = await api.setNetwork({ doh: $("net-doh").value, torOn: $("net-tor-on").checked, torProxy: $("net-tor").value });
  if (!r.ok) {
    $("net-error").textContent = r.error.title;
    $("net-error").hidden = false;
    return;
  }
  st = r.state;
  $("net-error").hidden = true;
  $("net-note").textContent = "Saved";
  paintTor(st.tor);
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
  // Encryption and no-trace mode lean on the disk being encrypted: macOS swap
  // and, on Windows, the private folder messages pass through for a moment.
  const leans = noTrace || p.sessionNoTrace || p.mode === "encrypted";
  $("priv-disk-note").hidden = !(leans && p.diskEncrypted === false);
  $("priv-disk-text").textContent = IS_WIN
    ? "BitLocker (Device encryption) is off. On Windows, messages pass through a private temporary folder for a moment before they are sealed or held in memory, so without it a copy could be recovered from the disk. Turn it on in Settings, Privacy and security, Device encryption."
    : "FileVault is off. When memory runs short macOS may write some of it to the disk, so without FileVault a copy could be recovered. Turn it on in System Settings, Privacy and Security, FileVault.";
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
  $("priv-keep-copy").checked = !(st.app && st.app.sent && st.app.sent.keepCopy === false);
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
$("wiz-tor-off").addEventListener("click", async () => {
  await api.setTor(false);
  st = await api.state();
  runCheck();
});
$("wiz-get-tor").addEventListener("click", () => api.openTorDownload());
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
    if (!$("view-compose").hidden) {
      $("compose-back").click();
      return;
    }
    if (!$("inspector").hidden) closeInspector();
    else if (!$("lightbox").hidden) closeLightbox();
    else if (!$("view-lookup").hidden && $("lookup-changed").hidden) {
      showView("inbox");
      loadList();
    }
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
  if (typing || e.metaKey || e.ctrlKey || e.altKey || $("view-inbox").hidden || !$("dialog").hidden || !$("lightbox").hidden || !$("inspector").hidden) return;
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

// ---------- shared: fingerprints and drop facts (specs 10, 12, 13) ----------

const groups = (fp) => String(fp || "").match(/.{1,4}/g).join(" ");

function chart(fp, size) {
  return window.NightsidePrintMark.element(fp, size);
}

function formatTtl(s) {
  if (s == null) return "";
  if (s % 86400 === 0) return s === 86400 ? "1 day" : `${s / 86400} days`;
  if (s % 3600 === 0) return s === 3600 ? "1 hour" : `${s / 3600} hours`;
  return `${Math.round(s / 60)} minutes`;
}

const CARRIER = { http: "Web", onion: "Onion", dns: "DNS", relay: "Relay" };

/** The facts of a verified descriptor, as label and text rows. */
function factRows(d) {
  const rows = [];
  for (const c of d.carriers || []) rows.push([`${CARRIER[c.kind] || c.kind} address${c.addrs.length > 1 ? "es" : ""}`, c.addrs.join("\n")]);
  if ((d.accepts || []).length) rows.push(["Message types", d.accepts.join(", ")]);
  if ((d.profiles || []).length) {
    rows.push(["Profiles", d.profiles.map((p) => `${p.name}, kept ${formatTtl(p.ttl)}${p.archive ? ", archived" : ""}`).join("\n")]);
  }
  const lim = d.limits || {};
  if (lim.message) rows.push(["Size limit", `Messages up to ${formatSize(lim.message)}${lim.compact && lim.compact !== lim.message ? ` (${formatSize(lim.compact)} in one piece)` : ""}`]);
  rows.push(["Receipts", d.receipts ? "Yes: senders can check delivery and read a reply" : "No: senders cannot get a reply"]);
  return rows;
}

function renderFacts(dl, rows) {
  dl.replaceChildren();
  for (const [k, v] of rows) dl.append(el("dt", "", k), el("dd", "", v));
  dl.hidden = rows.length === 0;
}

// ---------- Tor (spec 09) ----------

function torText(t) {
  if (!t || !t.on) return "Tor is off. The app connects to drops directly.";
  const where = t.proxy ? t.proxy.replace(/^socks5h:\/\//, "") : "";
  if (t.reachable === true) return `Tor is working${where ? `, through ${where}` : ""}.${t.checkedAt ? ` Last used at ${formatTime(new Date(t.checkedAt).toISOString())}.` : ""}`;
  if (t.reachable === false) {
    if (!t.proxy || /not running/i.test(t.error || "")) return "Tor is not running. Start Tor Browser or the tor service, then try again. Nothing is sent meanwhile.";
    return `Tor answers at ${where}, but the last request through it failed. Nothing goes around it.`;
  }
  return "Tor is on. It is tested with the next request.";
}

function paintTor(t) {
  const mark = $("tor-mark");
  const on = Boolean(t && t.on);
  mark.hidden = !on;
  mark.classList.toggle("lit", on && t.reachable === true);
  mark.classList.toggle("down", on && t.reachable === false);
  const text = torText(t);
  mark.title = text;
  mark.setAttribute("aria-label", text);
  $("net-tor-on").checked = on;
  $("net-tor-status").textContent = text;
  $("net-tor-status").classList.toggle("bad", on && t.reachable === false);
  $("net-tor-status").classList.toggle("good", on && t.reachable === true);
  $("net-tor-test").hidden = !on;
  if (st) st.tor = t;
}

async function changeTor() {
  $("net-error").hidden = true;
  $("net-note").textContent = "";
  const on = $("net-tor-on").checked;
  if (on) $("net-tor-status").textContent = "Looking for Tor...";
  const r = await api.setTor(on);
  paintTor(r.tor);
}

async function testTor() {
  $("net-tor-status").textContent = "Testing Tor...";
  $("net-tor-test").disabled = true;
  try {
    const t = await api.checkTor(scope.inboxId);
    if (t) paintTor(t);
  } finally {
    $("net-tor-test").disabled = false;
  }
}

// ---------- address lookup (spec 10) ----------

let found = null; // the last lookup result

function openLookup(address) {
  showView("lookup");
  $("lookup-changed").hidden = true;
  if (address !== undefined) {
    $("lookup-address").value = address;
    runLookup();
  } else {
    setTimeout(() => $("lookup-address").focus(), 30);
  }
}

function lookupReset() {
  $("lookup-error").hidden = true;
  $("lookup-result").hidden = true;
  $("lookup-changed").hidden = true;
  $("lookup-mismatch").hidden = true;
}

function isNameAddr(s) {
  return /^[^@\s/:]+@[^@\s/]+\.[^@\s/]+$/.test(String(s).trim());
}

async function runLookup(e) {
  if (e) e.preventDefault();
  const address = $("lookup-address").value.trim();
  if (!address) return;
  lookupReset();
  found = null;
  const dohBox = !$("lookup-doh").hidden;
  const doh = dohBox ? $("lookup-doh-url").value.trim() : "";
  if (dohBox && isNameAddr(address) && !/^https:\/\//i.test(doh)) {
    lookupError({ title: "Pick a secure DNS server first.", detail: "Choose Control D, NextDNS or Quad9, or paste a server address that starts with https://" });
    return;
  }
  $("lookup-busy").hidden = false;
  $("lookup-go").disabled = true;
  let r;
  try {
    if (dohBox && doh && $("lookup-doh-save").checked) {
      const n = await api.setNetwork({ doh });
      if (n.ok) st = n.state;
    }
    r = await api.lookup(address, doh);
  } finally {
    $("lookup-busy").hidden = true;
    $("lookup-go").disabled = false;
  }
  if (r.needDoh) {
    $("lookup-doh").hidden = false;
    $("lookup-doh-url").value = "";
    paintLookupDoh();
    $("lookup-doh-url").focus();
    return;
  }
  if (!r.ok) {
    lookupError(r.error, r);
    return;
  }
  if (isNameAddr(address) && st.app && st.app.doh) $("lookup-doh").hidden = true;
  found = r;
  if (r.contact && r.contact.status === "changed") return showChanged(r);
  renderLookup(r);
}

function lookupError(err, r) {
  $("lookup-error-title").textContent = err.title;
  $("lookup-error-detail").textContent = err.detail || "";
  const mm = Boolean(r && r.mismatch);
  $("lookup-mismatch").hidden = !mm;
  if (mm) {
    $("lookup-expected").textContent = groups(r.expected);
    $("lookup-found").textContent = groups(r.found);
  }
  $("lookup-error").hidden = false;
}

function renderLookup(r) {
  $("lookup-chart").replaceChildren(chart(r.fingerprint));
  $("lookup-fp").textContent = groups(r.fingerprint);
  $("lookup-verified").textContent = "\u2713 The descriptor's signatures verify, and its key is the owner's.";
  const dns = $("lookup-dns");
  dns.hidden = !r.dns;
  if (r.dns) {
    dns.textContent = `Found through DNS (${r.dns.name})${r.dns.validated ? ", checked with DNSSEC" : ", not checked with DNSSEC"}. Whoever controls that DNS controls which key it names: for sensitive use, check this fingerprint with the owner another way.`;
  }
  const line = $("lookup-contact");
  const c = r.contact || { status: "none" };
  line.hidden = c.status === "none";
  line.className = "contact-line";
  if (c.status === "match") {
    line.textContent = `Saved as ${c.contact.name}. The key matches the one you saved.`;
    line.classList.add("good");
  } else if (c.status === "accepted") {
    line.textContent = `Saved as ${c.contact.name}. You accepted this new key.`;
    line.classList.add("good");
  } else if (c.status === "locked") {
    line.textContent = "Your contacts are not open, so this address was not compared with them. Open them under Settings, Contacts.";
  }
  $("lookup-save").hidden = c.status === "match" || c.status === "accepted";
  renderFacts($("lookup-facts"), factRows(r));
  $("lookup-result").hidden = false;
}

function showChanged(r) {
  const c = r.contact.contact;
  $("changed-who").textContent = `Saved as ${c.name} on ${formatFull(c.addedAt)}.`;
  $("changed-compare").hidden = true;
  $("changed-old-chart").replaceChildren(chart(c.fingerprint));
  $("changed-new-chart").replaceChildren(chart(r.fingerprint));
  $("changed-old-fp").textContent = groups(c.fingerprint);
  $("changed-new-fp").textContent = groups(r.fingerprint);
  $("lookup-changed").hidden = false;
  $("changed-cancel").focus();
}

function changedCancel() {
  $("lookup-changed").hidden = true;
  found = null;
  lookupError({ title: "Stopped. Nothing was changed.", detail: "The contact keeps the key you saved. Do not write to this address until you know why its key changed." });
  $("lookup-address").focus();
}

async function changedAccept() {
  if (!found || !found.contact) return;
  const c = found.contact.contact;
  const ok = await confirmDialog({
    title: `Accept the new key for ${c.name}?`,
    text: "From now on the app trusts the new key for this address. The old one stays in the contact's history. Only do this if the owner confirmed the change to you another way.",
    ok: "Accept new key",
    danger: true,
  });
  if (!ok) return $("changed-cancel").focus();
  const r = await api.acceptContactKey(c.id, found.fingerprint);
  if (!r.ok) return lookupError(r.error);
  $("lookup-changed").hidden = true;
  found.contact = { status: "accepted", contact: r.contact };
  renderLookup(found);
}

/** Asks for a name in the in-page dialog. */
async function askName(title, value) {
  const box = el("div", "pass-fields");
  const label = el("label", "field-label", "Name");
  const input = el("input");
  input.type = "text";
  input.maxLength = 120;
  input.value = value || "";
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("dialog-ok").click();
    }
  });
  box.append(label, input);
  setTimeout(() => input.select(), 30);
  const ok = await confirmDialog({ title, text: "Only you see this name.", ok: "Save", extra: box });
  return ok ? input.value.trim() || value : null;
}

async function saveFound() {
  if (!found) return;
  const name = await askName("Save as contact", found.address);
  if (name === null) return;
  const r = await api.addContact({ name, address: found.address, fingerprint: found.fingerprint });
  if (!r.ok) return lookupError({ title: r.error.title, detail: /locked/i.test(r.error.title) ? "Open your contacts under Settings, Contacts, then save again." : r.error.detail });
  found.contact = { status: "match", contact: r.contact };
  renderLookup(found);
}

const paintLookupDoh = suggest("lookup-doh-suggest", "lookup-doh-url");

/** In the add inbox wizard: the drop's facts from a lookup, under the fingerprint (spec 10). */
async function wizardFacts(address, fingerprint) {
  const r = await api.lookup(address, wz && wz.doh ? wz.doh : "");
  if (!wz || !r.ok || r.fingerprint !== fingerprint) return;
  renderFacts($("wiz-drop-facts"), factRows(r));
}

// ---------- contacts (spec 11) ----------

let contactsState = null;
let editingContact = null;

async function loadContacts() {
  const s = await api.contacts();
  if (s && s.ok === false) return;
  renderContacts(s);
}

function renderContacts(s) {
  contactsState = s;
  const locked = !s.readable || (s.sessionOnly && s.vault && !s.open);
  const create = !s.vault;
  $("contacts-session").hidden = !s.sessionOnly;
  $("contacts-locked").hidden = !locked;
  if (locked) {
    $("contacts-locked-title").textContent = create ? "Set a passphrase for your contacts" : s.sessionOnly ? "Open your saved contacts" : "Your contacts are locked";
    $("contacts-locked-text").textContent = create
      ? "Contacts show who you write to, so they are kept sealed with a passphrase. Choose one of at least 10 characters. If you forget it, your contacts cannot be opened by anyone, not you and not us."
      : "Enter your passphrase to open them.";
    $("contacts-pass2").hidden = !create;
    $("contacts-pass2-label").hidden = !create;
    $("contacts-pass-go").textContent = create ? "Set passphrase" : "Open contacts";
  }
  const usable = s.readable;
  $("contacts-add").hidden = !usable;
  $("contacts-io").hidden = !usable;
  if (!usable) $("contact-form").hidden = true;
  const ul = $("contact-list");
  ul.replaceChildren(...(usable ? s.list.map(contactItem) : []));
  $("contacts-empty").hidden = !usable || s.list.length > 0;
}

function contactItem(c) {
  const li = el("li", "contact");
  const ch = el("div", "chart-box tiny");
  ch.setAttribute("aria-hidden", "true");
  ch.append(chart(c.fingerprint));
  const text = el("div", "grow");
  text.append(el("b", "", c.name), el("span", "contact-addr", c.address), el("span", "fp-small", groups(c.fingerprint)));
  const dates = [`Added ${formatTime(c.addedAt)}`, c.lastUsedAt ? `last used ${formatTime(c.lastUsedAt)}` : "not used yet"];
  text.append(el("span", "hint", dates.join("  \u00b7  ")));
  if (c.history.length) {
    const last = c.history[c.history.length - 1];
    text.append(el("span", "hint warn-text", `Key changed ${c.history.length === 1 ? "once" : `${c.history.length} times`}; the new key was accepted on ${formatFull(last.replacedAt)}.`));
  }
  if (c.notes) text.append(el("p", "contact-notes", c.notes));
  const actions = el("div", "card-actions");
  const btn = (label, fn, cls) => {
    const b = el("button", cls || "", label);
    b.type = "button";
    b.addEventListener("click", fn);
    actions.append(b);
  };
  btn("Look up", () => openLookup(c.address));
  btn("Edit", () => openContactForm(c));
  btn(
    "Remove",
    async () => {
      const ok = await confirmDialog({ title: `Remove ${c.name}?`, text: "The saved key goes with it. If you add the address again, the key it shows then is pinned.", ok: "Remove", danger: true });
      if (!ok) return;
      const r = await api.removeContact(c.id);
      if (r.ok) renderContacts(r.contacts);
    },
    "danger",
  );
  li.append(ch, text, actions);
  return li;
}

function openContactForm(c) {
  editingContact = c || null;
  $("contact-form-title").textContent = c ? `Edit ${c.name}` : "Add a contact";
  $("contact-name").value = c ? c.name : "";
  $("contact-address").value = "";
  $("contact-fp").value = "";
  $("contact-notes").value = c ? c.notes : "";
  $("contact-address-row").hidden = Boolean(c);
  $("contact-error").hidden = true;
  $("contact-form").hidden = false;
  setTimeout(() => $(c ? "contact-name" : "contact-name").focus(), 30);
}

async function saveContactForm(e) {
  e.preventDefault();
  $("contact-error").hidden = true;
  const btn = $("contact-save");
  btn.disabled = true;
  let r;
  try {
    if (editingContact) {
      r = await api.updateContact(editingContact.id, { name: $("contact-name").value, notes: $("contact-notes").value });
    } else {
      const fp = $("contact-fp").value.trim();
      btn.textContent = fp ? "Saving..." : "Looking up...";
      r = await api.addContact({ name: $("contact-name").value, address: $("contact-address").value, fingerprint: fp, notes: $("contact-notes").value });
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Save";
  }
  if (!r.ok) {
    $("contact-error").textContent = `${r.error.title} ${r.error.detail || ""}`.trim();
    $("contact-error").hidden = false;
    return;
  }
  $("contact-form").hidden = true;
  renderContacts(r.contacts);
}

async function contactsPass(e) {
  e.preventDefault();
  const s = contactsState;
  const p1 = $("contacts-pass").value;
  const p2 = $("contacts-pass2").value;
  $("contacts-pass").value = "";
  $("contacts-pass2").value = "";
  const r = s && !s.vault ? await api.createContactsVault({ passphrase: p1, confirm: p2 }) : await api.unlockContacts(p1);
  if (!r.ok) {
    $("contacts-note").textContent = "";
    $("contacts-locked-text").textContent = r.wait ? `Too many wrong tries. Wait ${Math.ceil(r.wait / 1000)} seconds, then try again.` : `${r.error.title} ${r.error.detail || ""}`.trim();
    return;
  }
  renderContacts(r.contacts);
}

async function exportContacts() {
  const ok = await confirmDialog({
    title: "Export your contacts?",
    text: "The file is not encrypted: anyone who gets it can see who you write to. It holds names, addresses and fingerprints, not your notes. Delete it once it is on the other Mac.",
    ok: "Export",
  });
  if (!ok) return;
  const r = await api.exportContacts();
  if (r.ok) $("contacts-note").textContent = r.count === 1 ? "1 contact exported" : `${r.count} contacts exported`;
  else if (!r.cancelled) $("contacts-note").textContent = r.error.title;
}

async function importContacts() {
  const r = await api.importContacts();
  if (!r.ok) {
    if (!r.cancelled) $("contacts-note").textContent = r.error.title;
    return;
  }
  const x = r.result;
  const parts = [`Added ${x.added}.`];
  if (x.same) parts.push(`${x.same} already saved.`);
  if (x.conflicts.length) parts.push(`Not imported, because the key differs from the one you saved: ${x.conflicts.join(", ")}. Look them up to see why.`);
  if (x.invalid) parts.push(`${x.invalid} could not be read.`);
  $("contacts-note").textContent = parts.join(" ");
  renderContacts(r.contacts);
}

// ---------- fingerprint card (spec 12) ----------

let sharing = null;

function qrElement(text) {
  const sym = window.NightsideQr.encode(text, "M");
  const NS = "http://www.w3.org/2000/svg";
  const q = 4;
  const n = sym.size + 2 * q;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${n} ${n}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code of the key address");
  const bg = document.createElementNS(NS, "rect");
  bg.setAttribute("width", String(n));
  bg.setAttribute("height", String(n));
  bg.setAttribute("fill", "#ffffff");
  let d = "";
  for (let y = 0; y < sym.size; y++) for (let x = 0; x < sym.size; x++) if (sym.modules[y * sym.size + x]) d += `M${x + q} ${y + q}h1v1h-1z`;
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#06202b");
  svg.append(bg, path);
  return svg;
}

async function openShare(ib) {
  sharing = ib;
  showPane("share");
  $("share-title").textContent = `Share ${ib.name}`;
  $("share-card").hidden = true;
  $("share-actions").hidden = true;
  $("share-note").hidden = true;
  $("share-error").hidden = true;
  $("share-done").textContent = "";
  $("share-busy").hidden = false;
  const r = await api.shareCard(ib.id);
  $("share-busy").hidden = true;
  if (!sharing || sharing.id !== ib.id) return;
  if (!r.ok) {
    $("share-error").textContent = `${r.error.title} ${r.error.detail || ""}`.trim();
    $("share-error").hidden = false;
    return;
  }
  sharing.card = r;
  $("share-chart").replaceChildren(chart(r.fingerprint));
  $("share-name").textContent = r.name;
  $("share-fp").textContent = groups(r.fingerprint);
  $("share-addr").textContent = r.keyAddress || "";
  $("share-qr").replaceChildren(...(r.keyAddress ? [qrElement(r.keyAddress)] : []));
  $("share-qr").hidden = !r.keyAddress;
  $("share-card").hidden = false;
  $("share-note").textContent = r.note || "";
  $("share-note").hidden = !r.note;
  $("share-actions").hidden = false;
  $("share-copy").disabled = !r.keyAddress;
  if (window.qrView) qrView.shareHook(ib);
}

async function shareDone(r, text) {
  if (r && r.ok) $("share-done").textContent = text;
  else if (r && !r.cancelled) $("share-done").textContent = r.error.title;
}

// ---------- drop health (spec 13) ----------

let healthOf = null;
const nextAuto = new Map(); // inbox id -> time of the next automatic check

function openHealth(ib) {
  healthOf = ib;
  showPane("health");
  $("health-title").textContent = `Health of ${ib.name}`;
  $("health-body").replaceChildren();
  runHealth();
}

async function runHealth() {
  if (!healthOf) return;
  const ib = healthOf;
  $("health-busy").hidden = false;
  $("health-run").disabled = true;
  let r;
  try {
    r = await api.health(ib.id);
  } finally {
    $("health-busy").hidden = true;
    $("health-run").disabled = false;
  }
  if (!healthOf || healthOf.id !== ib.id) return;
  if (r.rows) {
    st.rows = r.rows;
    renderRows();
  }
  if (!r.ok) {
    $("health-body").replaceChildren(el("p", "error inline", `${r.error.title} ${r.error.detail || ""}`.trim()));
    return;
  }
  renderHealth(ib, r.health, r.lastCheck);
}

function healthLine(ok, text, detail) {
  const li = el("li", ok === true ? "good" : ok === false ? "bad" : "unknown");
  li.append(el("span", "mark", ok === true ? "\u2713" : ok === false ? "!" : "-"));
  const body = el("div", "grow");
  body.append(el("span", "", text));
  if (detail) body.append(el("span", "hint", detail));
  li.append(body);
  return li;
}

function healthSection(title, ...nodes) {
  const sec = el("section", "health-sec");
  sec.append(el("h4", "", title), ...nodes);
  return sec;
}

function renderHealth(ib, h, lastCheck) {
  const out = [];
  const timeOf = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
  if (h.source === "folder") {
    const ul = el("ul", "health-list");
    ul.append(healthLine(h.folder.exists, h.folder.exists ? "The folder is there." : "The folder cannot be found.", ib.folder));
    if (h.folder.exists) ul.append(healthLine(null, h.folder.waiting === 1 ? "1 sealed message waits in it." : `${h.folder.waiting} sealed messages wait in it.`));
    out.push(healthSection("Folder", ul));
  } else {
    const reach = el("ul", "health-list");
    for (const a of h.addresses) {
      const kind = a.kind === "onion" ? "Onion" : "Web";
      reach.append(healthLine(a.ok, `${kind}: ${a.address}`, a.ok ? `Answered at ${timeOf(a.at)}.${a.note ? ` ${a.note}` : ""}` : a.error));
    }
    if (!h.addresses.length) reach.append(healthLine(false, "No address could be checked."));
    out.push(healthSection("Reachable", reach));

    const desc = el("ul", "health-list");
    const d = h.descriptor;
    if (d.ok) {
      desc.append(healthLine(true, "The signatures verify."));
      if (d.matchesKey === false) desc.append(healthLine(false, "This key file does not own this drop.", "The drop's fingerprint is not your key's. Check that you picked the right key file under Edit."));
      else if (d.matchesKey === true) desc.append(healthLine(true, "The fingerprint matches your key file.", groups(d.fingerprint)));
      out.push(healthSection("Descriptor", desc));
      const dl = el("dl", "facts compact");
      renderFacts(dl, factRows(d));
      out.push(dl);
    } else {
      desc.append(healthLine(false, d.error.title, d.error.detail));
      out.push(healthSection("Descriptor", desc));
    }
  }
  if (h.key && !h.key.ok) {
    const ul = el("ul", "health-list");
    ul.append(healthLine(false, h.key.error.title, h.key.error.detail));
    out.unshift(healthSection("Key file", ul));
  }

  const wait = el("ul", "health-list");
  if (h.waiting) {
    const here = st.privacy.mode === "memory" ? "in this session" : "on this Mac";
    const w = h.waiting;
    const text =
      w.total === 0
        ? "The drop holds no messages right now."
        : `${w.total === 1 ? "1 message is" : `${w.total} messages are`} on the drop. ${
            w.notStored === 0 ? `All of them are ${here} already.` : w.notStored === 1 ? `1 is not ${here} yet.` : `${w.notStored} are not ${here} yet.`
          }`;
    wait.append(healthLine(null, text));
  } else if (h.source !== "folder") wait.append(healthLine(null, "Not known: the drop could not be listed."));
  if (h.source !== "folder") out.push(healthSection("Waiting", wait));

  const last = el("ul", "health-list");
  if (lastCheck) last.append(healthLine(lastCheck.ok, `Last check at ${timeOf(lastCheck.at)}: ${lastCheck.ok ? (lastCheck.added ? `${lastCheck.added} new` : "no new messages") : lastCheck.error}`));
  else last.append(healthLine(null, "No check yet in this session."));
  const next = nextAuto.get(ib.id);
  last.append(healthLine(null, next ? `Next automatic check at ${timeOf(new Date(next).toISOString())}.` : "No automatic checks. You can set them under Edit."));
  out.push(healthSection("Checks", last));

  if (h.source !== "folder") {
    out.push(healthSection("Host storage", el("p", "hint", "The app cannot see how much room the host has left, such as a Vercel Blob quota. Check that with your host.")));
  }

  const row = el("div", "row");
  const btn = (label, fn) => {
    const b = el("button", "", label);
    b.type = "button";
    b.addEventListener("click", fn);
    row.append(b);
  };
  if (h.descriptor && h.descriptor.ok && h.descriptor.token) btn("Inspect descriptor", async () => openInspector(await api.inspectOpen(h.descriptor.token, false), { token: h.descriptor.token }));
  btn("Inspect key file", async () => {
    const r = await api.inspectKey(ib.id);
    openInspector(r, { token: r.token });
  });
  out.push(row);
  $("health-body").replaceChildren(...out);
}

// ---------- envelope inspector (spec 14) ----------

let insp = null;

function openInspector(r, ctx) {
  if (!r || r.cancelled || r.locked) return;
  if (!r.ok) {
    showError(r.error);
    return;
  }
  insp = { ...ctx, name: r.name, tabs: r.tabs, tab: insp && insp.keepTab ? insp.tab : r.tabs[0].id, full: Boolean(r.full), canFull: r.canFull, stored: Boolean(r.stored) };
  if (!insp.tabs.some((t) => t.id === insp.tab)) insp.tab = insp.tabs[0].id;
  paintInspector();
  $("inspector").hidden = false;
  $("insp-close").focus();
}

function paintInspector() {
  $("insp-name").textContent = insp.name || "";
  const tabs = $("insp-tabs");
  tabs.replaceChildren(
    ...insp.tabs.map((t) => {
      const b = el("button", "", t.title);
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(t.id === insp.tab));
      b.addEventListener("click", () => {
        insp.tab = t.id;
        paintInspector();
      });
      return b;
    }),
  );
  const tab = insp.tabs.find((t) => t.id === insp.tab);
  $("insp-text").textContent = tab ? tab.text : "";
  $("insp-full").checked = insp.full;
  $("insp-full-row").hidden = !insp.canFull;
  $("insp-hint").textContent = insp.stored ? "Stored messages keep the manifest as it was printed; no envelope is kept for them." : "";
  $("insp-note").textContent = "";
  if (window.qrView) qrView.inspectorHook(insp);
}

async function inspectFull() {
  if (!insp) return;
  const full = $("insp-full").checked;
  const r = insp.message ? await api.inspectMessage(insp.message.inboxId, insp.message.id, full) : await api.inspectOpen(insp.token, full);
  if (!r.ok) return showError(r.error);
  const keep = insp.tab;
  insp = { ...insp, tabs: r.tabs, full };
  insp.tab = insp.tabs.some((t) => t.id === keep) ? keep : insp.tabs[0].id;
  paintInspector();
}

function closeInspector() {
  $("inspector").hidden = true;
  $("insp-text").textContent = "";
  insp = null;
}

async function inspectMessage() {
  if (!current) return;
  const ref = { inboxId: current.inboxId, id: current.id };
  openInspector(await api.inspectMessage(ref.inboxId, ref.id, false), { message: ref });
}

// ---------- compose (spec 15) ----------

let cz = null; // the composer: { lookup, files, busy }
let suggestPick = -1;

const TYPE_NAMES = { tip: "A tip", contact: "A message to get in touch", report: "A report", file: "Files", secret: "A secret" };
const PROFILE_NAMES = {
  tip: "As a tip, can be answered",
  contact: "As a contact message, can be answered",
  agent: "For an assistant, can be answered",
  secret: "As a secret, cannot be answered",
  file: "As files, cannot be answered",
  report: "As a report, cannot be answered",
  hook: "As an automatic notice, cannot be answered",
};
const typeName = (t) => TYPE_NAMES[String(t).split("/")[0]] || t;

function composeReset() {
  cz = { lookup: null, files: [], busy: false, shownWords: null };
  $("compose-to").value = "";
  $("compose-from").value = "";
  $("compose-text").value = "";
  composeLookupReset();
  renderComposeFiles();
  $("compose-error").hidden = true;
  $("compose-words-text").textContent = "";
  $("compose-form-box").hidden = false;
  $("compose-done").hidden = true;
}

function composeLookupReset() {
  if (cz) cz.lookup = null;
  $("compose-to-error").hidden = true;
  $("compose-owner").hidden = true;
  $("compose-changed").hidden = true;
  $("compose-suggest").hidden = true;
  paintComposeOptions();
  paintComposePlan();
}

/** Opens the composer. A draft in progress is kept (in memory only, decision 2). */
function openCompose(to) {
  if (!st || st.locked) return;
  if (!cz || !$("compose-done").hidden) composeReset();
  showView("compose");
  $("compose-notrace").hidden = st.privacy.mode !== "memory";
  if (to) {
    $("compose-to").value = to;
    composeCheck();
  }
  setTimeout(() => ($("compose-to").value ? $("compose-text") : $("compose-to")).focus(), 30);
}

/** Contacts whose name or address starts with what is typed (spec 11). */
async function paintSuggest() {
  const q = $("compose-to").value.trim().toLowerCase();
  const ul = $("compose-suggest");
  ul.replaceChildren();
  suggestPick = -1;
  if (!q) return (ul.hidden = true);
  const s = await api.contacts();
  const list = s && s.readable ? s.list : [];
  const hits = list.filter((c) => c.name.toLowerCase().includes(q) || c.address.toLowerCase().includes(q)).slice(0, 6);
  for (const c of hits) {
    const li = el("li");
    const b = el("button", "");
    b.type = "button";
    b.append(el("b", "", c.name), el("span", "hint", c.address));
    b.addEventListener("mousedown", (e) => {
      e.preventDefault();
      $("compose-to").value = c.address;
      ul.hidden = true;
      composeCheck();
    });
    li.append(b);
    ul.append(li);
  }
  ul.hidden = hits.length === 0;
}

async function composeCheck(e) {
  if (e) e.preventDefault();
  const address = $("compose-to").value.trim();
  $("compose-suggest").hidden = true;
  if (!address || (cz.lookup && cz.lookup.input === address)) return;
  composeLookupReset();
  $("compose-to-busy").hidden = false;
  $("compose-to-go").disabled = true;
  let r;
  try {
    r = await api.composeLookup(address);
  } finally {
    $("compose-to-busy").hidden = true;
    $("compose-to-go").disabled = false;
  }
  if ($("compose-to").value.trim() !== address) return;
  if (!r || !r.ok) {
    const err = (r && r.error) || { title: "This address could not be checked.", detail: "" };
    $("compose-to-error-title").textContent = r && r.needDoh ? "Name addresses need a secure DNS server." : err.title;
    $("compose-to-error-detail").textContent = r && r.needDoh ? "Choose one under Settings, Network, or use the drop's https address instead." : err.detail || "";
    $("compose-to-error").hidden = false;
    return;
  }
  cz.lookup = r;
  if (r.contact && r.contact.status === "changed") {
    $("compose-changed").hidden = false;
    $("compose-changed-cancel").focus();
    paintComposeOptions();
    paintComposePlan();
    return;
  }
  $("compose-chart").replaceChildren(chart(r.fingerprint));
  const c = r.contact || {};
  $("compose-owner-name").textContent = c.status === "match" || c.status === "accepted" ? c.contact.name : r.address;
  $("compose-fp").textContent = groups(r.fingerprint);
  $("compose-owner-check").textContent = ownerCheckText(r);
  $("compose-owner-check").classList.toggle("unsure", !(c.status === "match" || c.status === "accepted" || r.kind === "key"));
  $("compose-owner").hidden = false;
  paintComposeOptions();
  paintComposePlan();
}

/** In plain words: how sure the app is that this key is the owner's. */
function ownerCheckText(r) {
  const c = r.contact || {};
  if (c.status === "match" || c.status === "accepted") return `\u2713 Verified: the key matches the one you saved for ${c.contact.name}.`;
  if (c.status === "locked") return "Not compared with your contacts yet: they are behind your passphrase, which is asked before sending.";
  if (r.kind === "key") return "\u2713 Verified: the key matches the one in the address.";
  if (r.kind === "name") return "Found through DNS, so not verified another way. For a sensitive message, compare the fingerprint with the owner first.";
  return "Not verified yet: this is the first time the app sees this drop. Save it as a contact to be warned if its key ever changes.";
}

function paintComposeOptions() {
  const r = cz && cz.lookup;
  const accepts = r ? r.accepts || [] : [];
  const profiles = r ? r.profiles || [] : [];
  const fill = (sel, values, label) => {
    const prev = sel.value;
    sel.replaceChildren();
    if (values.length > 1) {
      const o = el("option", "", "Choose...");
      o.value = "";
      sel.append(o);
    }
    for (const v of values) {
      const o = el("option", "", label(v));
      o.value = v;
      sel.append(o);
    }
    if (values.includes(prev)) sel.value = prev;
  };
  fill($("compose-type"), accepts, typeName);
  fill($("compose-profile"), profiles.map((p) => p.name), (n) => {
    const p = profiles.find((x) => x.name === n);
    return `${PROFILE_NAMES[n] || n}${p && p.ttl ? ` (kept up to ${formatTtl(p.ttl)})` : ""}`;
  });
  $("compose-type-row").hidden = accepts.length < 2;
  $("compose-profile-row").hidden = profiles.length < 2;
  const choose = accepts.length > 1 || profiles.length > 1;
  $("compose-more-empty").hidden = choose;
  $("compose-choose-note").hidden = !choose;
  // Hidden behind More options unless the drop needs a choice.
  if (choose) $("compose-more").open = true;
}

function chosenProfile() {
  const r = cz && cz.lookup;
  if (!r) return null;
  const ps = r.profiles || [];
  const name = ps.length === 1 ? ps[0].name : $("compose-profile").value;
  return ps.find((p) => p.name === name) || null;
}

/** What will happen when the person presses Send, said before they do. */
function paintComposePlan() {
  const r = cz && cz.lookup;
  const box = $("compose-plan");
  if (!r || (r.contact && r.contact.status === "changed")) {
    box.hidden = true;
    return;
  }
  const ul = $("compose-plan-list");
  ul.replaceChildren();
  const add = (label, text, cls) => {
    const li = el("li", cls || "");
    li.append(el("b", "", label), el("span", "", text));
    ul.append(li);
  };
  const c = r.contact || {};
  const who = c.status === "match" || c.status === "accepted" ? `${c.contact.name} (${r.address})` : r.address;
  add("Goes to", who);
  const verified = c.status === "match" || c.status === "accepted" || r.kind === "key";
  add("Owner's key", verified ? "Verified." : c.status === "locked" ? "Compared with your contacts once you enter your passphrase." : r.kind === "name" ? "Found through DNS, not verified another way." : "Not verified: seen for the first time.", verified ? "good" : "warn-text");
  const tor = st.tor && st.tor.on;
  add("How", tor ? "Through Tor: the drop cannot see where you are." : "Directly over the internet: the drop and your internet provider can see that this computer connected. Turn on Tor under Settings, Network, to hide that.", tor ? "good" : "");
  const p = chosenProfile();
  const ps = r.profiles || [];
  if (p && p.replies) {
    add(
      "Answer",
      st.privacy.mode === "memory"
        ? "You get ten receipt words to check later whether it arrived and read the answer. No-trace mode: they are kept in memory only and lost when the app quits."
        : "You get ten receipt words to check later whether it arrived and read the answer. The app keeps them for you, behind your passphrase.",
      st.privacy.mode === "memory" ? "warn-text" : "",
    );
  } else if (p || ps.length === 1) add("Answer", "This kind of message cannot be answered, so no receipt words are given.");
  else add("Answer", "Choose how the drop keeps it under More options.");
  box.hidden = false;
  paintComposeSize();
}

function paintComposeSize() {
  const r = cz && cz.lookup;
  const limit = r && r.limits ? r.limits.message : 0;
  const text = new Blob([$("compose-text").value]).size;
  const total = text + (cz ? cz.files.reduce((n, f) => n + (f.size || 0), 0) : 0);
  $("compose-size").hidden = !limit || (cz && !cz.files.length && total < 1024);
  if (!limit) return;
  const pct = Math.min(100, Math.round((100 * total) / limit));
  $("compose-size-bar").style.width = `${pct}%`;
  $("compose-size").classList.toggle("over", total > limit);
  $("compose-size-text").textContent = total > limit ? `${formatSize(total)}: too large. This drop takes up to ${formatSize(limit)}.` : `${formatSize(total)} of ${formatSize(limit)} this drop takes`;
}

function renderComposeFiles() {
  const ul = $("compose-files");
  ul.replaceChildren();
  for (const f of cz ? cz.files : []) {
    const li = el("li");
    li.append(el("span", "", `${f.name}  \u00b7  ${formatSize(f.size)}`));
    const b = el("button", "", "\u00d7");
    b.type = "button";
    b.setAttribute("aria-label", `Remove ${f.name}`);
    b.addEventListener("click", () => {
      cz.files = cz.files.filter((x) => x.token !== f.token);
      renderComposeFiles();
    });
    li.append(b);
    ul.append(li);
  }
  paintComposeSize();
}

function composeError(err) {
  $("compose-error-title").textContent = err ? err.title : "";
  $("compose-error-detail").textContent = err ? err.detail || "" : "";
  $("compose-error").hidden = !err;
}

/**
 * The passphrase the receipt words need (spec 16): set once at the first
 * send that gives words, or entered when it is closed. Resolves true when ready.
 */
async function readyWordsVault(need) {
  if (need === "create") {
    const p = await askPassphrase({
      title: "Set a passphrase for your receipt words",
      text: `Your receipt words need a passphrase to be kept safe: with them, anyone could read the answer to your message. ${CREATE_TEXT}`,
      ok: "Set passphrase",
      create: true,
    });
    if (!p) return false;
    const r = await api.sentVault(p);
    if (!r.ok) {
      composeError(r.error);
      return false;
    }
    if (r.state) st = r.state;
    return true;
  }
  const p = await askPassphrase({ title: "Enter your passphrase", text: "Your contacts and receipt words are kept behind your passphrase. Enter it to go on.", ok: "Continue" });
  if (!p) return false;
  const r = await api.sentVault({ passphrase: p.passphrase });
  if (!r.ok) {
    composeError(r.error);
    return false;
  }
  if (r.state) st = r.state;
  return true;
}

function composeInput() {
  return {
    token: cz.lookup ? cz.lookup.composeToken : "",
    text: $("compose-text").value,
    from: $("compose-from").value,
    type: $("compose-type").value,
    profile: $("compose-profile").value,
    files: cz.files.map((f) => f.token),
  };
}

async function composeSend(e, how) {
  if (e) e.preventDefault();
  if (!cz || cz.busy) return;
  composeError(null);
  if (!cz.lookup) {
    await composeCheck();
    if (!cz.lookup) {
      if ($("compose-to-error").hidden) composeError({ title: "Who is it for?", detail: "Type the drop address or a saved contact's name under To." });
      return;
    }
  }
  if (cz.lookup.contact && cz.lookup.contact.status === "changed") return composeError({ title: "Nothing was sent.", detail: "The key for this address changed since you saved it. Compare the keys first." });
  const seal = how === "seal";
  let armor = false;
  if (seal) {
    const box = el("div", "choice-cards stack");
    for (const [value, title, small, checked] of [
      ["file", "A file", "For a USB stick or a shared folder. Any size the drop takes.", true],
      ["text", "Text to paste", "For an email or a chat. Short messages only.", false],
    ]) {
      const label = el("label", "choice-card");
      const input = el("input");
      input.type = "radio";
      input.name = "seal-as";
      input.value = value;
      input.checked = checked;
      const span = el("span");
      span.append(el("b", "", title), el("small", "", small));
      label.append(input, span);
      box.append(label);
    }
    const ok = await confirmDialog({
      title: "Seal to a file instead?",
      text: "The message is sealed here and saved, without being sent. Carry it to the drop yourself, or give it to someone who can.",
      ok: "Choose where to save",
      extra: box,
    });
    if (!ok) return;
    armor = (box.querySelector("input:checked") || {}).value === "text";
  }
  for (let tries = 0; tries < 3; tries++) {
    cz.busy = true;
    $("compose-send").disabled = true;
    $("compose-seal").disabled = true;
    $("compose-busy").hidden = false;
    $("compose-busy-text").textContent = seal ? "Sealing..." : st.tor && st.tor.on ? "Sending through Tor..." : "Sending...";
    let r;
    try {
      r = seal ? await api.seal({ ...composeInput(), armor }) : await api.send(composeInput());
    } finally {
      cz.busy = false;
      $("compose-send").disabled = false;
      $("compose-seal").disabled = false;
      $("compose-busy").hidden = true;
    }
    if (r.needVault) {
      if (!(await readyWordsVault(r.needVault))) return;
      continue;
    }
    if (r.cancelled) return;
    if (!r.ok) {
      if (r.choose) $("compose-more").open = true;
      return composeError(r.error);
    }
    return composeDone(r, seal);
  }
}

function composeDone(r, seal) {
  const s = r.sent;
  $("compose-form-box").hidden = true;
  $("compose-done").hidden = false;
  $("compose-done-title").textContent = seal ? "Sealed and saved" : s.status === "pending" ? "Not fully sent yet" : "Sent";
  const who = s.toName || s.to;
  if (window.qrView) qrView.composeHook(seal ? r.qrToken : null);
  $("compose-done-text").textContent = seal
    ? `Your message for ${who} is sealed and saved as ${r.file}. Only the owner can open it.`
    : s.status === "pending"
      ? `Your message for ${who} is sealed, but the upload stopped before it finished. Open Sent and choose Finish sending to continue.`
      : `Your message was sealed and handed to ${s.toName ? `${s.toName}'s drop` : `the drop at ${s.to}`}. Only the owner can open it.`;
  $("compose-done-committed").hidden = !s.committed;
  $("compose-done-committed").textContent = s.committed || "";
  $("compose-done-partial").hidden = !r.partial;
  $("compose-done-partial").textContent = r.partial ? `${r.partial.title} ${r.partial.detail || ""}`.trim() : "";
  $("compose-done-vault").hidden = r.wordsWhere !== "vault";
  $("compose-done-memory").hidden = r.wordsWhere !== "memory";
  $("compose-done-none").hidden = r.wordsWhere !== "none";
  $("compose-done-memory-text").textContent =
    st.privacy.mode === "memory"
      ? "No-trace mode is on, so your ten receipt words are kept in memory only. They are lost when the app quits or restarts. With them, you can check later whether your message arrived and read the answer."
      : "Your passphrase was closed while sending, so your ten receipt words are kept in memory only, until the app quits. Write them down now.";
  cz.shownWords = r.words || null;
  $("compose-words-hidden").hidden = false;
  $("compose-words-shown").hidden = true;
  $("compose-words-text").textContent = "";
  $("compose-open-sent").focus();
}

// ---------- sent box (specs 16 and 17) ----------

let sentMode = false;
let sentItems = [];
let sentState = null;
let sentCurrent = null;
let wordsTimer = null;

/** The status of a sent message in plain words, and what it means. */
function sentStatus(rec) {
  if (rec.reply) return ["Replied", "The owner answered. Their reply is below."];
  if (rec.status === "pending") {
    return rec.pendingGone
      ? ["Not fully sent", "The upload stopped, and the sealed copy waiting to be sent went when the app closed or locked. Remove it and send the message again."]
      : ["Not fully sent", "The upload stopped before every part arrived. Finish sending to continue from where it stopped."];
  }
  if (rec.status === "stopped") return ["Stopped", "You stopped this message before it was fully sent."];
  if (rec.expired) return ["Expired", "The drop no longer keeps this message, so the app stopped asking about it."];
  if (rec.status === "acknowledged") return ["Picked up by the owner", "The owner has your message. If they answer, the reply shows here."];
  if (rec.status === "held") return ["Waiting at the drop", "The drop holds your message. The owner has not picked it up yet."];
  if (rec.status === "unknown") return ["No news yet", "The drop knows nothing about this message yet. If you sent it as a file, it may not have reached the drop."];
  if (rec.status === "sealed") return ["Saved to a file", rec.savedAs ? `Saved as ${rec.savedAs}. It is asked about once it reaches the drop.` : "Saved to a file."];
  if (rec.kind === "imported") return ["Not checked yet", "Followed from its receipt words."];
  return ["Sent", rec.receipts ? "The app checks for an answer on its own." : "This drop gives no receipt words, so no answer can come back here."];
}

function paintSentRow() {
  const b = $("sent-row");
  b.setAttribute("aria-current", String(sentMode));
  const replies = sentItems.filter((r) => r.reply && !r.replySeen).length;
  b.querySelector(".inbox-count") && b.querySelector(".inbox-count").remove();
  if (replies) b.append(el("span", "inbox-count", String(replies)));
}

async function openSent() {
  if (!st || st.locked) return;
  if ($("view-inbox").hidden) showView("inbox");
  sentMode = true;
  for (const id of ["list", "empty"]) $(id).hidden = true;
  document.querySelector(".tools:not(#sent-tools)").hidden = true;
  $("sent-tools").hidden = false;
  $("sent-list").hidden = false;
  $("message").hidden = true;
  $("multi").hidden = true;
  renderRows();
  await loadSent();
}

function leaveSent() {
  if (!sentMode) return;
  sentMode = false;
  sentCurrent = null;
  hideWords();
  document.querySelector(".tools:not(#sent-tools)").hidden = false;
  $("sent-tools").hidden = true;
  $("sent-list").hidden = true;
  $("sent-detail").hidden = true;
  $("list").hidden = false;
  paintSentRow();
}

async function loadSent() {
  const r = await api.sentList();
  if (!r || !r.ok) return;
  sentState = r;
  sentItems = r.items;
  $("sent-locked").hidden = !r.wordsLocked;
  paintSentRow();
  if (!sentMode) return;
  const n = sentItems.length;
  $("count").textContent = n === 1 ? "1 sent message" : `${n} sent messages`;
  const ul = $("sent-list");
  ul.replaceChildren();
  if (!n) {
    const li = el("li", "sent-empty");
    li.append(el("p", "hint", "Nothing sent yet. Write to someone with New message."));
    ul.append(li);
  }
  for (const rec of sentItems) {
    const li = el("li");
    li.tabIndex = 0;
    li.dataset.id = rec.id;
    li.classList.toggle("selected", sentCurrent && sentCurrent.id === rec.id);
    li.classList.toggle("unread", Boolean(rec.reply && !rec.replySeen));
    const av = el("div", "avatar");
    av.setAttribute("aria-hidden", "true");
    avatar(av, rec.toName || "");
    const main = el("div", "item-main");
    const top = el("div", "item-top");
    top.append(el("span", "item-from", `To ${rec.toName || rec.to}`), el("span", "item-right", formatTime(rec.sentAt)));
    main.append(top, el("div", "item-preview", rec.firstLine || (rec.keptCopy ? "(empty message)" : "No copy kept")));
    const marks = el("div", "item-marks");
    marks.append(el("span", rec.status === "pending" || rec.badReply ? "warn" : "", sentStatus(rec)[0]));
    if (rec.receipts && rec.wordsWhere === "memory") marks.append(el("span", "warn", rec.words === "here" ? "Words in memory only" : "Words lost"));
    if (rec.badReply && !rec.badReplySeen) marks.append(el("span", "warn", "A reply did not verify"));
    main.append(marks);
    li.append(av, main);
    li.addEventListener("click", () => openSentItem(rec.id));
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openSentItem(rec.id);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = e.key === "ArrowDown" ? li.nextElementSibling : li.previousElementSibling;
        if (next && next.dataset.id) {
          next.focus();
          openSentItem(next.dataset.id);
        }
      }
    });
    ul.append(li);
  }
  if (sentCurrent) {
    const again = sentItems.find((x) => x.id === sentCurrent.id);
    if (again) renderSentItem(again);
    else {
      sentCurrent = null;
      $("sent-detail").hidden = true;
    }
  }
  $("placeholder").hidden = Boolean(sentCurrent);
  if (!sentCurrent) $("placeholder-text").textContent = n ? "Select a sent message to see it." : "Messages you send show here, with their answers.";
}

async function openSentItem(id) {
  hideWords();
  const rec = await api.sentGet(id);
  if (!rec || rec.ok === false) return;
  sentCurrent = rec;
  for (const li of $("sent-list").children) li.classList.toggle("selected", li.dataset.id === id);
  renderSentItem(rec);
  if ((rec.badReply && !rec.badReplySeen) || (rec.reply && !rec.replySeen)) {
    await api.sentSeen(id);
    const it = sentItems.find((x) => x.id === id);
    if (it) Object.assign(it, { replySeen: Boolean(rec.reply), badReplySeen: true });
    const li = [...$("sent-list").children].find((x) => x.dataset.id === id);
    if (li) li.classList.remove("unread");
    paintSentRow();
  }
}

function sentFileList(rec, files, owner) {
  const ul = el("ul", "sent-files");
  for (const f of files) {
    const li = el("li");
    li.append(el("span", "file-name", f.name), el("span", "hint", `  ${formatSize(f.size)}${f.risky ? `  \u00b7  ${f.reason || "could be harmful"}` : ""}`));
    const which = owner ? `reply-part-${f.part}` : f.kept;
    if (which && st.privacy.canExport) {
      if (owner && !f.risky && (f.kind === "image" || f.kind === "pdf")) {
        const o = el("button", "link small", "Open in Preview");
        o.type = "button";
        o.addEventListener("click", () => sentOpen(rec.id, which, false));
        li.append(o);
      }
      const b = el("button", "link small", "Show in Finder");
      b.type = "button";
      b.addEventListener("click", () => sentOpen(rec.id, which, true));
      li.append(b);
    }
    ul.append(li);
  }
  return ul;
}

async function sentOpen(id, which, reveal) {
  const r = await api.openSentFile(id, which, reveal);
  if (r && r.ok && r.temporary) setStatus("Opened a temporary copy kept in memory. It is removed when the app locks or quits.");
  else if (r && !r.ok) showError(r.error);
}

function renderSentItem(rec) {
  $("placeholder").hidden = true;
  $("message").hidden = true;
  const art = $("sent-detail");
  art.hidden = false;
  avatar($("sent-avatar"), rec.toName || "");
  $("sent-to").textContent = `To ${rec.toName || rec.to}`;
  const how = rec.kind === "sealed" ? "Sealed to a file" : rec.kind === "imported" ? "Followed from receipt words" : rec.tor ? "Sent through Tor" : "Sent directly";
  $("sent-meta").textContent = `${how} on ${formatFull(rec.sentAt)}${rec.toName ? `  \u00b7  ${rec.to}` : ""}`;
  $("sent-meta").title = rec.envelopeId || "";
  const [title, detail] = sentStatus(rec);
  $("sent-status-text").textContent = title;
  const parts = [detail];
  if (rec.committed) parts.push(`${rec.committed}.`);
  if (rec.lastCheckAt) parts.push(`Last checked ${formatFull(rec.lastCheckAt)}.`);
  if (rec.expiresAt && !rec.reply && !rec.expired && rec.receipts) parts.push(`The drop keeps it until ${formatFull(rec.expiresAt)} at the latest.`);
  $("sent-status-detail").textContent = parts.join(" ");
  $("sent-memory-note").hidden = !(rec.receipts && rec.wordsWhere === "memory");
  $("sent-bad-reply").hidden = !rec.badReply;
  $("sent-check-error").hidden = !rec.lastCheckError;
  $("sent-check-error").textContent = rec.lastCheckError || "";
  $("sent-pending").hidden = !(rec.status === "pending" && !rec.pendingGone);
  $("sent-check-one").hidden = !rec.receipts || Boolean(rec.reply) || rec.expired || rec.status === "pending" || rec.status === "stopped";

  // The thread: your message, then the owner's reply (spec 17).
  const ol = $("sent-thread");
  ol.replaceChildren();
  const mine = el("li", "bubble mine");
  mine.append(el("p", "bubble-who", rec.kind === "imported" ? "You, sent elsewhere" : `You, ${formatFull(rec.sentAt)}`));
  if (rec.kind === "imported") mine.append(el("p", "hint", rec.firstLine ? `Sent elsewhere: ${rec.firstLine}` : "Sent elsewhere. Only its receipt words were added here."));
  else if (rec.keptCopy) {
    if (rec.text) mine.append(el("pre", "body", rec.text));
    if (rec.from) mine.append(el("p", "hint", `Your contact details: ${rec.from}`));
  } else mine.append(el("p", "hint", "No copy kept. Turn on Keep a copy of what I send under Settings, Privacy, to keep your next messages."));
  if (rec.files.length) mine.append(sentFileList(rec, rec.files, false));
  ol.append(mine);
  if (rec.reply) {
    const theirs = el("li", "bubble theirs");
    theirs.append(el("p", "bubble-who", `${rec.toName || "The owner"}, ${formatFull(rec.reply.receivedAt)}`));
    theirs.append(el("p", "ok-line", "\u2713 Signed by the owner"));
    theirs.append(el("pre", "body", rec.reply.text || "(no text)"));
    if (rec.reply.files.length) {
      if (rec.reply.files.some((f) => f.risky)) theirs.append(el("p", "hint warn-text", "A file could be harmful, so the app will not open it. If you must look at it, do so on a separate computer that holds nothing important."));
      theirs.append(sentFileList(rec, rec.reply.files, true));
    }
    ol.append(theirs);
  }

  $("sent-words").hidden = !rec.receipts;
  const note = rec.words === "locked" ? "Your passphrase is asked first." : rec.words === "lost" ? "Not on this computer any more: they were kept in memory only." : "";
  $("sent-words-note").textContent = note;
  $("sent-reveal").disabled = rec.words === "lost";
  $("sent-reveal").textContent = st.privacy.biometric ? `Show receipt words with ${IS_WIN ? "Windows Hello" : "Touch ID"}` : "Show receipt words";
}

/** Shows the words for 30 seconds after Touch ID or the passphrase, every time (spec 16). */
async function revealWords() {
  if (!sentCurrent) return;
  const id = sentCurrent.id;
  let r = null;
  if (st.privacy.biometric) {
    r = await api.revealWords(id, { biometric: true });
    if (r && r.cancelled && !st.privacy.vault) return;
  }
  if (!r || r.cancelled || (!r.ok && !r.needVault && st.privacy.vault)) {
    if (st.privacy.vault) {
      const p = await askPassphrase({ title: "Show the receipt words?", text: "Enter your passphrase. The words show for 30 seconds.", ok: "Show" });
      if (!p) return;
      r = await api.revealWords(id, { passphrase: p.passphrase });
    } else if (!r) {
      const ok = await confirmDialog({ title: "Show the receipt words?", text: "Check that nobody can see your screen. The words show for 30 seconds.", ok: "Show" });
      if (!ok) return;
      r = await api.revealWords(id, { confirm: true });
    }
  }
  if (r && r.needVault) {
    if (!(await readyWordsVault("unlock"))) return;
    return revealWords();
  }
  if (!r || !r.ok) {
    if (r && r.error) showError(r.error);
    return;
  }
  if (!sentCurrent || sentCurrent.id !== id) return;
  $("sent-words-text").textContent = r.words;
  $("sent-words-hidden").hidden = true;
  $("sent-words-shown").hidden = false;
  let left = Math.round((r.showMs || 30000) / 1000);
  $("sent-words-timer").textContent = `Hidden in ${left} s`;
  clearInterval(wordsTimer);
  wordsTimer = setInterval(() => {
    left--;
    if (left <= 0) return hideWords();
    $("sent-words-timer").textContent = `Hidden in ${left} s`;
  }, 1000);
}

function hideWords() {
  clearInterval(wordsTimer);
  wordsTimer = null;
  $("sent-words-text").textContent = "";
  $("sent-words-shown").hidden = true;
  $("sent-words-hidden").hidden = false;
}

/** Copies the words; the main process clears the clipboard after 60 seconds if it still holds them. */
async function copyWords(text) {
  if (!text) return;
  await api.copySecret(text);
  setStatus("Copied. The clipboard is cleared in 60 seconds.");
}

async function sentCheck(ids) {
  $("sent-check").disabled = true;
  $("sent-check-one").disabled = true;
  setStatus("Checking for replies...");
  signal(true);
  try {
    const r = await api.sentCheck(ids || null);
    if (!r.ok) {
      showError(r.error);
      setStatus("");
    } else {
      if (r.error) showError(r.error);
      setStatus(r.replies ? (r.replies === 1 ? "A reply arrived" : `${r.replies} replies arrived`) : r.checked ? `No new reply  \u00b7  ${formatTime(new Date().toISOString())}` : "Nothing to check");
      if (r.replies) arrived();
    }
    await loadSent();
  } finally {
    signal(false);
    $("sent-check").disabled = false;
    $("sent-check-one").disabled = false;
  }
}

async function importReceipt() {
  const box = el("div", "pass-fields");
  const field = (label, type) => {
    const l = el("label", "field-label", label);
    const input = el(type === "area" ? "textarea" : "input");
    if (type !== "area") input.type = "text";
    else input.rows = 3;
    input.autocomplete = "off";
    input.spellcheck = false;
    box.append(l, input);
    return input;
  };
  const address = field("Drop address you sent to");
  address.placeholder = "https://example.com/nightside/v1 or tips@example.com";
  const words = field("The ten receipt words", "area");
  const label = field("What was it about? (optional, only you see this)");
  setTimeout(() => address.focus(), 30);
  const ok = await confirmDialog({
    title: "Import receipt words",
    text: "For a message you sent somewhere else, such as a drop's web page. The app then checks it for an answer like the ones you send from here.",
    ok: "Import",
    extra: box,
  });
  const input = { address: address.value, words: words.value, label: label.value };
  words.value = "";
  box.remove();
  if (!ok) return;
  for (let tries = 0; tries < 3; tries++) {
    setStatus("Importing...");
    const r = await api.importReceipt(input);
    setStatus("");
    if (r.needVault) {
      if (!(await readyWordsVault(r.needVault))) return;
      continue;
    }
    if (!r.ok) return showError(r.error);
    await loadSent();
    return openSentItem(r.sent.id);
  }
}

async function removeSent() {
  if (!sentCurrent) return;
  const ok = await confirmDialog({
    title: "Remove this message from Sent?",
    text: sentCurrent.receipts ? "Its receipt words go with it, so you can no longer check it for an answer here. This cannot be undone." : "This cannot be undone.",
    ok: "Remove",
    danger: true,
  });
  if (!ok) return;
  const r = await api.removeSent(sentCurrent.id);
  if (!r.ok) return showError(r.error);
  sentCurrent = null;
  $("sent-detail").hidden = true;
  await loadSent();
}

async function resumeSent() {
  if (!sentCurrent) return;
  $("sent-resume").disabled = true;
  setStatus("Finishing the upload...");
  try {
    const r = await api.resumeSent(sentCurrent.id);
    if (!r.ok) showError(r.error);
    setStatus(r.ok ? "Sent" : "");
    await loadSent();
  } finally {
    $("sent-resume").disabled = false;
  }
}

async function discardSent() {
  if (!sentCurrent) return;
  const ok = await confirmDialog({ title: "Stop sending this message?", text: "The part not sent yet is deleted. What a drop already received expires there unread.", ok: "Stop it", danger: true });
  if (!ok) return;
  const r = await api.discardSent(sentCurrent.id);
  if (!r.ok) showError(r.error);
  await loadSent();
}

$("compose-btn").addEventListener("click", () => openCompose());
$("compose-back").addEventListener("click", () => {
  // Words shown once after a send leave the page with the confirmation.
  if (!$("compose-done").hidden) composeReset();
  showView("inbox");
  if (sentMode) loadSent();
  else loadList();
});
$("compose-to-form").addEventListener("submit", composeCheck);
$("compose-to").addEventListener("input", () => {
  if (cz && cz.lookup && cz.lookup.input !== $("compose-to").value.trim()) composeLookupReset();
  paintSuggest();
});
$("compose-to").addEventListener("blur", () => setTimeout(() => {
  $("compose-suggest").hidden = true;
  if ($("compose-to").value.trim() && document.activeElement !== $("compose-to-go")) composeCheck();
}, 150));
$("compose-to").addEventListener("keydown", (e) => {
  const items = [...$("compose-suggest").querySelectorAll("button")];
  if ($("compose-suggest").hidden || !items.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    suggestPick = (suggestPick + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items.forEach((b, n) => b.classList.toggle("active", n === suggestPick));
  } else if (e.key === "Enter" && suggestPick >= 0) {
    e.preventDefault();
    items[suggestPick].dispatchEvent(new MouseEvent("mousedown"));
  }
});
$("compose-form").addEventListener("submit", (e) => composeSend(e, "send"));
$("compose-seal").addEventListener("click", () => composeSend(null, "seal"));
$("compose-text").addEventListener("input", paintComposeSize);
$("compose-type").addEventListener("change", paintComposePlan);
$("compose-profile").addEventListener("change", paintComposePlan);
$("compose-attach").addEventListener("click", async () => {
  cz.files = cz.files.concat(await api.pickComposeFiles());
  renderComposeFiles();
});
$("compose-changed-cancel").addEventListener("click", () => {
  $("compose-changed").hidden = true;
  cz.lookup = null;
  composeError({ title: "Stopped. Nothing was sent.", detail: "Do not write to this address until you know why its key changed." });
});
$("compose-changed-compare").addEventListener("click", () => openLookup($("compose-to").value.trim()));
$("compose-open-sent").addEventListener("click", async () => {
  composeReset();
  await openSent();
  if (sentItems[0]) openSentItem(sentItems[0].id);
});
$("compose-another").addEventListener("click", () => {
  composeReset();
  openCompose();
});
$("compose-words-show").addEventListener("click", () => {
  if (!cz || !cz.shownWords) return;
  $("compose-words-text").textContent = cz.shownWords;
  // Shown once: the words leave the page's memory here.
  cz.shownWords = null;
  $("compose-words-hidden").hidden = true;
  $("compose-words-shown").hidden = false;
});
$("compose-words-copy").addEventListener("click", () => copyWords($("compose-words-text").textContent));
$("sent-row").addEventListener("click", () => openSent());
$("sent-check").addEventListener("click", () => sentCheck(null));
$("sent-check-one").addEventListener("click", () => sentCurrent && sentCheck([sentCurrent.id]));
$("sent-import").addEventListener("click", importReceipt);
$("sent-unlock").addEventListener("click", async () => {
  if (await readyWordsVault("unlock")) loadSent();
});
$("sent-remove").addEventListener("click", removeSent);
$("sent-resume").addEventListener("click", resumeSent);
$("sent-discard").addEventListener("click", discardSent);
$("sent-reveal").addEventListener("click", revealWords);
$("sent-words-hide").addEventListener("click", hideWords);
$("sent-words-copy").addEventListener("click", () => copyWords($("sent-words-text").textContent));
$("priv-keep-copy").addEventListener("change", async () => {
  const r = await api.setKeepCopy($("priv-keep-copy").checked);
  if (r.ok && r.state) st = r.state;
  $("priv-note").textContent = r.ok ? "Saved" : "";
});
api.onSentChanged(() => {
  if (sentMode && !$("view-inbox").hidden) loadSent();
  else api.sentList().then((r) => {
    if (r && r.ok) {
      sentItems = r.items;
      paintSentRow();
    }
  });
});

// ---------- menu ----------

api.onMenu(async (action) => {
  if (!st || st.locked || !$("view-lock").hidden) return;
  if (!$("dialog").hidden) return;
  if (action === "lookup") openLookup();
  else if (action === "contacts") openSettings("contacts");
  else if (action === "inspect-file") openInspector(await api.inspectPick(), {});
  else if (action === "inspect-message" && !$("view-inbox").hidden && !sentMode) inspectMessage();
  else if (action === "compose") openCompose();
  else if (action === "sent") openSent();
  else if (action === "read-qr" && window.qrView) qrView.openReader();
});
api.onTor(paintTor);
api.onBusy(paintBusy);
api.busyState().then(paintBusy);
api.onAppError((e) => {
  if (!$("view-settings").hidden) {
    $("net-error").textContent = e.title;
    $("net-error").hidden = false;
  } else showError(e);
});
api.onVaultLocked(() => {
  if (!$("view-settings").hidden && !document.querySelector('[data-pane="contacts"]').hidden) loadContacts();
});
api.onDropInspect((r) => {
  if (st && !st.locked) openInspector(r, { token: r && r.token });
});

$("net-tor-on").addEventListener("change", changeTor);
$("net-tor-test").addEventListener("click", testTor);
$("lookup-form").addEventListener("submit", runLookup);
$("lookup-back").addEventListener("click", () => {
  if (st.inboxes && st.inboxes.length) {
    showView("inbox");
    loadList();
  } else showView("welcome");
});
$("lookup-save").addEventListener("click", saveFound);
$("lookup-inspect").addEventListener("click", async () => {
  if (found && found.token) openInspector(await api.inspectOpen(found.token, false), { token: found.token });
});
$("changed-cancel").addEventListener("click", changedCancel);
$("changed-check").addEventListener("click", () => {
  $("changed-compare").hidden = false;
});
$("changed-accept").addEventListener("click", changedAccept);
$("contacts-add").addEventListener("click", () => openContactForm(null));
$("contact-form").addEventListener("submit", saveContactForm);
$("contact-cancel").addEventListener("click", () => ($("contact-form").hidden = true));
$("contacts-pass-form").addEventListener("submit", contactsPass);
$("contacts-export").addEventListener("click", exportContacts);
$("contacts-import").addEventListener("click", importContacts);
$("share-back").addEventListener("click", () => showPane("inboxes"));
$("health-back").addEventListener("click", () => {
  healthOf = null;
  showPane("inboxes");
});
$("health-run").addEventListener("click", runHealth);
$("share-copy").addEventListener("click", async () => {
  if (!sharing || !sharing.card || !sharing.card.keyAddress) return;
  await api.copy(sharing.card.keyAddress);
  shareDone({ ok: true }, "Copied");
});
$("share-png").addEventListener("click", async () => {
  if (!sharing) return;
  const b = $("share-card").getBoundingClientRect();
  shareDone(await api.saveCardPng(sharing.id, { x: b.left, y: b.top, width: b.width, height: b.height }), "Saved");
});
$("share-svg").addEventListener("click", async () => {
  if (sharing) shareDone(await api.saveChartSvg(sharing.id), "Saved");
});
$("insp-close").addEventListener("click", closeInspector);
$("insp-full").addEventListener("change", inspectFull);
$("insp-copy").addEventListener("click", async () => {
  await api.copy($("insp-text").textContent);
  $("insp-note").textContent = "Copied";
});
$("inspector").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeInspector();
});

// ---------- start ----------

async function start() {
  st = await api.state();
  paintBand();
  paintTor(st.tor);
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
  // Replies to sent messages: asked once at launch, then on the inbox timer.
  api.sentAutoCheck().then(() => loadSent());
}

window.CardArt.decorate();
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
