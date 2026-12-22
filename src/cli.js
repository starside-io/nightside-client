// The one way the app runs the Nightside command line (docs/specs/00-foundations.md, F4).
//
// execFile with an argument array, never a shell. Secrets go on standard input,
// never as arguments. Route arguments come from the settings in one place.

"use strict";

const path = require("node:path");
const { execFile } = require("node:child_process");
const { isLoopback } = require("./config");

function cliPath() {
  const pkg = `@starside-io/nightside-cli-${process.platform}-${process.arch}`;
  const dir = path.dirname(require.resolve(`${pkg}/package.json`));
  return path.join(dir, "bin", process.platform === "win32" ? "nightside.exe" : "nightside");
}

/** The CLI's own error line, without the "nightside: " prefix. */
function errorLine(stderr, fallback) {
  const lines = String(stderr || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("nightside:") && !l.startsWith("nightside: warning:"));
  const last = lines[lines.length - 1];
  if (last) return last.replace(/^nightside:\s*/, "");
  return fallback || "the command line failed without a message";
}

const DNS_ADVICE = "Pick another server under Settings, Network (Control D, NextDNS or Quad9 are recommended), or use the drop's https address instead, which needs no DNS lookup.";

/**
 * A name address lookup that failed at the DNS server, explained with the
 * server's name and what to do. Null for anything else.
 */
function dnsTrouble(r) {
  const host = (r.match(/DNS over HTTPS server https?:\/\/([^/\s;:]+)/i) || r.match(/cannot reach https?:\/\/([^/\s;:]*dns[^/\s;:]*)/i) || [])[1];
  if (!host) return null;
  if (/answered status 505/i.test(r)) {
    return { title: `The DNS server ${host} cannot be used here.`, detail: `It refused the kind of connection the Nightside tools offered. ${DNS_ADVICE}` };
  }
  if (/answered status (\d+)/i.test(r)) {
    const code = r.match(/answered status (\d+)/i)[1];
    return { title: `The DNS server ${host} refused the lookup.`, detail: `It answered with error ${code}. ${DNS_ADVICE}` };
  }
  if (/timeout|timed out/i.test(r)) {
    return { title: `The DNS server ${host} did not answer.`, detail: `It may be down, closed, or blocked on this network. ${DNS_ADVICE}` };
  }
  if (/reset|refused|cannot reach/i.test(r)) {
    return { title: `The DNS server ${host} closed the connection.`, detail: `This usually means it does not accept the kind of connection the Nightside tools use. ${DNS_ADVICE}` };
  }
  if (/no (TXT )?record|NXDOMAIN|not found/i.test(r)) {
    return { title: "This name address has no Nightside record.", detail: "The DNS record that links the address to a drop was not found. Check the address for typos, or ask the owner for the drop's https address." };
  }
  return { title: `The DNS server ${host} could not look up this address.`, detail: DNS_ADVICE };
}

/**
 * Plain-language versions of the errors people hit most, so nobody has to
 * decode a command line message. Returns { title, detail, raw }.
 */
