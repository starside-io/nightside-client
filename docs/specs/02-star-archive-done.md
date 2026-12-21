# 02. Star, archive and done

Triage states for stored messages. Local only: nothing here ever changes the drop.

Needs: 00 (F2 meta), 01.

## What the person sees

- Each message has Star, Done and Archive buttons in its header, and the same as keys
  (see the shortcut table below).
- The list has filters: Inbox (not archived), Starred, Done, Archived, All.
- Done messages stay in Inbox, greyed, with a tick. Archived ones leave Inbox.
- Unread, starred and done show as small marks on the row, not pills.

## Behaviour

- States are booleans in `meta.json`: `starred`, `done`, `archived`, plus `read` (today).
- Archive also marks read. Unarchive puts it back in Inbox, state otherwise unchanged.
- Bulk select (shift click, cmd click) applies a state to many messages.
- The badge counts unread messages that are not archived.

## Shortcuts

| Key | Action |
|---|---|
| S | Star or unstar |
| D | Done or not done |
| E | Archive or unarchive |

Shortcuts never fire while a text field has focus.

## Decisions

1. No custom labels in this version; the three states cover triage. Labels can come later.
2. Archive is per message, not per thread.

## Done when

- [ ] States persist across restarts in every storage backend.
- [ ] Filters show the right messages and counts.
- [ ] No state change makes a network request.
