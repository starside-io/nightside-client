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
4. Switching to or from no-trace mode restarts the app, because the kind of session (on disk or
   in memory) is fixed when the window is made. Choosing No trace on the welcome screen restarts
   the app and opens the inbox setup.
5. One button (owner decision): the top bar keeps only "Check for messages". With no-trace mode
   on, Check fetches the messages and shows them from memory only, leaving them on the drop; with
   it off, Check fetches and stores them, sealed when the encrypted store (05) is on. There is no
   second button for either.
6. Locking ends a no-trace session: the messages in memory and the RAM disk go, and unlocking
   starts a fresh session that fetches again.
7. Option is read at launch from AppKit (`NSEvent.modifierFlags`, through `osascript`), so no
   native module is needed. If a passphrase guards the app, the lock screen still comes first.
8. The RAM disk is a fixed 512 MB in this version; growing it per drop limit is not built. A
   check that runs out of room fails with an error and writes nothing elsewhere.
9. The mount point is a folder inside a random 0700 folder in the user's temporary folder: the
   volume is mounted with ownership ignored, so the parent folder is what keeps other accounts
   out. Spotlight is kept off the volume. The disk is detached asynchronously, because macOS asks
   the app to approve the unmount.
10. The window's session is in memory; Chromium still keeps its own small files for the default
    session in the app's data folder, none of which hold message data (checked in the test run).
    The crash reporter is never started. Spell checking is off in this mode.
11. In every mode the reply text goes to the command line on standard input (`--message -`); in
    this mode the message's `reply-to` file is copied to the RAM disk for the call and removed after.
12. Leaving no-trace mode goes back to the encrypted store if sealed messages remain on this Mac,
    otherwise to plain storage.
13. Burn (08) in this mode removes the message from the session. Since nothing is kept, it can
    show again in a later session until the drop copy expires; the confirm sheet says so.
14. Windows (owner's decision of 22 December 2026: the client works on macOS and Windows alike).
    Windows has no built-in RAM disk, so the scratch space is a folder with a random name in the
    user's own temporary folder (open to that account and administrators only), emptied after
    each read and removed on quit, lock and the next launch. Messages pass through the disk for a
    moment there, so the Privacy page asks for BitLocker (Device encryption) when it is off, as it
    asks for FileVault on macOS. The launch key for one no-trace session is Shift on Windows,
    read with PowerShell (`System.Windows.Forms.Control.ModifierKeys`).

## Done when

- [ ] A full session (check, read, view an image, reply) writes no message data under the user's
      home or the app's support folder; checked with `fs_usage` during a test run.
- [ ] Quit, lock and crash all detach the RAM disk.
- [ ] Option at launch starts a no-trace session without changing settings.
