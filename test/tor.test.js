"use strict";

// Spec 09, one-click Tor. Run with: npm test

// Settings go to a temporary file, never the real one.
process.env.NIGHTSIDE_CLIENT_CONFIG = require("node:path").join(require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "ns-tor-")), "config.json");

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");

const cli = require("../src/cli");
const config = require("../src/config");
const nets = require("../src/net");
const { createRouter, detect, routedApp } = require("../src/route");

test("tor: every command line call gets --tor-proxy, and none runs without a proxy", () => {
  const on = { doh: "", tor: { always: true, proxy: "socks5h://127.0.0.1:9150" } };
  assert.deepEqual(cli.routeArgs(on, { via: "auto" }), ["--tor-proxy", "socks5h://127.0.0.1:9150"]);
  assert.deepEqual(cli.routeArgs(on, { via: "onion" }), ["--tor-proxy", "socks5h://127.0.0.1:9150", "--via", "onion"]);
  assert.throws(() => cli.routeArgs({ doh: "", tor: { always: true, proxy: "" } }, { via: "auto" }), (e) => e.code === "TOR_DOWN");
  assert.deepEqual(cli.routeArgs({ doh: "", tor: { always: false, proxy: "" } }, { via: "auto" }), []);
  process.env.NIGHTSIDE_CLIENT_INSECURE_LOOPBACK = "1";
  assert.deepEqual(cli.testArgs("https://127.0.0.1:8793/v1", on), [], "the test flag never goes with Tor");
  assert.deepEqual(cli.testArgs("https://127.0.0.1:8793/v1", { tor: { always: false, proxy: "" } }), ["--insecure-plain-http-loopback"]);
  delete process.env.NIGHTSIDE_CLIENT_INSECURE_LOOPBACK;
  assert.equal(cli.friendly("cannot connect to the Tor proxy at 127.0.0.1:9150: Connection refused").title, cli.TOR_DOWN_TITLE);
});

test("tor: a proxy address from older settings keeps Tor on", () => {
  fs.mkdirSync(path.dirname(config.configFile()), { recursive: true });
  fs.writeFileSync(config.configFile(), JSON.stringify({ version: 2, app: { tor: { proxy: "socks5h://127.0.0.1:9050", always: false } }, inboxes: [] }));
  assert.equal(config.load().config.app.tor.always, true);
  assert.equal(config.validateApp({ tor: { always: false, proxy: "socks5h://127.0.0.1:9050" } }).tor.always, true);
  assert.throws(() => config.validateApp({ tor: { always: false, proxy: "" } }, [{ via: "onion" }]), /needs Tor/);
});

test("tor: detection tries 9150, then 9050, then the setting, and fails closed", async () => {
  const asked = [];
  const probe = (answering) => async (host, port) => {
    asked.push(port);
    return answering.includes(port);
  };
  const app = { tor: { always: true, proxy: "socks5h://127.0.0.1:9999" } };
  assert.equal(await detect(app, probe([9050, 9999])), "socks5h://127.0.0.1:9050");
  assert.deepEqual(asked, [9150, 9050]);
  assert.equal(await detect(app, probe([9999])), "socks5h://127.0.0.1:9999");
  const r = createRouter({ probe: probe([]) });
  await assert.rejects(r.resolve(app), (e) => e.code === "TOR_DOWN");
  assert.equal(r.state().reachable, false);
  assert.deepEqual(await createRouter({ probe: probe([]) }).resolve({ tor: { always: false, proxy: "" } }), { tor: false, proxy: null });
  const routed = routedApp({ doh: "", tor: { always: true, proxy: "" } }, { tor: true, proxy: "socks5h://127.0.0.1:9150" });
  assert.deepEqual(cli.routeArgs(routed, { via: "auto" }), ["--tor-proxy", "socks5h://127.0.0.1:9150"]);
});

/** A small web server that counts what reaches it directly. */
function webServer() {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end(`hello ${req.headers.host}`);
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, hits: () => hits })));
}