function friendly(raw) {
  const r = String(raw || "");
  // Anything that failed through the Tor proxy is a Tor problem first, even
  // when the target was the DNS server.
  const torHost = (r.match(/cannot reach https?:\/\/([^/\s;:]+)[^ ]* through the Tor proxy/i) || [])[1];
  if (torHost) {
    return {
      title: `Tor could not reach ${torHost}.`,
      detail: "Tor is running, but the connection through it failed or timed out. Tor may be slow right now, or this network may block it: try again, or in Tor Browser turn on a bridge (Snowflake or obfs4). You can also turn Tor off under Settings, Network.",
      raw: r,
    };
  }
  const dns = dnsTrouble(r);
  if (dns) return { ...dns, raw: r };
  const table = [
    [/gave up after \d+ seconds/i, "The drop took too long to answer.", "The app stopped waiting. The drop or the network may be slow; with Tor on, Tor may be slow or blocked on this network. Try again, or check Tor under Settings, Network."],
    [/no v=ns1 TXT record|name address does not resolve/i, "This name address has no Nightside record.", "The DNS record that links this address to a drop was not found. Check the address for typos, or ask the owner for the drop's https address."],
    [/cannot connect to the tor proxy|tor is not running/i, TOR_DOWN_TITLE, TOR_DOWN_DETAIL],
    [/cannot authenticate at that drop|not this key file's owner key/i, "This key file does not belong to this drop.", "Check that you picked the key file made for this drop. Each drop has its own key."],
    [/cannot reach|connection refused|timed out|network is unreachable|dns error|failed to lookup/i, "The drop could not be reached.", "Check your internet connection and the address. If you use Tor, check that it is running."],
    [/is a name address.*--doh/i, "This address needs a DNS over HTTPS server.", "Addresses like contact@example.com are looked up through DNS. Set a DNS over HTTPS server under Settings, Network, or use the drop's https address instead."],
    [/no such file|not found/i, "A file could not be found.", "The key file may have moved or been renamed. Choose it again."],
    [/has mode 0\d{3}, so group or others can access it/i, "The key file can be read by other accounts on this Mac.", "For your safety the command line refuses it. Run the chmod command shown below in Terminal, or move the key into a private folder."],
    [/not a key file|key file .* (is not|could not be read)|unexpected|invalid cbor|decode/i, "This file is not a Nightside key file.", "Pick the key.cbor file that was made for this drop."],
    [/must be an https url/i, "The address must start with https://", "Plain http is only allowed for onion addresses."],
    [/certificate|tls|handshake/i, "The drop's secure connection could not be checked.", "The address may be wrong, or something on the network is interfering."],
    [/40[13]|forbidden|unauthori[sz]ed/i, "The drop refused the request.", "The key may not own this drop, or the drop only accepts messages from its own web page."],
    [/429|busy|too many/i, "The drop is busy.", "It limits how often it can be asked. Wait a few minutes and try again."],
  ];
  for (const [re, title, detail] of table) if (re.test(r)) return { title, detail, raw: r };
  return { title: "Something went wrong.", detail: "The command line reported the error below.", raw: r };
}

const TOR_DOWN_TITLE = "Tor is not running. Start Tor Browser or the tor service, then try again.";
const TOR_OFFLINE_TITLE = "Tor is running but cannot reach the Tor network.";
const TOR_OFFLINE_DETAIL =
  "This network may block Tor, or Tor is still starting. In Tor Browser, choose Configure connection and turn on a bridge (Snowflake or obfs4), then try again. Or turn Tor off under Settings, Network to connect directly.";
const TOR_DOWN_DETAIL = "Tor is turned on, so nothing is sent until Tor answers. You can turn it off under Settings, Network.";

function torDownError() {
  const e = new Error(TOR_DOWN_TITLE);
  e.code = "TOR_DOWN";
  return e;
}

/**
 * Route options shared by every command that talks to a drop (spec 09).
 * With Tor on, every call gets --tor-proxy, and --via onion when the inbox
 * asks for onion addresses only; with Tor on and no proxy found, this throws
 * and nothing runs (fail closed).
 */
function routeArgs(app, inbox) {
  const args = [];
  if (app && app.doh) args.push("--doh", app.doh);
  const tor = Boolean(app && app.tor && (app.tor.always || app.tor.proxy));
  if (tor) {
    if (!app.tor.proxy) throw torDownError();
    args.push("--tor-proxy", app.tor.proxy);
  }
  if (inbox && inbox.via && inbox.via !== "auto") args.push("--via", inbox.via);
  return args;
}

/** Extra arguments for a local test drop without TLS, only when asked for, and never with Tor. */
function testArgs(dropUrl, app) {
  if (app && app.tor && (app.tor.always || app.tor.proxy)) return [];
  if (process.env.NIGHTSIDE_CLIENT_INSECURE_LOOPBACK === "1" && isLoopback(dropUrl)) return ["--insecure-plain-http-loopback"];
  return [];
}

/**
 * Runs the CLI. Options: stdin (string, for secrets), timeoutMs, signal.
 * Resolves { code, stdout, stderr, error } and never rejects.
 */
function run(args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cliPath(),
      args,
      { timeout: opts.timeoutMs || 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, signal: opts.signal },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        // Stopped by our own time limit: say so, instead of an empty error.
        const timedOut = Boolean(err && err.killed && err.signal);
        const secs = Math.round((opts.timeoutMs || 10 * 60 * 1000) / 1000);
        resolve({
          code,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          timedOut,
          error: code === 0 ? null : timedOut ? `gave up after ${secs} seconds without an answer` : errorLine(stderr, err && err.message),
        });
      },
    );
    if (opts.stdin !== undefined) child.stdin.end(Buffer.isBuffer(opts.stdin) ? opts.stdin : String(opts.stdin));
    else child.stdin.end();
  });
}

let ackSupport = null;

/**
 * Whether this command line can acknowledge one message alone
 * ('nightside inbox --ack ID', docs/specs/08-burn-after-reading.md). CLI 1.0
 * cannot. Asked once, from its own help text.
 */
async function supportsAck() {
  if (ackSupport === null) {
    const r = await run(["inbox", "--help"], { timeoutMs: 20000 });
    ackSupport = /--ack\s+ID\b/.test(r.stdout + r.stderr);
  }
  return ackSupport;
}

module.exports = { cliPath, run, errorLine, friendly, routeArgs, testArgs, supportsAck, torDownError, TOR_DOWN_TITLE, TOR_OFFLINE_TITLE, TOR_OFFLINE_DETAIL, TOR_DOWN_DETAIL };
