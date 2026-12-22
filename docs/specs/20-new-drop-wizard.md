# 20. New drop wizard

Create a key and a signed descriptor, and get everything needed to put a drop online, in a few
steps.

Needs: 00, 01, 12.

## What the person sees

1. **Name the drop.** Such as "Contact form". Becomes the folder `~/.nightside/<slug>/`.
2. **Make the key.** `nightside init --dir ~/.nightside/<slug>` creates the key file. The app
   shows the fingerprint and its drawing, and a backup reminder: "Copy this key file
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
4. Words for people who are not technical: the descriptor is "your drop's signed address card",
   a carrier is a "web address" or an "onion address", and each step says why it matters.
5. Presets live in `src/drop-presets.json` (title, explanation, profiles with days kept,
   message types, limits). Contact form: `contact`, 30 days, `contact/v1`, 10 MB. Tip line:
   `tip`, 90 days, archive on, `tip/v1`, 100 MB. File drop: `file`, 7 days, `file/v1`, 500 MB.
   Every preset keeps compact envelopes at 256 KB. "Receipts on" for Contact form is not a
   descriptor field: contact and tip let senders read an answer, and the host step tells the
   server not to use `--no-receipts`.
6. Custom offers only what a drop takes today (`tip`, `contact`, `file`), days kept from 1 to
   365, archive on tips only (the signer refuses it elsewhere), a size from a short list, and
   optional message types (by default `<profile>/v1`).
7. The base folder is `~/.nightside`; `NIGHTSIDE_CLIENT_DROPS` names another one, and a test run
   without it refuses to start. The slug is the name in lower case ASCII with dashes, at most 40
   characters. `client` is kept for the app's settings folder.
8. Nothing is overwritten: the wizard refuses a folder that exists before it runs `init`, and
   `init` and `descriptor` refuse existing files themselves. Signing again in the same wizard
   (after going back to change the kind) writes the new descriptor beside the old one under a
   fresh name and moves it over the descriptor this wizard signed minutes before; a descriptor it
   did not sign is never replaced. Cancel after the key is made leaves the folder and says where.
9. After signing, the app reads the file back with `nightside inspect --as descriptor` and checks
   the signatures and that the fingerprint is the new key's, then shows its facts.
10. The key step asks the person to tick "I will copy the key file to a safe place" before going
    on, and warns in red when the base folder is in a synced place (`platform.syncedFolder`).
11. The name address step takes the address the person wants (`tips@example.com`) and fills in
    the record name `tips._nightside.example.com`; Copy gives the name and the value (plain, or as
    quoted strings when the CLI split it).
12. Step 7 opens the add inbox wizard (01) at its check step, filled in with the name, the https
    address and the new key; Back still shows every field. When it is saved the person comes back
    to the new drop wizard, which runs the health check (13) and offers the fingerprint card and
    Open my inbox.
13. Ways in: "I don't have a drop yet" on the welcome screen (now with Make a new drop), a link on
    the add inbox wizard's address step, and New drop in Settings, Inboxes.
14. Docs links: Run a drop (`/docs/drop/`), Quick start (`/docs/quick-start/#3-run-a-drop`) and
    Several drops (`/docs/several-drops/`) on the Nightside site.

## Done when

- [x] A new drop made by the wizard and hosted by hand passes the health check and receives a
      message sent from 15. (Walked through with a local `nightside-drop` on 22 December 2026.)
- [x] The wizard refuses to overwrite an existing key folder.