/** A minimal SOCKS5 proxy that sends every name to one local port, and records the names asked for. */
function fakeSocks(targetPort) {
  const names = [];
  const auths = [];
  const srv = net.createServer((c) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    c.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 + buf[1]) {
        const methods = [...buf.subarray(2, 2 + buf[1])];
        buf = buf.subarray(2 + methods.length);
        if (methods.includes(2)) {
          c.write(Buffer.from([5, 2]));
          stage = 1;
        } else {
          c.write(Buffer.from([5, 0]));
          stage = 2;
        }
      }
      if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
        const ulen = buf[1];
        const plen = buf[2 + ulen];
        auths.push(buf.subarray(2, 2 + ulen).toString());
        buf = buf.subarray(3 + ulen + plen);
        c.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2 && buf.length >= 5 && buf[3] === 3 && buf.length >= 7 + buf[4]) {
        names.push(buf.subarray(5, 5 + buf[4]).toString());
        buf = buf.subarray(7 + buf[4]);
        stage = 3;
        const up = net.connect(targetPort, "127.0.0.1", () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (buf.length) up.write(buf);
          c.pipe(up).pipe(c);
        });
        up.on("error", () => c.destroy());
      }
    });
    c.on("error", () => {});
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, names, auths })));
}

test("tor: the app's own requests go through the SOCKS proxy, names resolved by Tor", async () => {
  const web = await webServer();
  const socks = await fakeSocks(web.port);
  try {
    const route = { tor: true, proxy: `socks5h://127.0.0.1:${socks.port}` };
    const body = await nets.fetchBytes("http://exampleabcxyz.onion/.well-known/nightside", route);
    assert.match(body.toString(), /hello exampleabcxyz\.onion/);
    assert.deepEqual(socks.names, ["exampleabcxyz.onion"], "the name went to the proxy, not to DNS");
    assert.equal(socks.auths.length, 1, "a random user name asks Tor for a circuit of its own");
    assert.ok(await nets.probeSocks("127.0.0.1", socks.port));
  } finally {
    web.srv.close();
    socks.srv.close();
  }
});

test("tor: with Tor on and no proxy, nothing leaves, and nothing falls back to the clear web", async () => {
  const web = await webServer();
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = closed.address().port;
  closed.close();
  try {
    const url = `https://127.0.0.1:${web.port}/x`;
    await assert.rejects(nets.fetchBytes(url, { tor: true, proxy: null }, { insecureLoopback: true }), (e) => e.code === "TOR_DOWN");
    await assert.rejects(nets.fetchBytes(url, { tor: true, proxy: `socks5h://127.0.0.1:${deadPort}` }, { insecureLoopback: true }), (e) => e.code === "TOR_DOWN");
    assert.equal(web.hits(), 0, "no direct request was made");
    await assert.rejects(nets.fetchBytes("http://example.com/x", { tor: false }), /https/);
    await assert.rejects(nets.fetchBytes("http://exampleabcxyz.onion/x", { tor: false }), /need Tor/);
    assert.equal(await nets.probeSocks("127.0.0.1", deadPort, 500), false);
    // Without Tor, the test-only loopback path reaches the server directly.
    assert.match((await nets.fetchBytes(url, { tor: false }, { insecureLoopback: true })).toString(), /hello/);
  } finally {
    web.srv.close();
  }
});

test("a Tor that answers but cannot reach the Tor network fails fast with its own message", async () => {
  const app = { tor: { always: true, proxy: "" } };
  let outCalls = 0;
  const blocked = createRouter({ probe: async () => true, probeOut: async () => (outCalls++, false) });
  await assert.rejects(blocked.resolve(app), (e) => e.code === "TOR_OFFLINE");
  assert.equal(blocked.state().reachable, false);
  // Once Tor gets out, the check is cached for a while.
  let clock = 0;
  let out = 0;
  const ok = createRouter({ probe: async () => true, probeOut: async () => (out++, true), now: () => clock });
  clock = 1;
  await ok.resolve(app);
  clock = 1000;
  await ok.resolve(app);
  assert.equal(out, 1);
  assert.ok(outCalls >= 1);
});

test("errors through Tor name Tor, and timeouts say so", () => {
  const f = cli.friendly("cannot reach https://dns.quad9.net through the Tor proxy at 127.0.0.1:9050: the Tor proxy closed the connection during the SOCKS handshake");
  assert.equal(f.title, "Tor could not reach dns.quad9.net.");
  assert.equal(cli.friendly("gave up after 90 seconds without an answer").title, "The drop took too long to answer.");
});
