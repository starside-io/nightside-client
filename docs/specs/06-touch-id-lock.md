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

## Done when

- [ ] Idle, sleep and Cmd+L all lock and clear the renderer.
- [ ] Touch ID cancel falls back to the passphrase.
- [ ] No message content is visible or in the DOM while locked.
