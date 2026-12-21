// Drop health (docs/specs/13-drop-health.md).
//
// Whether an inbox's drop works and what it holds, without changing it.
// Read only: the command line is only asked to list ('inbox --list'), to
// print fingerprints and to inspect; it is never asked to fetch or
// acknowledge. The descriptor is fetched and verified as the lookup does.

"use strict";

const fs = require("node:fs");

const ID_LINE = /^([a-z2-7]{52})\b/gm;

function originOf(addr) {
  try {
    const u = new URL(addr);
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(addr);
  }
}

/**
 * Per address results of one 'inbox --list' run: the command line says
 * "using ADDR" for each address it reached and names the origin of each one
 * it could not.
 */
function addressResults(addrs, r) {
  const lines = String(r.stderr || "").split("\n").map((l) => l.replace(/^nightside:\s*/, "").trim());
  // A drop that refuses this key file still answered: it is reachable.
  if (r.code !== 0 && /owner key|cannot authenticate/i.test(r.error || "")) {
    return addrs.map((addr) => ({ address: addr, ok: true, error: "", note: "It answered, but this key file cannot list it." }));
  }
  return addrs.map((addr) => {
    const origin = originOf(addr);
    const bad = lines.find((l) => !/^using /.test(l) && !/^warning:/.test(l) && l.includes(origin));
    const used = lines.some((l) => l === `using ${addr}` || l.startsWith(`using ${origin}`));
    if (bad) return { address: addr, ok: false, error: bad };
    if (r.code === 0 || used) return { address: addr, ok: true, error: "" };
    return { address: addr, ok: false, error: r.error || "no answer" };
  });
}

/**
 * Runs the health checks of one inbox. deps:
 *   run(args, opts)        the command line runner (cli.run)
 *   routeArgs(app)         --doh and --tor-proxy for this route (throws when Tor is down)
 *   testArgs(url, app)     test-only arguments
 *   lookup(address)        the lookup of spec 10 (verified descriptor facts)
 *   keyFingerprint(file)   'nightside fingerprint KEYFILE'
 *   storedIds(inboxId)     the message ids already on this Mac
 *   tor                    whether Tor is on
 *   now()                  clock
 */
async function checkHealth(app, inbox, deps) {
  const now = deps.now || (() => new Date());
  const out = { inboxId: inbox.id, source: inbox.source, checkedAt: now().toISOString(), key: null, descriptor: null, addresses: [], waiting: null, folder: null, problem: false };

  const key = await deps.keyFingerprint(inbox.keyFile);
  out.key = key.ok ? { ok: true, fingerprint: key.fingerprint } : { ok: false, error: key.error };

  if (inbox.source === "folder") {
    let exists = false;
    let waiting = null;
    try {
      exists = fs.statSync(inbox.folder).isDirectory();
      if (exists) waiting = fs.readdirSync(inbox.folder).filter((n) => /^[a-z2-7]{52}\.nightside$/.test(n)).length;
    } catch {
      exists = false;
    }
    out.folder = { exists, waiting };
    out.problem = !key.ok || !exists;
    return out;
  }

  // The descriptor, verified, and compared with the key file.
  const look = await deps.lookup(inbox.dropUrl);
  if (look.ok) {
    out.descriptor = {
      ok: true,
      fingerprint: look.fingerprint,
      matchesKey: key.ok ? key.fingerprint === look.fingerprint : null,
      carriers: look.carriers,
      limits: look.limits,
      accepts: look.accepts,
      profiles: look.profiles,
      receipts: look.receipts,
      token: look.token || null,
    };
  } else {
    out.descriptor = { ok: false, error: look.error, mismatch: Boolean(look.mismatch) };
  }

  // Reachability and waiting messages, one 'inbox --list' per kind of address.
  const carriers = out.descriptor.ok ? out.descriptor.carriers : [];
  const httpAddrs = carriers.filter((c) => c.kind === "http").flatMap((c) => c.addrs);
  const onionAddrs = carriers.filter((c) => c.kind === "onion").flatMap((c) => c.addrs);
  const kinds = [["http", httpAddrs.length ? httpAddrs : out.descriptor.ok ? [] : [inbox.dropUrl]]];
  if (onionAddrs.length) kinds.push(["onion", onionAddrs]);

  const ids = new Set();
  let anyList = false;
  for (const [via, addrs] of kinds) {
    if (!addrs.length) continue;
    if (via === "onion" && !deps.tor) {
      for (const a of addrs) out.addresses.push({ address: a, kind: via, ok: null, error: "Not checked: onion addresses need Tor. Turn it on under Settings, Network." });
      continue;
    }
    if (!key.ok) {
      for (const a of addrs) out.addresses.push({ address: a, kind: via, ok: null, error: "Not checked: the key file could not be read." });
      continue;
    }
    let route;
    try {
      route = deps.routeArgs(app);
    } catch (err) {
      for (const a of addrs) out.addresses.push({ address: a, kind: via, ok: false, error: err.message });
      continue;
    }
    const args = ["inbox", "--at", inbox.dropUrl, "--key", inbox.keyFile, "--list", ...route, "--via", via, ...deps.testArgs(inbox.dropUrl, app)];
    const r = await deps.run(args, { timeoutMs: 120000 });
    const at = now().toISOString();
    const plain = deps.friendly || ((e) => ({ title: e }));
    for (const res of addressResults(addrs, r)) out.addresses.push({ ...res, error: res.error ? plain(res.error).title : "", kind: via, at });
    if (r.code === 0) {
      anyList = true;
      for (const m of r.stdout.matchAll(ID_LINE)) ids.add(m[1]);
    }
  }
  if (anyList) {
    const stored = deps.storedIds(inbox.id);
    out.waiting = { total: ids.size, notStored: [...ids].filter((id) => !stored.has(id)).length };
  }
  out.problem =
    !key.ok ||
    !out.descriptor.ok ||
    out.descriptor.matchesKey === false ||
    out.addresses.some((a) => a.ok === false) ||
    !out.addresses.some((a) => a.ok === true);
  return out;
}

module.exports = { checkHealth, addressResults };
