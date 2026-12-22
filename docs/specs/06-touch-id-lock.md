# 06. Lock with Touch ID

Ask for Touch ID (or the passphrase) when the app opens and after it sits idle.

Needs: 00 (F3). Works best with 05.

## What the person sees

- Settings, Privacy: "Lock the app" with Touch ID on or off and "Lock after N minutes idle"
  (off, 1, 5, 15, 60).
- The lock screen covers the whole window: satellite, "Nightside is locked", Unlock with
  Touch ID, and Use passphrase.
- The menu has Lock now (Cmd+L).

## Behaviour

- Touch ID through `systemPreferences.promptTouchID`. On success the vault data key is
  unwrapped from the Keychain copy (`safeStorage`).
- Locking clears the message list, the open message, search results and any decrypted image
  from the renderer, then locks the vault.
- Also locks on system sleep and screen lock.
- Without 05 the lock guards the window only. The settings page says so: "Your messages are
  still readable on disk. Turn on encryption to protect them."
- Macs without Touch ID get the passphrase only.

## Decisions

1. Five failed passphrase attempts add a growing delay (5 s, 30 s, 2 min); no wipe.
2. Notifications (from auto checks) show "New sealed message" only, never sender or text,
   while locked.
3. Settings gain `app.lock.enabled`. A passphrase guards the app when the lock is on or the store
   is encrypted; Lock Now (Cmd+L), idle, sleep and screen lock apply then, and do nothing otherwise.
   Turning the lock on with no vault yet creates one, with the passphrase asked twice and the
   warning that a forgotten passphrase cannot be recovered.
4. Decision 1 in numbers: four free attempts; the fifth failure adds 5 s, the sixth 30 s, each
   later one 2 min. The count is kept in `unlock-attempts.json` (no secret in it), so quitting
   does not reset it. Touch ID failures are counted by macOS, not here.
5. Locking reloads the window, so no message, search result or image stays in the page, then
   closes the store, removes open plain copies with the RAM disk, and locks the vault. The dock
   badge is cleared while locked. Every message request is refused while locked.
6. Idle means time away from this app: no click, key, scroll or mouse move in its focused window for the chosen time, even while other apps are in use. The Mac's own idle time counts too. Checked every 5 seconds. (Changed from Mac idle only, which never locked while the owner worked in a browser.)
7. The app shows no notifications yet, and no auto check runs while locked, so decision 2 holds
   by construction. It applies as written once notifications exist.
8. Touch ID is turned on from Settings, Privacy, after one Touch ID prompt; the Keychain copy of
   the vault key is removed when Touch ID or the lock is turned off. The lock screen offers Touch
   ID first and the passphrase always; a cancelled prompt falls back to the passphrase.
9. Windows: Windows Hello instead of Touch ID, through the system's own
    `UserConsentVerifier` (asked from PowerShell, no native module), and the data key wrapped with
    Electron `safeStorage`, which uses DPAPI there. The interface says "Windows Hello" and "this PC".

## Done when

- [ ] Idle, sleep and Cmd+L all lock and clear the renderer.
- [ ] Touch ID cancel falls back to the passphrase.
- [ ] No message content is visible or in the DOM while locked.
