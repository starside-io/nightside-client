# 01. More than one inbox

Several drops in one app, each with its own key and settings, added through a step by step wizard.

Needs: 00 (F1, F2).

## What the person sees

- The sidebar starts with an inbox switcher: one row per inbox with its name and unread count,
  then "All inboxes".
- The dock badge is the total unread across inboxes.
- A message header shows which inbox it came to.
- Settings gets an "Inboxes" page: the list, Add inbox, and per inbox the settings that exist
  today (source, key, after reading, checking), plus Rename and Remove.

## Add inbox wizard

1. **Name it.** Free text, such as "Contact form".
2. **Where messages come from.** A drop address (URL, key address, name address or descriptor
   file) or a folder. Name addresses need the DNS over HTTPS server from app settings; the step
   asks for one if it is empty.
3. **Check the drop.** The app fetches and verifies the descriptor (as 10 does) and shows the
   owner fingerprint and the drop's limits.
4. **Your key file.** Pick the file. The app runs `nightside fingerprint KEYFILE` and compares it
   with step 3. A mismatch stops the wizard: "This key does not own this drop."
5. **After reading.** Keep on the drop (default) or delete, with the explanation from settings.
6. **Done.** Optional first check. "I don't have a drop yet" on step 2 opens 20.

Each step has Back; nothing is saved before Done.

## Behaviour

- Check for messages checks the selected inbox; in "All inboxes" it checks each in turn, one CLI
  run at a time.
- Auto check timers run per inbox.
- Removing an inbox asks what to do with its stored messages: keep them in an "Removed inboxes"
  archive (default) or delete them (confirm, no undo). Removing never touches the drop.

## Decisions

1. Inboxes are checked one after another, not in parallel, to keep Blob operations and Tor
   circuits predictable.
2. The fingerprint check in step 4 is required, not a warning.
3. Two inboxes may share a key file (one owner, two drops).

## Done when

- [ ] Two inboxes with different drops and keys fetch, list and reply on their own.
- [ ] A wrong key file is refused in the wizard.
- [ ] Badge, counts and auto checks are per inbox and summed correctly.
- [ ] Removing an inbox keeps its messages unless deletion is confirmed.
