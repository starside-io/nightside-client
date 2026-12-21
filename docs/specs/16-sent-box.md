# 16. Sent box with receipt words

Every message sent from the app, with its receipt words kept safely so nothing has to be copied by
hand.

Needs: 00 (F3 vault), 15.

## What the person sees

- A Sent view next to the inboxes: recipient, first line, date, status (held, acknowledged,
  replied, pending).
- Opening one shows the message, its files' names, the envelope id and a hidden receipt section:
  "Show receipt words" asks for Touch ID or the passphrase each time, then shows the ten words for
  30 seconds with Copy.
- Import receipt: paste ten words and the drop address for a message sent elsewhere (from a web
  form, for example), to follow it here too.

## Behaviour

- Receipt words are stored only in the vault. The sent box list itself (recipient, date, first
  line) lives in the store backend, so it follows 05 and 07.
- The vault must be set up before the first send that gives words; Compose walks the person
  through it once ("Your receipt words need a passphrase to be kept safe").
- Showing words always re-authenticates, even when the vault is unlocked (the owner's
  "asks for permission when retrieving").
- Copying words clears the clipboard after 60 seconds if it still holds them.
- The sent message text and files are kept as sent (sealed by 05 when on) so threads read well;
  a setting "Keep a copy of what I send" (default on) turns that off.

## Decisions

1. Words in the vault, never in the store, even when the store is encrypted.
2. Re-authenticate on every reveal; checking replies (17) uses the words in the main process
   without showing them.

## Done when

- [ ] Words never appear on disk outside `vault.bin`, in logs, or in the process list.
- [ ] Revealing words always prompts.
- [ ] Imported receipts are tracked like sent ones.
