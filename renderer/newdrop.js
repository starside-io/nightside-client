"use strict";

// New drop wizard (docs/specs/20-new-drop-wizard.md).
//
// Seven steps: name, key, where, sign, name address, host, add as inbox. The
// main process makes every file with the command line and hands the page a
// token for the drop being made, never its paths. This file uses the helpers
// of app.js (api, $, el, st, showView, the add inbox wizard and health), so
// it is loaded after it, and keeps its own names inside this block.

(() => {
  const STEPS_ND = [
    ["name", "Name"],
    ["key", "Key"],
    ["where", "Kind"],
    ["sign", "Sign"],
    ["dns", "Address"],
    ["host", "Host"],
    ["inbox", "Inbox"],
  ];
  let nd = null;
  let data = null; // presets and custom choices, from the main process

  const at = (name) => STEPS_ND.findIndex(([n]) => n === name);
  const stepName = () => STEPS_ND[nd.step][0];

  async function startNewDrop(returnTo) {
    if (!data) {
      const r = await api.newDropPresets();
      if (!r.ok) return showError(r.error);
      data = r;
    }
    nd = { step: 0, returnTo, token: null, name: "", folder: "", input: null, signedFor: null, signed: null, inboxId: null };
    $("nd-name").value = "";
    $("nd-name").disabled = false;
    $("nd-name-locked").hidden = true;
    $("nd-folder-note").textContent = "";
    $("nd-key-made").hidden = true;
    $("nd-key-make").hidden = false;
    $("nd-backup-ok").checked = false;
    $("nd-http").value = "";
    $("nd-onion").value = "";
    $("nd-accept").value = "";
    $("nd-name-address").value = "";
    $("nd-dns").hidden = true;
    $("nd-signed").hidden = true;
    $("nd-inbox-ask").hidden = false;
    $("nd-health").hidden = true;
    $("nd-key-where").textContent = `It goes in a new folder in ${data.base}.`;
    renderPresets();
    paintNameSuggest();
    showView("newdrop");
    ndGoto(0);
  }

  // ---------- steps ----------

  function ndGoto(i) {
    nd.step = i;
    const name = stepName();
    for (const s of document.querySelectorAll(".nd-step")) s.hidden = s.dataset.step !== name;
    $("nd-steps").replaceChildren(
      ...STEPS_ND.map(([, label], k) => {
        const li = el("li", k < i ? "past" : k === i ? "now" : "", label);
        if (k === i) li.setAttribute("aria-current", "step");
        return li;
      }),
    );
    ndError(null);
    const added = Boolean(nd.inboxId);
    $("nd-back").hidden = i === 0 || added;
    $("nd-cancel").hidden = added;
    $("nd-next").hidden = name === "inbox" && !added;
    $("nd-next").textContent = name === "dns" && !$("nd-name-address").value.trim() ? "Skip" : name === "inbox" ? "Open my inbox" : "Continue";
    $("nd-next").disabled = false;
    if (name === "key") paintKeyStep();
    if (name === "where" && !document.querySelector('input[name="nd-preset"]:checked')) pickPresetFor(nd.name);
    if (name === "sign") paintSignStep();
    if (name === "host") paintHostStep();
    if (name === "inbox") $("nd-inbox-folder").textContent = nd.folder;
    const section = document.querySelector(`.nd-step[data-step="${name}"]`);
    const h = section.querySelector("h2");
    if (h) h.focus();
    const first = section.querySelector("input[type=text]:not([readonly]):not(:disabled)");
    if (first) setTimeout(() => first.focus(), 30);
  }

  function ndError(err) {
    const e = typeof err === "string" ? { title: err, detail: "", raw: "" } : err;
    $("nd-error").textContent = e ? `${e.title}${e.detail ? ` ${e.detail}` : ""}` : "";
    $("nd-error").hidden = !e;
    $("nd-error-raw").textContent = (e && e.raw) || "";
    $("nd-error-raw-box").hidden = !(e && e.raw);
  }

  async function ndNext() {
    const name = stepName();
    if (name === "name") {
      if (!nd.token) {
        const v = $("nd-name").value.trim();
        if (!v) return ndError("Give the drop a name. Anything that helps you recognise it.");
        const f = await api.newDropFolder(v);
        if (f.ok && f.exists) return ndError(folderTaken(v, f));
        nd.name = v;
        nd.folder = f.ok ? f.folder : "";
      }
    } else if (name === "key") {
      if (!nd.token) return ndError("Make the key first, with the button above.");
      if (!$("nd-backup-ok").checked) return ndError("Tick the box once you have read how to keep the key safe.");
    } else if (name === "where") {
      const input = readWhere();
      if (typeof input === "string") return ndError(input);
      nd.input = input;
    } else if (name === "sign") {
      if (!nd.signed || nd.signedFor !== JSON.stringify(nd.input)) return ndError("Sign the address card first, with the button above.");
    } else if (name === "inbox") {
      return openInbox();
    }
    ndGoto(nd.step + 1);
  }

  function folderTaken(name, f) {
    return f.reserved
      ? `The name "${name}" is kept for the app's own settings. Choose another name.`
      : `There is already a folder ${f.folder}. Nightside never replaces it, so choose another name.`;
  }

  // ---------- 1. name ----------

  let folderAsk = 0;
  async function paintFolder() {
    if (nd.token) return;
    const v = $("nd-name").value.trim();
    const n = ++folderAsk;
    if (!v) {
      $("nd-folder-note").textContent = "";
      return;
    }
    const f = await api.newDropFolder(v);
    if (n !== folderAsk || !f.ok) return;
    $("nd-folder-note").textContent = f.exists ? folderTaken(v, f) : `Its key and address card will be kept in ${f.folder}.`;
    $("nd-folder-note").classList.toggle("nd-synced", f.exists);
  }

  // ---------- 2. key ----------

  function paintKeyStep() {
    $("nd-key-make").hidden = Boolean(nd.token);
    $("nd-key-made").hidden = !nd.token;
    $("nd-next").disabled = false;
  }

  async function makeKey() {
    $("nd-make-key").disabled = true;
    $("nd-key-busy").hidden = false;
    ndError(null);
    let r;
    try {
      r = await api.newDropMakeKey(nd.name);
    } finally {
      $("nd-make-key").disabled = false;
      $("nd-key-busy").hidden = true;
    }
    if (!r.ok) return ndError(r.error);
    nd.token = r.token;
    nd.folder = r.folder;
    nd.fingerprint = r.fingerprint;
    $("nd-name").disabled = true;
    $("nd-name-locked").hidden = false;
    $("nd-folder-note").textContent = `Its key and address card are kept in ${r.folder}.`;
    $("nd-key-name").textContent = r.keyName;
    $("nd-key-folder").textContent = `in ${r.folder}`;
    $("nd-fingerprint").replaceChildren(...groups(r.fingerprint).split(" ").map((g) => el("span", "", `${g} `)));
    $("nd-chart").replaceChildren(window.NightsidePrintMark.element(r.fingerprint));
    const synced = r.synced;
    $("nd-key-synced").hidden = !synced;
    $("nd-key-synced").textContent =
      synced === "maybe"
        ? "This folder is in Desktop or Documents, which may sync to a cloud. Move the key to a folder on this Mac only."
        : synced
          ? `This folder is in ${synced}, so a copy of the key is already on that company's servers. Move it to a folder on this Mac only.`
          : "";
    paintKeyStep();
    $("nd-backup-ok").focus();
  }

  // ---------- 3. kind and where ----------

  function renderPresets() {
    const box = $("nd-presets");
    box.replaceChildren();
    for (const p of data.presets) {
      const label = el("label", "choice-card");
      label.dataset.art = p.id;
      const input = el("input");
      input.type = "radio";
      input.name = "nd-preset";
      input.value = p.id;
      const text = el("span");
      text.append(el("b", "", p.title), el("small", "", `${p.short}. ${p.explain}`));
      label.append(input, text);
      box.append(label);
    }
    window.CardArt.decorate(box);
    const cc = data.customChoices;
    const prof = $("nd-custom-profiles");
    prof.replaceChildren();
    for (const p of cc.profiles) {
      const row = el("div", "nd-profile");
      row.dataset.profile = p.name;
      const on = el("label", "check");
      const box2 = el("input");
      box2.type = "checkbox";
      box2.className = "nd-p-on";
      box2.checked = p.name === "contact";
      on.append(box2, document.createTextNode(` ${p.title}`));
      const days = el("span", "nd-days");
      const d = el("input");
      d.type = "number";
      d.min = "1";
      d.max = String(cc.maxTtlDays);
      d.value = String(p.ttlDays);
      d.className = "nd-p-days";
      d.setAttribute("aria-label", `${p.title}: days the drop keeps them`);
      days.append(document.createTextNode("kept"), d, document.createTextNode("days"));
      row.append(on, days, el("p", "hint", p.explain));
      if (p.canArchive) {
        const ar = el("label", "check");
        const a = el("input");
        a.type = "checkbox";
        a.className = "nd-p-archive";
        ar.append(a, document.createTextNode(" Keep them on the drop after you read them, until they expire"));
        row.append(ar);
      }
      prof.append(row);
    }
    $("nd-size").replaceChildren(...cc.sizes.map((s) => Object.assign(el("option", "", s.title), { value: String(s.bytes) })));
  }

  function pickPresetFor(name) {
    const lower = name.toLowerCase();
    const match = data.presets.find((p) => !p.custom && p.title.toLowerCase() === lower);
    const current = document.querySelector('input[name="nd-preset"]:checked');
    if (current && !match) return;
    const id = match ? match.id : data.presets[0].id;
    for (const r of document.querySelectorAll('input[name="nd-preset"]')) r.checked = r.value === id;
    syncCustom();
  }

  function syncCustom() {
    const v = (document.querySelector('input[name="nd-preset"]:checked') || {}).value;
    $("nd-custom").hidden = v !== "custom";
  }

  /** The choices of step 3, or a sentence that says what is missing. */
  function readWhere() {
    const presetId = (document.querySelector('input[name="nd-preset"]:checked') || {}).value;
    if (!presetId) return "Choose what kind of drop this is.";
    const http = $("nd-http").value.trim();
    if (!http) return "Enter the web address your drop will have, such as https://tips.example.com/v1.";
    if (!/^https:\/\//i.test(http)) return "The web address must start with https:// (with an s), so the connection is encrypted.";
    const input = { presetId, http, onion: $("nd-onion").value.trim() };
    if (presetId === "custom") {
      const profiles = [];
      for (const row of document.querySelectorAll(".nd-profile")) {
        if (!row.querySelector(".nd-p-on").checked) continue;
        const archive = row.querySelector(".nd-p-archive");
        profiles.push({ name: row.dataset.profile, ttlDays: Number(row.querySelector(".nd-p-days").value), archive: Boolean(archive && archive.checked) });
      }
      if (!profiles.length) return "Choose at least one kind of message the drop takes.";
      input.custom = { profiles, limitMessage: Number($("nd-size").value), accept: $("nd-accept").value.trim() };
    }
    return input;
  }

  // ---------- 4. sign ----------

  function plannedProfiles(input) {
    const preset = data.presets.find((p) => p.id === input.presetId);
    if (input.presetId !== "custom") return { preset, profiles: preset.profiles, size: preset.limitMessage };
    return { preset, profiles: input.custom.profiles, size: input.custom.limitMessage };
  }

  const PROFILE_WORDS = { contact: "Contact messages", tip: "Tips", file: "Files" };

  function paintSignStep() {
    const input = nd.input;
    const { preset, profiles, size } = plannedProfiles(input);
    const dl = $("nd-sign-summary");
    dl.replaceChildren();
    const row = (k, v) => dl.append(el("dt", "", k), el("dd", "", v));
    row("Drop", nd.name);
    row("Kind", preset.title);
    row("Web address", input.http);
    if (input.onion) row("Onion address", input.onion);
    row("Takes", profiles.map((p) => `${PROFILE_WORDS[p.name] || p.name}, kept ${p.ttlDays === 1 ? "1 day" : `${p.ttlDays} days`}${p.archive ? ", also after reading" : ""}`).join("\n"));
    row("Largest message", formatSize(size));
    row("Signed by", `Your new key, ${groups(nd.fingerprint).slice(0, 14)}...`);
    const fresh = nd.signed && nd.signedFor === JSON.stringify(input);
    $("nd-signed").hidden = !fresh;
    $("nd-sign-row").hidden = Boolean(fresh);
    $("nd-sign").textContent = nd.signed ? "Sign again with these choices" : "Sign the address card";
  }

  async function signCard() {
    $("nd-sign").disabled = true;
    $("nd-sign-busy").hidden = false;
    ndError(null);
    let r;
    try {
      r = await api.newDropSign(nd.token, nd.input);
    } finally {
      $("nd-sign").disabled = false;
      $("nd-sign-busy").hidden = true;
    }
    if (!r.ok) {
      ndError(r.step === "where" ? { ...r.error, detail: "Go back one step to change it." } : r.error);
      return;
    }
    nd.signed = r;
    nd.signedFor = JSON.stringify(nd.input);
    nd.dns = null;
    $("nd-dns").hidden = true;
    $("nd-signed-file").textContent = r.fileName;
    $("nd-signed-folder").textContent = `in ${r.folder}`;
    renderFacts($("nd-signed-facts"), factRows(r.facts));
    paintSignStep();
    $("nd-next").focus();
  }

  // ---------- 5. name address ----------

  async function makeDns() {
    ndError(null);
    const r = await api.newDropDns(nd.token, $("nd-name-address").value.trim());
    if (!r.ok) {
      $("nd-dns").hidden = true;
      return ndError(r.error);
    }
    const rec = r.record;
    nd.dns = rec;
    $("nd-dns-domain").textContent = rec.domain || "your domain";
    $("nd-dns-name").textContent = rec.host;
    $("nd-dns-short").textContent = rec.domain ? rec.host.slice(0, -(rec.domain.length + 1)) : "LOCAL._nightside";
    $("nd-dns-value").textContent = rec.value;
    $("nd-dns-ttl").textContent = String(rec.ttl);
    $("nd-dns-type").textContent = rec.type;
    $("nd-dns-copied").textContent = "";
    $("nd-dns").hidden = false;
    $("nd-next").textContent = "Continue";
  }

  async function copyNote(text, noteId, what) {
    await api.copy(text);
    $(noteId).textContent = `${what} copied.`;
  }

  // ---------- 6. host ----------

  const HOST_CMD = (file) => `nightside-drop --descriptor ${file} --store /var/lib/nightside --listen 127.0.0.1:8787`;

  function paintHostStep() {
    const r = nd.signed;
    const code = (t) => el("code", "", t);
    $("nd-host-wellknown").replaceChildren(...r.descriptorUrls.flatMap((u, k) => (k ? [document.createTextNode(" and "), code(u)] : [code(u)])));
    const addrs = [r.choice.http, r.choice.onion].filter(Boolean);
    $("nd-host-addr").replaceChildren(...addrs.flatMap((u, k) => (k ? [document.createTextNode(" and "), code(u)] : [code(u)])));
    $("nd-host-cmd").textContent = HOST_CMD(r.fileName);
    $("nd-cmd-copied").textContent = "";
    // Receipts matter only where senders can get an answer.
    $("nd-host-receipts").hidden = !r.facts.receipts;
  }

  // ---------- 7. add as inbox, then health ----------

  async function addInbox() {
    ndError(null);
    const r = await api.newDropInbox(nd.token);
    if (!r.ok) return ndError(r.error);
    // The add inbox wizard (spec 01), filled in, at its check step.
    startWizard("newdrop");
    $("wiz-name").value = r.name;
    $("wiz-address").value = r.dropUrl;
    Object.assign(wz.data, { name: r.name, source: "drop", dropUrl: r.dropUrl });
    showKey(r.key);
    wz.onFinish = inboxAdded;
    gotoStep(STEPS.findIndex(([n]) => n === "check"));
  }

  async function inboxAdded(saved) {
    showView("newdrop");
    if (!saved) return ndGoto(at("inbox"));
    nd.inboxId = saved.id;
    $("nd-inbox-ask").hidden = true;
    $("nd-health").hidden = false;
    ndGoto(at("inbox"));
    runNdHealth();
  }

  async function runNdHealth() {
    $("nd-health-busy").hidden = false;
    $("nd-health-again").disabled = true;
    $("nd-health-lead").textContent = "Checking your new drop...";
    $("nd-health-body").replaceChildren();
    let r;
    try {
      r = await api.health(nd.inboxId);
    } finally {
      $("nd-health-busy").hidden = true;
      $("nd-health-again").disabled = false;
    }
    if (!nd) return;
    if (r.rows) {
      st.rows = r.rows;
      renderRows();
    }
    if (!r.ok) {
      $("nd-health-lead").textContent = "The check could not run.";
      $("nd-health-body").replaceChildren(el("p", "error inline", `${r.error.title} ${r.error.detail || ""}`.trim()));
      return;
    }
    const h = r.health;
    const ul = el("ul", "health-list");
    for (const a of h.addresses) ul.append(healthLine(a.ok, `${a.kind === "onion" ? "Onion" : "Web"}: ${a.address}`, a.ok ? "It answers." : a.error));
    const d = h.descriptor;
    if (d.ok) {
      ul.append(healthLine(true, "The signed address card is served and its signatures verify."));
      ul.append(d.matchesKey === false ? healthLine(false, "The drop's key is not your new key.", "The server may serve another drop's address card.") : healthLine(true, "The drop's key is your new key."));
    } else ul.append(healthLine(false, d.error.title, d.error.detail));
    if (h.waiting) {
      ul.append(healthLine(null, h.waiting.total === 0 ? "No messages yet. Try it: send yourself a message with New message." : h.waiting.total === 1 ? "1 message is waiting." : `${h.waiting.total} messages are waiting.`));
    }
    $("nd-health-lead").textContent = h.problem ? "Something is not right yet. Look at the points marked below, fix them on the server, then check again." : "Your drop works. People can write to it now.";
    $("nd-health-body").replaceChildren(ul);
  }

  async function share() {
    const id = nd.inboxId;
    endNewDrop();
    await openSettings("inboxes");
    const ib = st.inboxes.find((x) => x.id === id);
    if (ib) openShare(ib);
  }

  async function openInbox() {
    const id = nd.inboxId;
    endNewDrop();
    scope = { inboxId: st.inboxes.length > 1 ? null : id, filter: "inbox", query: "" };
    $("search").value = "";
    paintFilters();
    showView("inbox");
    await loadList();
    if (id) await check(id);
  }

  function endNewDrop() {
    if (nd && nd.token) api.newDropForget(nd.token);
    nd = null;
  }

  async function cancelNewDrop() {
    if (nd.token) {
      const ok = await confirmDialog({
        title: "Stop making this drop?",
        text: `The key${nd.signed ? " and the signed address card" : ""} stay in ${nd.folder}. Delete that folder if you do not need it.`,
        ok: "Stop",
        danger: true,
      });
      if (!ok) return;
    } else if ($("nd-name").value.trim()) {
      const ok = await confirmDialog({ title: "Stop making this drop?", text: "Nothing has been made yet.", ok: "Stop", danger: true });
      if (!ok) return;
    }
    const back = nd.returnTo;
    endNewDrop();
    if (back === "settings") openSettings();
    else if (st.inboxes.length === 0) showView("welcome");
    else {
      showView("inbox");
      loadList();
    }
  }

  // ---------- wiring ----------

  const paintNameSuggest = suggest("nd-name-suggest", "nd-name");
  for (const b of document.querySelectorAll("#nd-name-suggest button")) b.addEventListener("click", () => {
    paintFolder();
    pickPresetFor(b.dataset.v);
  });
  $("nd-name").addEventListener("input", () => {
    paintFolder();
    pickPresetFor($("nd-name").value.trim());
  });
  $("nd-make-key").addEventListener("click", makeKey);
  $("nd-show-key").addEventListener("click", () => api.newDropReveal(nd.token, "key"));
  $("nd-presets").addEventListener("change", syncCustom);
  $("nd-sign").addEventListener("click", signCard);
  $("nd-show-card").addEventListener("click", () => api.newDropReveal(nd.token, "descriptor"));
  $("nd-show-card2").addEventListener("click", () => api.newDropReveal(nd.token, "descriptor"));
  $("nd-make-dns").addEventListener("click", makeDns);
  $("nd-name-address").addEventListener("input", () => {
    if (stepName() === "dns") $("nd-next").textContent = $("nd-name-address").value.trim() ? "Continue" : "Skip";
  });
  $("nd-copy-name").addEventListener("click", () => copyNote($("nd-dns-name").textContent, "nd-dns-copied", "Name"));
  $("nd-copy-value").addEventListener("click", () => copyNote($("nd-dns-value").textContent, "nd-dns-copied", "Value"));
  $("nd-copy-cmd").addEventListener("click", () => copyNote($("nd-host-cmd").textContent, "nd-cmd-copied", "Command"));
  $("nd-doc-drop").addEventListener("click", () => api.newDropDocs("drop"));
  $("nd-doc-quick").addEventListener("click", () => api.newDropDocs("quickStart"));
  $("nd-doc-several").addEventListener("click", () => api.newDropDocs("severalDrops"));
  $("nd-add-inbox").addEventListener("click", addInbox);
  $("nd-health-again").addEventListener("click", runNdHealth);
  $("nd-share").addEventListener("click", share);
  $("nd-next").addEventListener("click", ndNext);
  $("nd-back").addEventListener("click", () => ndGoto(Math.max(0, nd.step - 1)));
  $("nd-cancel").addEventListener("click", cancelNewDrop);
  $("view-newdrop").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.target.tagName !== "INPUT" || e.target.type === "radio" || e.target.type === "checkbox") return;
    e.preventDefault();
    if (e.target.id === "nd-name-address") makeDns();
    else ndNext();
  });

  // Ways in: the welcome screen, the add inbox wizard and Settings, Inboxes.
  $("welcome-newdrop").addEventListener("click", () => startNewDrop("welcome"));
  $("settings-newdrop").addEventListener("click", () => startNewDrop("settings"));
  $("wiz-newdrop").addEventListener("click", () => {
    const back = wz ? wz.returnTo : "inbox";
    wz = null;
    startNewDrop(back === "newdrop" ? "inbox" : back);
  });

  window.NightsideNewDrop = { start: startNewDrop };
})();
