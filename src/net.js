// Requests the app makes itself (docs/specs/09-one-click-tor.md): DNS over
// HTTPS lookups and descriptor fetches (specs 10 and 13).
//
// One rule for every request: with Tor on, it goes through the SOCKS proxy
// (socks5h: Tor resolves every name), or it is refused. It never falls back
// to the clear web. Only Node built-ins.

"use strict";

const net = require("node:net");
const tls = require("node:tls");
const http = require("node:http");
const https = require("node:https");
const http2 = require("node:http2");
const crypto = require("node:crypto");

const TOR_DOWN = "TOR_DOWN";

function torDown(detail) {
  const e = new Error(detail || "Tor is not running.");
  e.code = TOR_DOWN;
  return e;
}

function isLoopbackHost(host) {
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

/** host and port of a socks5h://HOST:PORT address, or null. */
function parseProxy(proxy) {
  const m = String(proxy || "").match(/^socks5h:\/\/(\[[^\]]+\]|[^/:\s]+):(\d+)\/?$/i);
  if (!m) return null;
  const port = Number(m[2]);
  if (!port || port > 65535) return null;
  return { host: m[1].replace(/^\[|\]$/g, ""), port };
}

/**
 * Opens a TCP stream to host:port through a SOCKS5 proxy. The name is sent to
 * the proxy as a domain name (socks5h), never resolved here. Random user name
 * and password, so Tor gives the request a circuit of its own.
 */
function socksConnect(proxy, host, port, timeoutMs = 20000) {
  const p = parseProxy(proxy);
  if (!p) return Promise.reject(torDown("The Tor proxy address is not valid."));
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: p.host, port: p.port });
    let buf = Buffer.alloc(0);
    let stage = "greet";
    const fail = (err) => {
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(torDown(`The Tor proxy at ${p.host}:${p.port} did not answer in time.`)), timeoutMs);
    const user = crypto.randomBytes(8).toString("hex");
    const pass = crypto.randomBytes(8).toString("hex");
    sock.on("error", (err) => {
      clearTimeout(timer);
      fail(torDown(`Cannot connect to the Tor proxy at ${p.host}:${p.port}: ${err.code || err.message}`));
    });
    sock.on("connect", () => sock.write(Buffer.from([0x05, 0x02, 0x02, 0x00])));
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greet") {
        if (buf.length < 2) return;
        const method = buf[1];
        buf = buf.subarray(2);
        if (method === 0x02) {
          stage = "auth";
          sock.write(Buffer.concat([Buffer.from([0x01, user.length]), Buffer.from(user), Buffer.from([pass.length]), Buffer.from(pass)]));
        } else if (method === 0x00) {
          stage = "connect";
          sendConnect();
        } else {
          clearTimeout(timer);
          return fail(torDown("The Tor proxy refused the connection."));
        }
      }
      if (stage === "auth") {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) {
          clearTimeout(timer);
          return fail(torDown("The Tor proxy refused the connection."));
        }
        buf = buf.subarray(2);
        stage = "connect";
        sendConnect();
      }
      if (stage === "reply") {
        if (buf.length < 5) return;
        if (buf[1] !== 0x00) {
          clearTimeout(timer);
          const e = new Error(`Tor could not reach ${host} (SOCKS error ${buf[1]}).`);
          e.code = "UNREACHABLE";
          return fail(e);
        }
        const atyp = buf[3];
        const len = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? 1 + buf[4] : 0;
        if (buf.length < 4 + len + 2) return;
        clearTimeout(timer);
        sock.removeListener("data", onData);
        const rest = buf.subarray(4 + len + 2);
        if (rest.length) sock.unshift(rest);
        resolve(sock);
      }
    };
    function sendConnect() {
      const name = Buffer.from(String(host));
      const req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, Buffer.from([port >> 8, port & 0xff])]);
      stage = "reply";
      sock.write(req);
    }
    sock.on("data", onData);
  });
}

/**
 * Whether Tor can reach the outside: a SOCKS CONNECT to a well-known host
 * succeeds only once Tor has a working circuit. A Tor that runs but cannot
 * reach the Tor network (a network that blocks it, or one still starting)
 * answers the greeting yet fails here. Nothing is sent over the stream.
 */
async function probeTorOut(proxy, timeoutMs = 30000) {
  try {
    const sock = await socksConnect(proxy, "www.torproject.org", 443, timeoutMs);
    sock.destroy();
    return true;
  } catch {
    return false;
  }
}

/** Whether a SOCKS5 proxy answers at host:port: the greeting only, no request. */
function probeSocks(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.on("error", () => done(false));
    sock.on("connect", () => sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02])));
    sock.on("data", (d) => done(d.length >= 2 && d[0] === 0x05 && (d[1] === 0x00 || d[1] === 0x02)));
  });
}

