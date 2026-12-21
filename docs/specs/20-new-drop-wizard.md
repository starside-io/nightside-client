# 20. New drop wizard

Create a key and a signed descriptor, and get everything needed to put a drop online, in a few
steps.

Needs: 00, 01, 12.

## What the person sees

1. **Name the drop.** Such as "Contact form". Becomes the folder `~/.nightside/<slug>/`.
2. **Make the key.** `nightside init --dir ~/.nightside/<slug>` creates the key file. The app
   shows the fingerprint and its star chart, and a backup reminder: "Copy this key file
   somewhere safe. Without it you cannot read your messages. Never put it in a synced folder."
3. **Where it will live.** The drop's https address (and an onion address if the person has one),
   chosen from presets with explanations:
   - **Contact form** (profile contact, receipts on, 30 days)
   - **Tip line** (profile tip, archive on)
   - **File drop** (profile file, larger limits)
   - Custom.
4. **Sign the descriptor.** `nightside descriptor --out FILE --key KEYFILE --carrier http=URL
   --limit-compact N --limit-message N --accept TYPE --profile NAME ...` from the choices.
5. **Name address (optional).** `nightside descriptor --print-dns FILE` gives the TXT record for
   `LOCAL._nightside.DOMAIN`. Shown with Copy, and the instruction to paste it at the DNS provider.
6. **Host it.** What the server must serve: the descriptor at `/.well-known/nightside` and the
   drop endpoints. Links to the hosting guides in the Nightside docs. The app does not deploy.
7. **Add as inbox.** Opens the add inbox wizard (01) prefilled, and runs a health check (13)
   once the person says the drop is online.

## Behaviour

- Every file is written under `~/.nightside/<slug>/`: `key.cbor` (by the CLI, 0600) and
  `descriptor.cbor`. Nothing is overwritten (the CLI refuses).
- Presets are data in the app, not code, so new ones are easy to add.

## Decisions

1. Guide, never deploy: hosting differs too much between providers.
2. Key folder under `~/.nightside/`, next to the client settings, not the CLI default
   `~/.config/nightside`.
3. The fingerprint card (12) is offered at the end, to share the new drop.

## Done when

- [ ] A new drop made by the wizard and hosted by hand passes the health check and receives a
      message sent from 15.
- [ ] The wizard refuses to overwrite an existing key folder.
