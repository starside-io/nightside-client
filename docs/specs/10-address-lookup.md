# 10. Address lookup

Type any drop address and see who owns it before writing to it.

Needs: 00, 09.

## What the person sees

- A Look up field on the compose screen (15), in the add inbox wizard (01), and as its own panel
  reachable from the menu.
- Accepts a drop URL, a key address (`ns1:FINGERPRINT@host`) or a name address
  (`contact@example.com`).
- Shows: the owner fingerprint (and its fingerprint drawing from 12), whether the descriptor's signatures
  verify, the drop's addresses (https and onion), the message types and profiles it accepts, size
  limits, and whether it gives receipts. If the address is a saved contact (11), says whether the
  fingerprint matches.

## Behaviour

- Name address: DNS over HTTPS TXT query for `LOCAL._nightside.DOMAIN` at the app's DoH server
  (no system resolver, as the CLI does). Parse `v=ns1`, `k`, `d`, `o`; join split strings.
- Fetch `/.well-known/nightside` from the address it names (onion first when Tor is on).
- Write the descriptor to `scratchDir()` and run `nightside inspect FILE --as descriptor`, which
  verifies the signatures and prints the fingerprint. Compare with `k` (name address) or the
  fingerprint in a key address; a mismatch is a red error and nothing more is shown.
- A name address with no DoH server set asks for one, explaining that the server learns which
  name was looked up.

## Decisions

1. The app fetches the descriptor itself (the CLI has no fetch-only command) but always verifies
   through the CLI.
2. Without DNSSEC, whoever controls the DNS answer controls which key it names. The result says
   "Found through DNS" and suggests checking the fingerprint another way for sensitive use.
3. The descriptor goes to `nightside inspect - --as descriptor` on standard input instead of a
   file in `scratchDir()`, so nothing is written in any storage mode. The bytes stay in memory
   under a token, for the inspector (14), until the app locks.
4. The panel is its own page, opened from Tools, Look Up an Address (Cmd+Shift+L) and from a
   contact's Look up. The field on the compose screen comes with 15. In the add inbox wizard the
   check step shows the owner's fingerprint drawing and, for a drop, the facts of this lookup.
5. A name address with no DNS server set shows the server choices in the panel: Control D and NextDNS first (they say their free servers keep no logs), then Quad9 (needs HTTP/2, which the command line speaks from 1.1.0), then Cloudflare. Mullvad is left out because its DNS service shut down on 2 Nov 2026.
   "Use it from now on" (on by default) saves the server under Settings, Network.
6. Next to "Found through DNS" the result says whether the answer was checked with DNSSEC (the
   AD bit of the answer). A server failure (SERVFAIL) is refused as a possible DNSSEC failure.
7. A drop gives receipts when one of its profiles takes replies (tip, contact and agent in the
   protocol's profile table). A profile's time to live is the descriptor's own, else the
   table's default.
8. A drop URL's descriptor is fetched from `/.well-known/nightside` on the URL's origin. Plain
   http is used only for onion hosts, and only through Tor.

## Done when

- [ ] All three address forms resolve to a verified descriptor or a clear error.
- [ ] A descriptor whose fingerprint differs from the DNS record is refused.
