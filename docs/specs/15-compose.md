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

## Done when

- [ ] Sending to a key address, a name address and a URL each works and returns receipt words.
- [ ] A fingerprint mismatch stops before sealing.
- [ ] An interrupted send can be resumed from the sent box.
