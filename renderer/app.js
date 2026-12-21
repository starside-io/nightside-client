"use strict";

const api = window.nightside;
const $ = (id) => document.getElementById(id);

let messages = [];
let selectedId = null;
let current = null; // the message shown
let replyFiles = [];
let timer = null;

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
  if (from) {
    node.textContent = initials(from);
  } else {
    const img = el("img");
    img.src = "satellite.svg";
    img.alt = "";
    node.append(img);
  }
}

function showError(text) {
  const box = $("error");
  box.hidden = !text;
  box.textContent = text || "";
}

function setStatus(text) {
  $("status").textContent = text || "";
}

function busy(on) {
  document.body.classList.toggle("busy", on);
}

// ---------- views ----------

function showView(name) {
  $("view-inbox").hidden = name !== "inbox";
  $("view-settings").hidden = name !== "settings";
  $("settings-btn").setAttribute("aria-pressed", String(name === "settings"));
}

// ---------- inbox ----------

function renderList() {
  const list = $("list");
  list.replaceChildren();
  $("empty").hidden = messages.length > 0;
  const unread = messages.filter((m) => !m.read).length;
  $("count").textContent =
    (messages.length === 1 ? "1 message" : `${messages.length} messages`) + (unread ? `  \u00b7  ${unread} unread` : "");
  api.setBadge(unread);
  $("placeholder-text").textContent = messages.length ? "Select a message to read it." : "Waiting for the first message.";
  messages.forEach((m, i) => {
    const li = el("li");
    li.tabIndex = 0;
    li.dataset.id = m.id;
    li.style.animationDelay = `${Math.min(i, 12) * 25}ms`;
    if (m.id === selectedId) li.classList.add("selected");
    if (!m.read) li.classList.add("unread");
    const av = el("div", "avatar");
    av.setAttribute("aria-hidden", "true");
    avatar(av, m.from);
    const main = el("div", "item-main");
    const top = el("div", "item-top");
    top.append(el("span", "item-from", m.from || "No contact details"), el("span", "", formatTime(m.receivedAt)));
    main.append(top, el("div", "item-preview", m.preview || "(empty message)"));
    const marks = [];
    if (m.attachmentCount) marks.push(m.attachmentCount === 1 ? "1 file" : `${m.attachmentCount} files`);
    if (m.replied) marks.push("Replied \u2713");
    if (marks.length) {
      const row = el("div", "item-marks");
      for (const t of marks) row.append(el("span", "", t));
      main.append(row);
    }
    li.append(av, main);
    li.addEventListener("click", () => select(m.id));
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(m.id);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = e.key === "ArrowDown" ? li.nextElementSibling : li.previousElementSibling;
        if (next) {
          next.focus();
          select(next.dataset.id);
        }
      }
    });
    list.append(li);
  });
}

async function refresh() {
  messages = await api.list();
  if (selectedId && !messages.some((m) => m.id === selectedId)) selectedId = null;
  renderList();
  if (selectedId) await renderDetail(selectedId);
}

async function select(id) {
  selectedId = id;
  for (const li of $("list").children) li.classList.toggle("selected", li.dataset.id === id);
  await renderDetail(id);
  const m = messages.find((x) => x.id === id);
  if (m && !m.read) {
    await api.markRead(id);
    m.read = true;
    // Update in place: a full re-render would replay the list's entrance.
    for (const li of $("list").children) if (li.dataset.id === id) li.classList.remove("unread");
    const unread = messages.filter((x) => !x.read).length;
    $("count").textContent =
      (messages.length === 1 ? "1 message" : `${messages.length} messages`) + (unread ? `  \u00b7  ${unread} unread` : "");
    api.setBadge(unread);
  }
}

function fileTile(m, a) {
  const li = el("li", "file");
  let thumb;
  if (a.image) {
    thumb = el("button", "thumb");
    thumb.type = "button";
    thumb.setAttribute("aria-label", `Preview ${a.name}`);
    const img = el("img");
    img.alt = "";
    thumb.append(img);
    api.image(m.id, a.part).then((url) => {
      if (url) img.src = url;
    });
    thumb.addEventListener("click", () => openLightbox(m, a));
  } else {
    const ext = (a.name.match(/\.([a-z0-9]{1,5})$/i) || [])[1];
    thumb = el("div", "thumb doc", ext ? ext.toUpperCase() : "FILE");
  }
  const info = el("div", "file-info");
  const name = el("span", "file-name", a.name);
  name.title = a.name;
  const actions = el("div", "file-actions");
  if (a.image) {
    const open = el("button", "", "Open");
    open.type = "button";
    open.addEventListener("click", () => api.open(m.id, a.part));
    actions.append(open);
  }
  const finder = el("button", "", "Show in Finder");
  finder.type = "button";
  finder.addEventListener("click", () => api.reveal(m.id, a.part));
  actions.append(finder);
  info.append(name, el("span", "file-size", formatSize(a.size)), actions);
  li.append(thumb, info);
  return li;
}

