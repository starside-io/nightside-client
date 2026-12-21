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
3. In no-trace mode (07) contacts are read from the vault when it is open, and additions and
   changes last for the session: the vault file is not written. Without a vault, session
   contacts need no passphrase.
4. Without the app lock, the contacts page asks for the passphrase the first time it is opened
   in a session, or to choose one, which creates the vault. That vault locks again on sleep,
   screen lock and quit. With the lock on, unlocking the app opens the contacts too.
5. "Last used" is the last lookup that matched the pin, until compose (15) sends to contacts.
6. Adding by hand pins the fingerprint the person typed, or the one in a key address; otherwise
   the address is looked up and the key found is pinned (decision 1).
7. Import never changes a saved pin: an address saved with another key is listed as not
   imported, with the advice to look it up. The file is
   `{"nightsideContacts": 1, "contacts": [{"name", "address", "fingerprint"}]}`; a bare list is
   also read.
8. The warning, with Cancel (default), Check another way and Accept new key, shows in the lookup
   panel. Suggestions while typing and `--fingerprint PINNED` come with compose (15).
9. The page is in Settings, Contacts, and in Tools, Contacts (Cmd+Shift+K).

## Done when

- [ ] Sending to a contact whose drop shows a new fingerprint stops before sealing.
- [ ] Contacts are unreadable on disk without the vault.
