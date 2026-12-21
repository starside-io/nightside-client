"use strict";

// Spec 13, drop health. Run with: npm test

const test = require("node:test");
const assert = require("node:assert");

const { checkHealth } = require("../src/health");

const FP_A = "gy6s4zk543ffgavp6744smlcswm5bul6htuplkvsbrgrxhgjyxza";
const FP_B = "rr6gbckj44s6mx7eo5bwzfzaeykj4q43q2xi5fsqnzlib3wadfhq";

test("health: read only, it only lists, prints fingerprints and inspects", async () => {
  const calls = [];
  const inbox = { id: "abcdef", source: "drop", dropUrl: "https://drop.example.net/v1", keyFile: "/k/key.cbor", via: "auto" };
  const deps = {
    run: async (args) => {
      calls.push(args);
      const via = args[args.indexOf("--via") + 1];
      if (via === "onion") return { code: 1, stdout: "", stderr: "nightside: cannot reach http://exampleabcxyz.onion through the Tor proxy at 127.0.0.1:9150: timed out\n", error: "cannot reach" };
      return { code: 0, stdout: `${"a".repeat(52)} 100 2026-12-21T05:00:00Z\n${"b".repeat(52)} 100 2026-12-21T05:00:00Z\n`, stderr: "nightside: using https://drop.example.net/v1\n", error: null };
    },
    routeArgs: () => ["--tor-proxy", "socks5h://127.0.0.1:9150"],
    testArgs: () => [],
    lookup: async () => ({
      ok: true,
      fingerprint: FP_A,
      carriers: [
        { kind: "http", addrs: ["https://drop.example.net/v1"] },
        { kind: "onion", addrs: ["http://exampleabcxyz.onion/v1"] },
      ],
      limits: {},
      accepts: [],
      profiles: [],
      receipts: false,
    }),
    keyFingerprint: async () => ({ ok: true, fingerprint: FP_A }),
    storedIds: () => new Set(["a".repeat(52)]),
    tor: true,
  };
  const h = await checkHealth({}, inbox, deps);
  assert.equal(h.descriptor.matchesKey, true);
  assert.deepEqual(h.waiting, { total: 2, notStored: 1 });
  const http1 = h.addresses.find((a) => a.kind === "http");
  const onion = h.addresses.find((a) => a.kind === "onion");
  assert.equal(http1.ok, true);
  assert.equal(onion.ok, false, "an unreachable onion address shows while the https one works");
  assert.equal(h.problem, true);
  for (const args of calls) {
    assert.equal(args[0], "inbox");
    assert.ok(args.includes("--list"));
    for (const bad of ["--out-dir", "--ack", "--ack-failed", "--no-ack"]) assert.ok(!args.includes(bad), `${bad} in ${args.join(" ")}`);
  }
  // A drop whose key does not match the key file.
  const other = await checkHealth({}, inbox, { ...deps, keyFingerprint: async () => ({ ok: true, fingerprint: FP_B }) });
  assert.equal(other.descriptor.matchesKey, false);
  assert.equal(other.problem, true);
  // Without Tor, onion addresses are not tried at all.
  calls.length = 0;
  const noTor = await checkHealth({}, inbox, { ...deps, tor: false });
  assert.equal(calls.length, 1);
  assert.equal(noTor.addresses.find((a) => a.kind === "onion").ok, null);
});