/**
 * Fetches a URL and resolves its body as a Buffer. route: { tor, proxy }.
 * Options: accept, timeoutMs, maxBytes, insecureLoopback (tests only: an
 * https URL on a loopback host goes as plain http, never through Tor).
 *
 * Refused: anything but https, except http to an onion host (only through
 * Tor). With Tor on and no proxy, the request is refused (fail closed).
 */
async function fetchBytes(url, route, opts = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("That address is not a valid URL.");
  }
  if (u.username || u.password) throw new Error("Addresses with a user name are not used.");
  const onion = /\.onion$/i.test(u.hostname);
  const tor = Boolean(route && route.tor);
  const loopTest = Boolean(opts.insecureLoopback) && u.protocol === "https:" && isLoopbackHost(u.hostname) && !tor;
  if (u.protocol === "http:" && !(onion && tor)) {
    throw new Error(onion ? "Onion addresses need Tor. Turn on Tor under Settings, Network." : "Only https addresses are used.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Only https addresses are used.");
  if (onion && !tor) throw new Error("Onion addresses need Tor. Turn on Tor under Settings, Network.");
  if (tor && !route.proxy) throw torDown();

  const plain = u.protocol === "http:" || loopTest;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || (plain && !loopTest ? 80 : u.protocol === "https:" ? 443 : 80);
  const timeoutMs = opts.timeoutMs || 30000;
  const maxBytes = opts.maxBytes || 1024 * 1024;

  let socket = null;
  if (tor) socket = await socksConnect(route.proxy, host, port, timeoutMs);
  if (!plain) {
    // TLS on a socket of our own, so the protocol can be HTTP/2 (some DNS
    // over HTTPS servers speak nothing else) or HTTP/1.1.
    const t = tls.connect({
      ...(socket ? { socket } : { host, port }),
      servername: net.isIP(host) ? undefined : host,
      ALPNProtocols: ["h2", "http/1.1"],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        t.destroy();
        reject(new Error("The server did not answer in time."));
      }, timeoutMs);
      t.once("secureConnect", () => {
        clearTimeout(timer);
        resolve();
      });
      t.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    socket = t;
    if (t.alpnProtocol === "h2") return http2Get(u, socket, opts, timeoutMs, maxBytes);
  }

  const lib = plain ? http : https;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        method: "GET",
        host,
        port,
        path: `${u.pathname}${u.search}`,
        headers: { Accept: opts.accept || "*/*", "User-Agent": "nightside-client" },
        // The request rides the socket opened above (the SOCKS stream with
        // Tor): no agent, which would open its own connection, and a lookup
        // that always fails, so no name reaches the system resolver here.
        ...(socket
          ? { createConnection: () => socket, lookup: (_h, _o, cb) => cb(torDown("No DNS lookups on this path.")) }
          : { agent: false }),
      },
      (res) => collect(res, res.statusCode, maxBytes, () => req.destroy(), resolve, reject),
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("The server did not answer in time.")));
    req.on("error", (err) => reject(err.code === TOR_DOWN ? err : Object.assign(new Error(err.message), { code: err.code })));
    req.end();
  });
}

function collect(stream, status, maxBytes, abort, resolve, reject) {
  if (status !== 200) {
    stream.resume();
    const e = new Error(`The server answered ${status}.`);
    e.status = status;
    abort();
    return reject(e);
  }
  const chunks = [];
  let size = 0;
  stream.on("data", (c) => {
    size += c.length;
    if (size > maxBytes) {
      abort();
      reject(new Error("The answer is larger than expected."));
      return;
    }
    chunks.push(c);
  });
  stream.on("end", () => resolve(Buffer.concat(chunks)));
  stream.on("error", reject);
}

/** One GET over HTTP/2 on an open TLS socket. */
function http2Get(u, socket, opts, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const client = http2.connect(u.origin, { createConnection: () => socket });
    const end = (fn) => (v) => {
      clearTimeout(timer);
      client.close();
      fn(v);
    };
    const ok = end(resolve);
    const bad = end(reject);
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error("The server did not answer in time."));
    }, timeoutMs);
    client.on("error", bad);
    const req = client.request({ ":method": "GET", ":path": `${u.pathname}${u.search}`, accept: opts.accept || "*/*", "user-agent": "nightside-client" });
    req.on("error", bad);
    req.on("response", (headers) => collect(req, Number(headers[":status"]), maxBytes, () => req.close(), ok, bad));
    req.end();
  });
}

const TOR_OFFLINE = "TOR_OFFLINE";

function torOffline() {
  const e = new Error("Tor is running but cannot reach the Tor network.");
  e.code = TOR_OFFLINE;
  return e;
}

module.exports = { fetchBytes, socksConnect, probeSocks, probeTorOut, parseProxy, isLoopbackHost, torDown, torOffline, TOR_DOWN, TOR_OFFLINE };
