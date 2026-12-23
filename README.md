# Nightside Client

A small desktop app for macOS and Windows to read the inbox of a Nightside drop and reply to messages.
It shells out to the Nightside command line (`@starside-io/nightside-cli` 1.1.0, installed
as a dependency) from the Electron main process. The key file is never read by the app:
only its path is passed to the command line.

## Download

Each [release](https://github.com/starside-io/nightside-client/releases) has:

| System | File |
| --- | --- |
| macOS, Apple silicon (M1 and later) | `Nightside-macos-arm64.dmg` |
| macOS, Intel | `Nightside-macos-x64.dmg` |
| Windows, most PCs | `Nightside-windows-x64.zip` |
| Windows on ARM | `Nightside-windows-arm64.zip` |

The builds are not signed with a paid Apple or Microsoft certificate, so your system asks
before the first launch.

- **macOS:** open the DMG and drag Nightside to Applications. The first time, macOS refuses to
  open it. Go to System Settings, Privacy & Security, and click "Open Anyway" next to the
  Nightside line. If macOS says the app "is damaged", run
  `xattr -dr com.apple.quarantine /Applications/Nightside.app` in Terminal once.
- **Windows:** unzip the folder anywhere and run `Nightside.exe`. SmartScreen asks once:
  click "More info", then "Run anyway".

**Check a download first.** Every file is listed in `SHA256SUMS` and has a GitHub build
attestation, which proves it was built by this repository's release workflow from the tagged
source:

```sh
shasum -a 256 -c SHA256SUMS --ignore-missing
gh attestation verify Nightside-macos-arm64.dmg --repo starside-io/nightside-client
```

**Rather not run an unsigned app?** Everything the app does, the Nightside command line does
too. Install it with Homebrew, npm or cargo:
[starside-io/nightside](https://github.com/starside-io/nightside#install).

## Run from source

```sh
npm install
npm start
npm test
```

On first launch the app shows a welcome screen and a setup wizard: name the inbox, paste
the drop address, choose the key file, and the app checks that the drop answers and that
the key owns it before saving anything. More inboxes can be added the same way, from the
sidebar or Settings.

**New drop** (on the welcome screen, in Settings, Inboxes, or from the add inbox wizard) makes a
drop from scratch in seven steps: name it, make its key (with the fingerprint and a strong backup
warning), pick a kind (Contact form, Tip line, File drop or Custom) and its web address, sign its
address card (the descriptor), optionally make the DNS record of a name address, read what the
server must serve, and add it as an inbox with a health check. Files go in `~/.nightside/<name>/`
(`key.cbor` and `descriptor.cbor`, both written by the command line; nothing is ever overwritten).
The app does not deploy anything. `NIGHTSIDE_CLIENT_DROPS=DIR` uses another base folder.

**Check for messages** fetches and opens every new message of the selected inbox, or of
every inbox one after another, and stores them on this Mac.

Messages can be starred, marked done and archived (S, D and E), selected in bulk with
Cmd-click and Shift-click, and searched offline (Cmd+F). Archiving and the other states
never change the drop.

**New message** (Cmd+N) writes to anyone's drop: type an address or a saved contact, see who
owns it and whether that is verified, write, attach files, and read what will happen before
Send (to whom, through Tor or directly, whether receipt words come back). "Seal to a file
instead" saves the sealed message for a USB stick or an email. **Sent** lists what was sent,
with its status, and shows the owner's answer as a conversation. The ten receipt words of each
message are kept in the vault behind your passphrase (in memory only in no-trace mode), shown
only after Touch ID or the passphrase, and used by the app itself to check for answers. Import
receipt follows a message sent from somewhere else, such as a drop's web page.

**QR codes** carry a sealed message where there is no network. After "Seal to a file instead",
or from the inspector, "Show as QR codes" shows it one big code at a time ("Code 3 of 7"), with
Play to cycle them for a phone camera, a choice between Most data (the default) and Easier to
scan, and Save for printing (one SVG file per code, with stronger error correction). Settings,
Share shows a drop's address card the same way. **Tools, Read QR Codes** rebuilds a message
from screenshots, photos or SVG files of the codes, or from the camera, says which codes are
still missing, and opens the message straight into the inbox whose key opens it. The codes are
decoded in a separate sandboxed process with no file system or network access, by jsQR 1.4.0.

Attached files are typed from their bytes, not their names. Programs, scripts, archives
and files whose name does not match their contents are flagged and never opened by the
app; images and PDFs open in Preview, plain text inside the app. Every stored file gets
the macOS quarantine flag and a SHA-256 shown in the app.

## Settings

Stored in `~/.nightside/client/config.json`, next to the key files the command line makes
(set `NIGHTSIDE_CLIENT_CONFIG` to use another file). Nothing about any drop is built into
the app, and the file never holds a secret. Version 2 looks like this:

```json
{
  "version": 2,
  "app": {
    "storage": "disk",
    "lock": { "touchId": false, "idleMinutes": 0 },
    "tor": { "proxy": "", "always": false },
    "doh": "",
    "sent": { "keepCopy": true }
  },
  "inboxes": [
    {
      "id": "k3v9q2",
      "name": "Tip line",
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

A version 1 file (one drop, flat) is migrated on launch and kept as `config.v1.json`.

Per inbox, every option of `nightside inbox` and `nightside reply`:

- **Where messages come from**: a drop address (an https URL, a key address, a name
  address or a descriptor file), or a folder senders write into (`--folder`). Replies
  always go to the drop address.
- **Key file**: the owner key file made by `nightside init`. The app only passes its path
  to the command line and never reads it.
- **After a message is stored on this Mac**: keep it on the drop until it expires
  (`--no-ack`, the default), or delete it from the drop. With delete, you can also delete
  messages that fail to open (`--ack-failed`).
- **Route**: `--via onion` or `--via http`.
- **Checking**: check when the app opens, and every N minutes (0 for never, at least 5).

For the whole app, under Network: a DNS over HTTPS server for name addresses (`--doh`) and
a Tor switch (also in the Tools menu). With Tor on, every command line call gets
`--tor-proxy` and every request the app makes itself goes through the same SOCKS proxy
(Tor Browser at 127.0.0.1:9150, then the tor service at 127.0.0.1:9050, then the address
in settings); when none answers, nothing is sent at all.

A reply can carry attached files (`--file`), picked in a file dialog.

## Keeping or deleting on the drop

With "delete", each message is acknowledged, which removes it from the drop. From then on
the only copy is the local store below. Back it up; do not delete it. With "keep", the
drop still deletes it once it expires (the profile's time to live). Deleting leaves less
for anyone who later gets the key file.

## Where messages are stored

`~/Library/Application Support/Nightside Client/`

- `inbox/<inbox-id>/info.json`: the inbox's name, so messages of a removed inbox keep it
- `inbox/<inbox-id>/<envelope-id>/`: one folder per message, kept permanently
  - `part-1`: the message body; `part-2` and up: attached files, as the command line wrote them
  - `files/`: copies of the attached files under the sender's file names
  - `reply-to`: what a reply needs (public data, no key)
  - `manifest.txt`: the manifest the command line printed
  - `meta.json`: received time, sender details, attachment details and hashes, and the
    read, starred, done and archived states
  - `reply.json`: your reply, once sent (a message takes one reply only)
- `staging/<inbox-id>/`: where `nightside inbox` writes; complete messages are moved to
  `inbox/` after each run, leaving a `stored` marker so the command line does not fetch
  them again, and an interrupted download stays here to be resumed

- `sent/<sent-id>/`: one folder per sent message: `record.json` (recipient, date, status, and
  the text when "Keep a copy of what I send" is on), `file-n` (kept copies of attached files)
  and `reply-part-n` (files of the owner's answer). Receipt words are never here: only in
  `vault.bin`.
- `uploads/`: large messages waiting to be resumed (sealed bytes only)

The search index lives in memory only.

## Testing against a local drop

`NIGHTSIDE_CLIENT_DATA=DIR` uses another data folder instead of the one above.
`NIGHTSIDE_CLIENT_INSECURE_LOOPBACK=1` adds `--insecure-plain-http-loopback` to the
command line, only when the drop URL is on 127.0.0.1 or localhost, for a test drop
without TLS. Never point a test setup at the real drop.

## Building the app

`npm run build:app` packages the app and installs it as `~/Applications/Nightside.app`,
replacing the previous build. `scripts/build-app.sh arm64 --dmg` (or `x64`) writes
`dist/Nightside-macos-<arch>.dmg` instead. Git runs it after every commit through
`.githooks/post-commit` (set up with `git config core.hooksPath .githooks`), in the
background, with a notification when it is done and the log in `dist/build.log`.

The icon is drawn in `build/icon.svg`; `npm run icon` renders `build/icon.icns` and
`build/icon.png` from it (needs `rsvg-convert` and `iconutil`).

The dock badge counts unread messages. A message counts as read once it is opened.

## Windows

The client runs on Windows too. `npm run build:win` (or `npm run build:win -- arm64`) packages it
from macOS or Linux into `dist/Nightside-windows-x64.zip`, with the Windows command line from npm.
The build is not signed, so SmartScreen asks once ("More info", then "Run anyway"), and the
`.exe` keeps Electron's file icon (the window and taskbar show the Nightside one).

What changes on Windows: Windows Hello instead of Touch ID; Shift instead of Option at launch for
a no-trace session; the Mark of the Web instead of the quarantine attribute; images and PDFs open
in the default app; the unread count is a dot over the taskbar button; and, for no-trace mode and
the encrypted store, messages pass through a private temporary folder for a moment instead of a
RAM disk, so keep BitLocker (Device encryption) on. Settings live in
`%USERPROFILE%\.nightside\client\config.json` and messages in `%APPDATA%\Nightside Client`.

## Releases

`main` only changes through pull requests, and a pull request merges once the `tests` check
passes. Every merge into `main` runs `.github/workflows/release.yml`. When the version in
`package.json` has no release yet, it builds the two macOS DMGs and the two Windows zips, writes
`SHA256SUMS`, attests every file, checks the files against both, and publishes release
`v<version>`, which creates the tag. So a release is a pull request that bumps the version.
Other merges run the tests only. Run by hand from the Actions tab, the workflow builds and attests
without publishing.

## License

Apache License 2.0. See [LICENSE](LICENSE).
