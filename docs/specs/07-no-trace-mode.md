# 07. No-trace mode

Read messages without storing anything on this Mac. Messages are fetched, opened and shown from
memory only, and everything is gone when the app quits.

Name: "No-trace mode" in this spec. Other names considered: Ghost mode, Blackout, Moonless.
The final name is the owner's pick (decision 1).

Needs: 00 (F2 `memory` backend, F4).

## Where it is chosen

- **First launch:** the welcome screen asks "Keep messages on this Mac?" with two cards:
  Keep (stores messages, the default) and No trace (reads from memory, stores nothing).
- **Settings, Privacy:** the same choice, any time.
- **Per launch:** holding Option while opening the app starts one session in no-trace mode
  without changing the setting.

A thin band under the top bar says "No trace: nothing from this session is kept" while it is on.

## Behaviour

- The CLI can only write parts to a folder. In this mode that folder is a RAM disk:
  `hdiutil attach -nomount ram://SIZE`, formatted and mounted hidden (`-nobrowse`) under a
  random name, 0700. Size: the largest message the drops allow plus room, default 512 MB, grown
  per check if a drop's limit needs more.
- After each check the app reads the files into memory and deletes them from the RAM disk.
  The RAM disk is detached on quit, on lock and on a crash restart.
- After reading is forced to "Keep on the drop" (decision 3), so the messages are still there
  next time. The app fetches them again each session.
- Electron runs with an in-memory session (no `persist:` partition), no disk cache, no
  localStorage, and crash reports off.
- Settings stay on disk (they hold no message data). Triage state, read state and replies sent
  are kept for the session only.
- Replies: the reply text is piped to the CLI from memory through the RAM disk; the record that
  a reply was sent lasts only for the session.
- Switching from Keep to No trace offers to delete the stored messages (confirm, no undo) or
  leave them.

## Limits, said in the app

- macOS may write memory to swap when memory is short. With FileVault on (the default), swap is
  encrypted. The settings page says to keep FileVault on.
- The drop still holds the messages until they expire or are deleted; no-trace is about this
  Mac only.

## Decisions

1. Name: "No-trace mode", until the owner picks another.
2. RAM disk, not a temporary folder: a temp folder on the SSD can leave recoverable blocks.
   If the RAM disk cannot be made, the mode refuses to check rather than falling back to disk.
3. After reading is locked to Keep in this mode. A "Read once, then delete from the drop"
   option can come with 08 once the CLI can acknowledge single messages.

## Done when

- [ ] A full session (check, read, view an image, reply) writes no message data under the user's
      home or the app's support folder; checked with `fs_usage` during a test run.
- [ ] Quit, lock and crash all detach the RAM disk.
- [ ] Option at launch starts a no-trace session without changing settings.
