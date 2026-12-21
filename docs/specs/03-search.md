# 03. Search everything, offline

Search sender, sender details, message text, file names and replies across every inbox. Nothing
leaves the Mac.

Needs: 00 (F2), 01, 02.

## What the person sees

- A search field above the list. Cmd+F focuses it, Esc clears it.
- Results replace the list while there is a query, newest first, with the matching words
  highlighted in the preview line.
- A scope switch under the field: This inbox or All inboxes, and the triage filter from 02.

## Behaviour

- The index is built in memory at launch (or at unlock, with an encrypted store) from each
  message's text part, `--from` details, file names and the replies sent.
- Plain token index: lowercase, accents folded, words of 2 characters or more. Prefix match on
  the last word typed. Results update as the person types, debounced 120 ms.
- New messages are added to the index as they are stored; deleted ones removed.
- The index is never written to disk.

## Decisions

1. No full text index library: an in-memory map is enough for thousands of messages and keeps
   the dependency list short.
2. Attachment contents are not searched, only their names.
3. With no-trace mode (07) the index covers only what is in memory this session.

## Done when

- [ ] A query over 5,000 test messages answers in under 50 ms.
- [ ] Results respect the inbox and triage scope.
- [ ] Nothing about the index appears on disk.