async function renderDetail(id) {
  const m = await api.get(id);
  current = m;
  if (!m) {
    $("message").hidden = true;
    $("placeholder").hidden = false;
    return;
  }
  const article = $("message");
  $("placeholder").hidden = true;
  // Replay the entrance when switching messages.
  if (article.dataset.id !== m.id) {
    article.hidden = true;
    void article.offsetWidth;
    article.dataset.id = m.id;
  }
  article.hidden = false;
  avatar($("msg-avatar"), m.from);
  $("msg-from").textContent = m.from || "No contact details";
  $("msg-meta").textContent = `Received ${formatFull(m.receivedAt)}`;
  $("msg-meta").title = m.id;
  $("msg-body").textContent = m.body || "(empty message)";

  const grid = $("attachment-list");
  grid.replaceChildren(...m.attachments.map((a) => fileTile(m, a)));
  $("attachments").hidden = m.attachments.length === 0;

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
    if (form.dataset.id !== m.id) {
      $("reply-text").value = "";
      replyFiles = [];
      renderReplyFiles();
      form.dataset.id = m.id;
    }
    form.hidden = !m.canReply;
  }
}

// ---------- lightbox ----------

let lightboxFile = null;

async function openLightbox(m, a) {
  lightboxFile = { id: m.id, part: a.part };
  $("lightbox-name").textContent = a.name;
  $("lightbox-img").src = (await api.image(m.id, a.part)) || "";
  $("lightbox").hidden = false;
  $("lightbox-close").focus();
}

function closeLightbox() {
  $("lightbox").hidden = true;
  $("lightbox-img").removeAttribute("src");
  lightboxFile = null;
}

// ---------- actions ----------

async function check() {
  const btn = $("check");
  btn.disabled = true;
  busy(true);
  setStatus("Checking for messages...");
  showError(null);
  try {
    const r = await api.check();
    await refresh();
    const n = r.added ? r.added.length : 0;
    if (!r.ok) {
      showError(`Check failed: ${r.error}`);
      setStatus(n === 0 ? "" : `${n} new before the error`);
      return;
    }
    setStatus(n === 0 ? `No new messages  \u00b7  ${formatTime(new Date().toISOString())}` : n === 1 ? "1 new message" : `${n} new messages`);
  } catch (err) {
    showError(`Check failed: ${err.message}`);
    setStatus("");
  } finally {
    btn.disabled = false;
    busy(false);
  }
}

async function waiting() {
  const btn = $("waiting-btn");
  btn.disabled = true;
  busy(true);
  showError(null);
  setStatus("Asking the drop...");
  try {
    const r = await api.waiting();
    if (!r.ok) {
      showError(`Could not list the drop: ${r.error}`);
      setStatus("");
      return;
    }
    const total = r.total === 1 ? "1 message on the drop" : `${r.total} messages on the drop`;
    setStatus(`${total}, ${r.unread} not stored here yet`);
  } finally {
    btn.disabled = false;
    busy(false);
  }
}

function renderReplyFiles() {
  const ul = $("reply-files");
  ul.replaceChildren();
  for (const f of replyFiles) {
    const li = el("li");
    li.append(el("span", "", f.name));
    const btn = el("button", "", "\u00d7");
    btn.type = "button";
    btn.setAttribute("aria-label", `Remove ${f.name}`);
    btn.addEventListener("click", () => {
      replyFiles = replyFiles.filter((x) => x.token !== f.token);
      renderReplyFiles();
    });
    li.append(btn);
    ul.append(li);
  }
}

async function sendReply(e) {
  e.preventDefault();
  if (!selectedId) return;
  const text = $("reply-text").value;
  if (!text.trim()) return;
  const btn = $("send");
  btn.disabled = true;
  busy(true);
  showError(null);
  setStatus("Sending the reply...");
  try {
    const r = await api.reply(selectedId, text, replyFiles.map((f) => f.token));
    if (!r.ok) {
      showError(`Reply failed: ${r.error}`);
      setStatus("");
    } else {
      setStatus("Reply sent");
      replyFiles = [];
      renderReplyFiles();
      await refresh();
    }
  } finally {
    btn.disabled = false;
    busy(false);
  }
}

// ---------- settings ----------

let saved = null; // the config as stored

function radio(name) {
  const r = document.querySelector(`input[name="${name}"]:checked`);
  return r ? r.value : "";
}

function setRadio(name, value) {
  for (const r of document.querySelectorAll(`input[name="${name}"]`)) r.checked = r.value === value;
}

function readForm() {
  return {
    source: radio("source"),
    dropUrl: $("drop-url").value,
    folder: $("folder").value,
    keyFile: $("key-file").value,
    afterRead: radio("after-read"),
    ackFailed: $("ack-failed").checked,
    doh: $("doh").value,
    torProxy: $("tor-proxy").value,
    via: $("via").value,
    checkOnLaunch: $("check-on-launch").checked,
    autoCheckMinutes: Number($("auto-check").value || 0),
  };
}

