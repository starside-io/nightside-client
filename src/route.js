// One-click Tor (docs/specs/09-one-click-tor.md): which route a request takes.
//
// Tor is on when the switch is on (app.tor.always), or when a proxy address
// is set (settings from before the switch existed). The app does not bundle
// Tor: it looks for a SOCKS proxy at 127.0.0.1:9150 (Tor Browser), then
// 127.0.0.1:9050 (the tor service), then the address in settings. The first
// that answers is used. Nothing falls back to the clear web while Tor is on.

"use strict";

const { probeSocks, probeTorOut, parseProxy, torDown, torOffline } = require("./net");

const CANDIDATES = ["socks5h://127.0.0.1:9150", "socks5h://127.0.0.1:9050"];

const torOn = (app) => Boolean(app && app.tor && (app.tor.always || app.tor.proxy));

/** The proxies to try, in order, without duplicates. */
function candidates(app) {
  const out = CANDIDATES.slice();
  const own = app && app.tor && app.tor.proxy;
  if (own && parseProxy(own) && !out.includes(own.replace(/\/$/, ""))) out.push(own.replace(/\/$/, ""));
  return out;
}

/** The first proxy that answers the SOCKS greeting, or null. */
async function detect(app, probe = probeSocks) {
  for (const c of candidates(app)) {
    const p = parseProxy(c);
    if (p && (await probe(p.host, p.port))) return c;
  }
  return null;
}

/**
 * Tracks the route: whether Tor is on, which proxy answered, and whether the
 * last request through it worked (the onion mark in the top bar).
 */
function createRouter({ probe = probeSocks, probeOut = probeTorOut, now = () => Date.now(), cacheMs = 30000, outCacheMs = 300000 } = {}) {
  let state = { proxy: null, foundAt: 0, reachable: null, checkedAt: 0, error: "", outAt: 0 };

  return {
    state: () => ({ ...state }),
    /** Forgets the found proxy, for example when the switch or the address changes. */
    reset() {
      state = { proxy: null, foundAt: 0, reachable: null, checkedAt: 0, error: "", outAt: 0 };
    },
    /**
     * The route for the next request: { tor: false } with Tor off, else
     * { tor: true, proxy }. With Tor on and no proxy answering, throws a
     * TOR_DOWN error: nothing is sent.
     */
    async resolve(app) {
      if (!torOn(app)) return { tor: false, proxy: null };
      if (!state.proxy || now() - state.foundAt > cacheMs) {
        const found = await detect(app, probe);
        state.proxy = found;
        state.foundAt = found ? now() : 0;
        if (!found) {
          state.reachable = false;
          state.checkedAt = now();
          state.error = "Tor is not running.";
          throw torDown();
        }
      }
      // A Tor that answers locally may still be unable to reach the Tor
      // network. Check that it can get out (at most every 5 minutes) before
      // anything is sent, so a blocked network fails in seconds, not minutes.
      if (!state.outAt || now() - state.outAt > outCacheMs) {
        if (!(await probeOut(state.proxy))) {
          state.reachable = false;
          state.checkedAt = now();
          state.error = "Tor cannot reach the Tor network.";
          state.foundAt = 0;
          throw torOffline();
        }
        state.outAt = now();
      }
      return { tor: true, proxy: state.proxy };
    },
    /** Records how the last request through Tor went. */
    report(ok, error) {
      state.reachable = Boolean(ok);
      state.checkedAt = now();
      state.error = ok ? "" : String(error || "");
      if (!ok) {
        state.foundAt = 0;
        state.outAt = 0;
      }
    },
  };
}

/** The settings as the command line should see them for this route. */
function routedApp(app, route) {
  return { ...app, tor: { ...app.tor, always: Boolean(route && route.tor), proxy: route && route.tor ? route.proxy : "" } };
}

module.exports = { torOn, candidates, detect, createRouter, routedApp, CANDIDATES };
