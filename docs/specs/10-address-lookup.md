# 10. Address lookup

Type any drop address and see who owns it before writing to it.

Needs: 00, 09.

## What the person sees

- A Look up field on the compose screen (15), in the add inbox wizard (01), and as its own panel
  reachable from the menu.
- Accepts a drop URL, a key address (`ns1:FINGERPRINT@host`) or a name address
  (`contact@example.com`).
- Shows: the owner fingerprint (and its star chart from 12), whether the descriptor's signatures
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

## Done when

- [ ] All three address forms resolve to a verified descriptor or a clear error.
- [ ] A descriptor whose fingerprint differs from the DNS record is refused.
