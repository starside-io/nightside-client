# 14. Envelope inspector

A technical view of what a message and a drop actually contain, for the curious and for
debugging.

Needs: 00, 10.

## What the person sees

- "Inspect" in the message menu and a menu item Inspect a file.
- A panel with tabs as they apply: Manifest, Header, Descriptor, Key file (public part only).
- Monospace output from the CLI with each field named, plus a Copy button and Show full bytes.

## Behaviour

- Stored messages: the CLI's `inbox` writes parts and `reply-to`, not the envelope. The inspector
  shows the stored manifest and the public facts in `reply-to` for these.
- Envelope files (dropped onto the window, sealed with 15, rebuilt from QR in 19): runs
  `nightside inspect FILE` and shows header and manifest.
- Descriptors (from 10 or 13): `inspect --as descriptor`, with the signature result.
- Key file: `inspect KEYFILE --as key` prints public information only (fingerprint, kids,
  suites); the CLI never prints a seed.
- `--full` behind "Show full bytes".

## Decisions

1. No raw envelopes are kept for stored messages just for this view.
2. The view is read only and never offers to edit or re-sign anything.

## Done when

- [ ] Every kind (envelope, armor block, descriptor, key file) opens in the right tab.
- [ ] A key file inspection shows no secret material.
