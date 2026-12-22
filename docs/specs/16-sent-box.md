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
3. No-trace mode (owner decision): sending still works, but the receipt words are kept in the
   main process's memory only, never in the vault, and are lost when the app quits, restarts
   or locks. The composer says so before sending (a notice at the top while no-trace is on, and
   again in "Before you send"), the confirmation says so again and offers to show the words
   once, with Copy, to write them down, and every such row in Sent says "Words in memory only".
4. The first send that gives words, outside no-trace mode, asks for a passphrase once if none is
   set, in one sentence: "Your receipt words need a passphrase to be kept safe: with them, anyone
   could read the answer to your message." A closed vault asks for the passphrase. If the vault
   closes while a send runs, the words are kept in memory until the app quits, and the
   confirmation shows them once, as in no-trace mode.
5. Reveal asks for Touch ID (Windows Hello) when the computer has it, else the passphrase. In
   no-trace mode with no passphrase and no Touch ID there is nothing to ask, so a plain
   confirmation is all. The words show for 30 seconds; Copy clears the clipboard after 60
   seconds if it still holds them, and on quit.
6. Words are explained as "ten words that let you check later whether your message arrived and
   read the answer". Statuses are plain words: Sent, Waiting at the drop (held), Picked up by
   the owner (acknowledged), Replied, Not fully sent (pending), No news yet (nothing known),
   Saved to a file, Expired, Stopped. Plain text, no badges.
7. Layout: `sent/<id>/record.json`, `file-n` (kept copies) and `reply-part-n` (the owner's
   files) with the plain store; the same names sealed under `_sent/<id>/` with the encrypted
   store, converted both ways with it (05); in memory in no-trace mode. Switching to no trace
   and deleting stored messages deletes the sent box too.
8. "Keep a copy of what I send" is in Settings, Privacy (`app.sent.keepCopy`, on by default).
   Off, the sent box keeps who, when, status and words, and says "No copy kept".
9. Import receipt looks the address up and pins it as Compose does, keeps the words like a sent
   message, and asks the drop at once. It is asked about for the longest time to live of the
   drop's profiles that take replies, counted from the import.
10. Remove from Sent deletes the record, its copies and its words.

## Done when

- [x] Words never appear on disk outside `vault.bin`, in logs, or in the process list.
- [x] Revealing words always prompts.
- [x] Imported receipts are tracked like sent ones.
