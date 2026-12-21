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

/**
 * Plain-language versions of the errors people hit most, so nobody has to
 * decode a command line message. Returns { title, detail, raw }.
 */
function friendly(raw) {
  const r = String(raw || "");
  const table = [
    [/cannot connect to the tor proxy|tor is not running/i, TOR_DOWN_TITLE, TOR_DOWN_DETAIL],
    [/cannot authenticate at that drop|not this key file's owner key/i, "This key file does not belong to this drop.", "Check that you picked the key file made for this drop. Each drop has its own key."],
    [/DNS over HTTPS server .* answered status|cannot reach https:\/\/(dns[0-9]*\.|[a-z0-9.-]*dns[a-z0-9.-]*\.)/i, "The secure DNS server would not answer the lookup.", "Addresses like contact@example.com are looked up through the DNS server set under Settings, Network, and it refused or did not answer. Try another server there, or use the drop's https address instead."],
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
        resolve({
          code,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: code === 0 ? null : errorLine(stderr, err && err.message),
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

module.exports = { cliPath, run, errorLine, friendly, routeArgs, testArgs, supportsAck, torDownError, TOR_DOWN_TITLE, TOR_DOWN_DETAIL };
