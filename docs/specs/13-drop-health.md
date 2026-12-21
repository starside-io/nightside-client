# 13. Drop health

One panel per inbox that says whether the drop is working and what it holds, without changing it.

Needs: 00, 01, 09, 10.

## What the person sees

Settings, Inboxes, Health (and a small dot on the inbox row when something is wrong):

- **Reachable:** each drop address (https, onion) with its last answer time or the error.
- **Descriptor:** signatures verify, fingerprint matches your key file, accepted types,
  profiles and their time to live, size limits, receipts on or off.
- **Waiting:** how many messages the drop holds and how many are not stored here yet.
- **Last check:** time and result of the last check, and the next auto check.
- **Free tier note** for a self-hosted drop: none; the app cannot see the host's quota and
  says so.

## Behaviour

- Reachability and waiting come from `nightside inbox --list` per address.
- The descriptor is fetched and verified as in 10, then `nightside fingerprint KEYFILE` is
  compared with it.
- Read only: never acknowledges, never fetches message bodies.
- Runs on opening the panel and with each check; never on its own timer.

## Decisions

1. No descriptor expiry alerts in this version (not picked).
2. Host quota (such as Vercel Blob) is out of scope; it needs the host's own API.
3. Per address: one `inbox --list` per kind, with `--via http` and, when the descriptor has onion
   addresses and Tor is on, `--via onion`. The command line's "using ADDR" lines and its errors
   tell the addresses apart. Without Tor, onion addresses show as not checked, not as failing.
4. "With each check" is read as: the panel runs when it opens and on Check again; the dot on the
   inbox row follows the newer of the last check and the last health run. A check makes no extra
   request for health.
5. The last check and the health results are kept in memory for the session only.
6. A drop that refuses the key file still answered: it shows as reachable, and the descriptor
   part says that this key file does not own the drop.
7. A folder inbox shows whether the folder is there and how many sealed files wait in it.

## Done when

- [ ] A drop whose key does not match the key file shows a clear error.
- [ ] An unreachable onion address shows while the https one still works.
- [ ] Opening the panel makes no request that changes the drop.
