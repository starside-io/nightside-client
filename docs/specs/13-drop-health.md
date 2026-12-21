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

## Done when

- [ ] A drop whose key does not match the key file shows a clear error.
- [ ] An unreachable onion address shows while the https one still works.
- [ ] Opening the panel makes no request that changes the drop.
