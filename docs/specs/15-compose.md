# 15. Compose a sealed message

Write to anyone's drop from the app.

Needs: 00, 09, 10, 11.

## What the person sees

- A Compose button in the top bar (Cmd+N). A full-pane composer:
  - **To:** address or contact, with the lookup result (10) underneath: owner fingerprint and its
    fingerprint drawing, verified or not, contact match (11).
  - **Type and profile:** filled automatically when the drop accepts only one; a menu otherwise.
  - **From (optional):** contact details sealed for the owner only.
  - **Message** and **Attach files**, with the drop's size limit shown as a bar that fills.
  - **Send**, and "Seal to a file instead" (writes an envelope with `seal`, for email or USB).
- After sending: the envelope id and, for profiles with receipts, the ten receipt words, handed
  straight to the sent box (16).

## Behaviour

- `nightside send --to WHERE --fingerprint FP --message FILE --file PATH... [--from TEXT]
  [--type T] [--profile P]` with route arguments from F1. The message text goes through
  `scratchDir()`, never a regular folder.
- Several drop addresses: the CLI sends to each and reports "N of M addresses committed"; the app
  shows that line.
- A send that fails half way is listed in the sent box as pending, using
  `send --pending` and `send --resume ID` with the app's own `--state-dir`.
- Drops that require proof of work from a web page (such as a site's own contact form) refuse CLI
  sends with 403; the error says "This drop only takes messages from its own web page."

## Decisions

1. The fingerprint is always passed: from the contact if there is one, else from the lookup the
   person just saw.
2. Drafts are kept in memory only, never on disk.
3. Proof of work for such drops is out of scope until the protocol has it.
4. The message text goes to the command line on standard input (`--message -`), so it is never
   written to a file, not even in `scratchDir()`. "Seal to a file instead" writes the descriptor
   (public) to `scratchDir()` for `seal --to`, and the text still goes on standard input.
5. Plain words for people who are not technical (owner decision): no "envelope", "descriptor",
   "suite" or "profile" in the main screen. Type and profile sit under a small "More options",
   which opens by itself, with a note, only when the drop takes more than one. Before Send, a
   "Before you send" box says who it goes to, whether the owner's key is verified (saved
   contact, key address) or not (first time, or found through DNS), whether it goes through
   Tor or directly, and whether ten receipt words come back.
6. The lookup the person saw is kept in the main process under a token; Send uses exactly that
   result. A saved contact whose key changed stops the send before sealing, with the red
   warning and "Compare the keys" (the lookup panel of 10). A closed vault is opened first, so
   the contacts are always compared. A successful send marks the contact used (11, decision 5).
7. `--from` is the only way to give contact details to the command line, so they are visible in
   the process list while the send runs. The words never are (they come back on standard error).
8. The app's own `--state-dir`: `uploads/` in the data folder with the plain store; on the RAM
   disk with the encrypted store and in no-trace mode, so a half-sent message there can only be
   resumed until the app locks or quits. The sent box then says it can no longer be resumed.
   "Stop it" runs `send --discard`.
9. "Seal to a file instead" offers a file (any size the drop takes) or text to paste (armor,
   short messages only). The saved file is followed in the sent box like a sent message, and
   asked about once it reaches the drop.
10. New Message is in the Message menu (Cmd+N, Ctrl+N on Windows) and in the top bar; Sent
    Messages is Cmd+Shift+S.
11. The composer needs the app set up with an inbox first (the welcome screen comes before it).
    A sender who has no drop of their own cannot use it yet; left open for the owner.

## Done when

- [ ] Sending to a key address, a name address and a URL each works and returns receipt words.
      A URL was sent to a local drop and returned words; key and name addresses need a real
      host and DNS and were not tried against the local test drop.
- [x] A fingerprint mismatch stops before sealing.
- [x] An interrupted send can be resumed from the sent box.