function fillForm(cfg) {
  setRadio("source", cfg.source);
  $("drop-url").value = cfg.dropUrl;
  $("folder").value = cfg.folder;
  $("key-file").value = cfg.keyFile;
  setRadio("after-read", cfg.afterRead);
  $("ack-failed").checked = cfg.ackFailed;
  $("doh").value = cfg.doh;
  $("tor-proxy").value = cfg.torProxy;
  $("via").value = cfg.via;
  $("check-on-launch").checked = cfg.checkOnLaunch;
  $("auto-check").value = String(cfg.autoCheckMinutes);
  syncForm();
}

function syncForm() {
  $("folder-row").hidden = radio("source") !== "folder";
  const keep = radio("after-read") === "keep";
  $("ack-failed").disabled = keep;
  if (keep) $("ack-failed").checked = false;
  const dirty = saved && JSON.stringify(readForm()) !== JSON.stringify({ ...saved, autoCheckMinutes: Number(saved.autoCheckMinutes) });
  $("save-bar").classList.toggle("dirty", Boolean(dirty));
  if (dirty) $("saved-note").textContent = "";
}

function showPane(name) {
  for (const b of document.querySelectorAll("#settings-menu button")) {
    if (b.dataset.section === name) b.setAttribute("aria-current", "true");
    else b.removeAttribute("aria-current");
  }
  for (const p of document.querySelectorAll(".pane")) p.hidden = p.dataset.pane !== name;
}

async function openSettings() {
  saved = await api.getConfig();
  fillForm(saved);
  const info = await api.info();
  $("store-path").textContent = info.store;
  $("config-path").textContent = info.config;
  $("app-version").textContent = `Nightside Client ${info.version}`;
  $("settings-error").hidden = true;
  $("saved-note").textContent = "";
  showView("settings");
}

async function saveSettings(e) {
  e.preventDefault();
  const r = await api.setConfig(readForm());
  if (!r.ok) {
    $("settings-error").textContent = r.error;
    $("settings-error").hidden = false;
    return;
  }
  $("settings-error").hidden = true;
  saved = r.config;
  fillForm(saved);
  $("saved-note").textContent = "Saved";
  schedule(saved);
}

function schedule(cfg) {
  if (timer) clearInterval(timer);
  timer = cfg.autoCheckMinutes > 0 ? setInterval(check, cfg.autoCheckMinutes * 60 * 1000) : null;
}

// ---------- wiring ----------

$("check").addEventListener("click", check);
$("waiting-btn").addEventListener("click", waiting);
$("reply-form").addEventListener("submit", sendReply);
$("settings-btn").addEventListener("click", () => ($("view-settings").hidden ? openSettings() : showView("inbox")));
$("settings-back").addEventListener("click", () => showView("inbox"));
$("settings-form").addEventListener("submit", saveSettings);
$("settings-form").addEventListener("input", syncForm);
$("settings-form").addEventListener("change", syncForm);
$("settings-discard").addEventListener("click", () => {
  if (saved) fillForm(saved);
  $("settings-error").hidden = true;
});
for (const b of document.querySelectorAll("#settings-menu button")) {
  b.addEventListener("click", () => showPane(b.dataset.section));
}
$("open-store").addEventListener("click", () => api.revealStore());
$("pick-key").addEventListener("click", async () => {
  const p = await api.pickKeyFile();
  if (p) {
    $("key-file").value = p;
    syncForm();
  }
});
$("pick-folder").addEventListener("click", async () => {
  const p = await api.pickFolder();
  if (p) {
    $("folder").value = p;
    syncForm();
  }
});
$("attach").addEventListener("click", async () => {
  replyFiles = replyFiles.concat(await api.pickReplyFiles());
  renderReplyFiles();
});
$("lightbox-close").addEventListener("click", closeLightbox);
$("lightbox-open").addEventListener("click", () => lightboxFile && api.open(lightboxFile.id, lightboxFile.part));
$("lightbox-finder").addEventListener("click", () => lightboxFile && api.reveal(lightboxFile.id, lightboxFile.part));
$("lightbox").addEventListener("click", (e) => {
  if (e.target === e.currentTarget || e.target === $("lightbox-img")) closeLightbox();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("lightbox").hidden) closeLightbox();
  else if (!$("view-settings").hidden) showView("inbox");
});

api.getConfig().then(async (cfg) => {
  schedule(cfg);
  await refresh();
  // First run: nothing is set up yet, so start on the settings page.
  if (!cfg.keyFile || (cfg.source === "drop" ? !cfg.dropUrl : !cfg.folder)) return openSettings();
  if (cfg.checkOnLaunch) await check();
});
