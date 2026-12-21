# 09. One-click Tor

Route every request the app makes through Tor with one switch, and show whether that route works
right now.

Needs: 00 (F1 app network settings, F4 runner).

## What the person sees

- A Tor switch in the top bar menu and in Settings, Network.
- A small onion mark next to the status line: lit when Tor is on and the last check through it
  worked, crossed out when Tor is on but not reachable.
- When Tor is not reachable: "Tor is not running. Start Tor Browser or the tor service, then try
  again." Nothing is sent meanwhile.

## Behaviour

- The app does not bundle Tor (packages stay separate). It looks for a SOCKS proxy at
  `127.0.0.1:9150` (Tor Browser) then `127.0.0.1:9050` (tor service), or the address set in
  settings.
- Test: open a SOCKS connection and ask the CLI for a cheap request through it (`inbox --list` on
  the selected inbox). Success lights the mark.
- With the switch on, every CLI call gets `--tor-proxy socks5h://HOST:PORT`, and `--via onion`
  when the drop or descriptor has an onion address, else `--via http` through Tor.
- Every request the app makes itself (DNS over HTTPS lookups, descriptor fetches in 10 and 13)
  goes through the same proxy, using Node's SOCKS support, or is refused.
- Fail closed: no request ever falls back to the clear web while the switch is on.

## Decisions

1. Detection order 9150, then 9050, then the setting; the first that answers is used and shown.
2. The receipt checks in 17 always use the route the message was sent with, as the CLI asks.
3. No bundled Tor binary.

## Done when

- [ ] With Tor on and no proxy running, no request leaves the Mac (checked with a packet capture).
- [ ] With Tor Browser running, checks, replies and lookups all go through it.
