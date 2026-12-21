# 00. Foundations

Shared groundwork that several features need. Built first, with no visible feature of its own
except the settings migration.

## F1. Settings file, version 2

Today `~/.nightside/client/config.json` holds one drop. Version 2 holds app settings plus a list
of inboxes:

```json
{
  "version": 2,
  "app": {
    "storage": "disk",
    "lock": { "touchId": false, "idleMinutes": 0 },
    "tor": { "proxy": "", "always": false },
    "doh": ""
  },
  "inboxes": [
    {
      "id": "k3v9q2",
      "name": "Contact form",
      "source": "drop",
      "dropUrl": "https://example.com/nightside/v1",
      "folder": "",
      "keyFile": "/Users/you/.nightside/my-drop/key.cbor",
      "afterRead": "keep",
      "ackFailed": false,
      "via": "auto",
      "checkOnLaunch": true,
      "autoCheckMinutes": 0
    }
  ]
}
```

- `storage` is `disk`, `encrypted` or `memory` (see 05 and 07).
- Network settings (`tor`, `doh`) are app wide, so one route rule covers every request (see 09).
- Inbox `id` is 6 random base32 characters, made once, never shown.
- Migration: a version 1 file (no `version` key) becomes one inbox named after the drop's host.
  The old file is kept as `config.v1.json` next to it. Migration runs once, at launch.
- The file stays 0600 in a 0700 folder. It never holds a secret: no receipt words, no keys,
  no passphrase.

## F2. Storage layer

All message data goes through one module with three backends, chosen by `app.storage`:

| Backend | Where | Used by |
|---|---|---|
| `disk` | `~/Library/Application Support/Nightside Client/` (today) | default |
| `encrypted` | same folder, every file sealed by the vault | 05 |
| `memory` | RAM only, nothing written to the disk | 07 |

Interface: `listMessages(inboxId)`, `readMessage`, `writeMessage`, `setMeta`, `deleteMessage`,
`wipeInbox`, plus `scratchDir()`, the folder the CLI writes into before the app takes the files.

- Messages move from `inbox/<msgId>/` to `inbox/<inboxId>/<msgId>/`. The move runs with F1's
  migration; a `stored` marker keeps the CLI from fetching them again, as today.
- Per-message state (read, starred, archived, done, labels) lives in `meta.json`, owned by this
  layer, so search and triage never touch the CLI files.

## F3. Vault

One encrypted file, `vault.bin`, for small secrets: receipt words (16), contacts (11), the store
key (05).

- A random 256-bit data key encrypts the vault with AES-256-GCM.
- The data key is wrapped by a key derived from the passphrase with scrypt (N 2^17, r 8, p 1,
  random 16-byte salt). Node's `crypto.scrypt`, no native module.
- Optionally a second wrap with Electron `safeStorage` (macOS Keychain), unlocked after a
  Touch ID prompt (06). The passphrase always works as the fallback.
- Unlocked state lives in the main process only. The renderer never sees the data key or the
  passphrase after the prompt.
- Locks again after `lock.idleMinutes`, on sleep, and on quit.
- Forgotten passphrase and no Keychain copy: the vault is lost. Said plainly when it is set up.

## F4. Command line runner

One function runs the CLI for every feature:

- `execFile` with an argument array, never a shell.
- Secrets (receipt words) go on standard input, never as arguments: arguments show in the
  process list.
- Route arguments (`--tor-proxy`, `--via`, `--doh`) come from F1, so no feature builds them
  on its own.
- A timeout per call, and cancel when the window closes.
- Output files land in `scratchDir()` from F2, never in a path the renderer named.

## F5. Rules every feature keeps

- The key file is never read by the app, only passed as a path.
- The renderer never names a file path; the main process hands out tokens (as replies do today).
- Nothing personal in the repo: examples use `example.com`.
- Values from messages, descriptors and DNS are text, never markup.

## Done when

- [ ] A version 1 settings file migrates to version 2 with one inbox and a `config.v1.json` copy.
- [ ] Existing messages move under their inbox id and are not fetched again.
- [ ] The app works exactly as before with `storage: "disk"`.
- [ ] The vault can be created, unlocked, locked and fails closed on a wrong passphrase.
