# 08. Burn after reading

One button removes a message from the drop and from this Mac, for good.

Needs: 00, 05 or 07 (optional). **Needs a command line change** (decision 1).

## What the person sees

- A Burn button in the message header (and Shift+Delete).
- A confirm sheet: "Burn this message? It is deleted from the drop and from this Mac. This cannot
  be undone." Buttons: Cancel, Burn.
- After Burn, the satellite flies off the edge of the message pane and the message is gone from
  the list. Reduced motion skips the animation.

## Behaviour

- Delete from the drop: acknowledge that one message at every address that listed it.
- Delete locally: the message folder, its named file copies, its meta and its search entries.
  With 05 on, the sealed files are removed and the store key keeps nothing about them.
- If the drop cannot be reached, the local copy is still burned and the app keeps a pending
  acknowledgement for that id (id only, no content) until a later check succeeds.

## Command line gap

CLI 1.0 acknowledges every message a run fetched; it has no way to acknowledge one message
alone. Burn needs either:

- `nightside inbox --ack ID` (preferred), added in the nightside repo, or
- a drop request the app signs itself, which would mean handling the key in the app: rejected,
  since the app never reads the key file.

Until the CLI change ships, Burn deletes locally only and says: "Deleted from this Mac. The drop
copy expires on its own."

## Decisions

1. Wait for `inbox --ack ID` in the CLI; never sign drop requests in the app.
2. No undo, no trash folder.
3. The confirm sheet says what really happens to the drop copy: "deleted from the drop and from
   this Mac" only when the command line can acknowledge one message; otherwise it says the drop
   copy expires on its own, or that the drop already deleted it (inboxes set to delete after
   reading), or that it goes from the shared folder.
4. Whether the command line can acknowledge one message is read once from `nightside inbox
   --help` (an `--ack ID` option). CLI 1.0 cannot, so Burn deletes locally. Once a CLI with
   `--ack ID` is installed, Burn acknowledges at once; if the drop cannot be reached, the id is
   kept as a pending acknowledgement (in the store: plain, sealed or in memory) and sent after the
   next successful check. This path is built but cannot be tested until the CLI ships it.
5. Folder inboxes: the shared folder is the drop, so Burn also removes `<id>.nightside` from it
   when the file is still there.
6. A burned message keeps its `stored` marker (or its id, sealed, with 05), so the command line
   does not fetch it again while the drop still holds it.
7. Shift+Delete and Shift+Backspace both burn the open message.

## Done when

- [ ] Burned messages are gone from the drop (`inbox --list`) and from disk.
- [ ] An offline burn completes the drop deletion on the next successful check.
