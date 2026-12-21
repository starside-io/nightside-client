# 11. Contacts with fingerprint pinning

Saved drops of other people, pinned to the fingerprint seen the first time, with a loud warning if
it changes.

Needs: 00 (F3 vault), 10.

## What the person sees

- A Contacts page: name, address, fingerprint star chart, date added, last used.
- Save as contact from a lookup (10), from a sent message (16), or by hand.
- Compose (15) suggests contacts as the person types.
- On a fingerprint change: a full-width red warning before anything is sent: "The key for this
  address changed since you saved it. This happens when the owner sets up a new key, or when
  someone is pretending to be them." Buttons: Cancel (default), Check another way, Accept new key.

## Behaviour

- Stored in the vault (contacts reveal who the person writes to).
- Each contact: name, address, pinned fingerprint, notes, history of accepted fingerprint changes.
- Sending to a contact always passes `--fingerprint PINNED` to the CLI, so the CLI itself refuses
  a mismatch.
- Accept new key keeps the old fingerprint in the history with the date.
- Import and export as a plain JSON file of name, address and fingerprint (no notes) for moving
  between Macs; export warns that the file is not encrypted.

## Decisions

1. Trust on first use; the first lookup pins.
2. A change never auto-accepts, even if the new descriptor verifies.

## Done when

- [ ] Sending to a contact whose drop shows a new fingerprint stops before sealing.
- [ ] Contacts are unreadable on disk without the vault.
