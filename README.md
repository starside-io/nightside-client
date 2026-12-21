# Nightside Client

A small macOS desktop app to read the inbox of a Nightside drop and reply to messages.
It shells out to the Nightside command line (`@starside-io/nightside-cli` 1.0.0, installed
as a dependency) from the Electron main process. The key file is never read by the app:
only its path is passed to the command line.

## Run

```sh
npm install
npm start
```

**Check for messages** fetches and opens every new message. **What is waiting** lists
what the drop holds without fetching anything (`nightside inbox --list`).

## Settings

Stored in `~/.nightside/client/config.json`, next to the key files the command line makes
(set `NIGHTSIDE_CLIENT_CONFIG` to use another file). Nothing about your drop is built into
the app: on first launch it opens the settings page. The file looks like this:

```json
{
  "source": "drop",
  "dropUrl": "https://example.com/nightside/v1",
  "folder": "",
  "keyFile": "/Users/you/.nightside/my-drop/key.cbor",
  "afterRead": "keep",
  "ackFailed": false,
  "doh": "",
  "torProxy": "",
  "via": "auto",
  "checkOnLaunch": true,
  "autoCheckMinutes": 0
}
```

Every option of `nightside inbox` and `nightside reply`:

- **Where messages come from**: a drop address (an https URL, a key address, a name
  address or a descriptor file), or a folder
  senders write into (`--folder`). Replies always go to the drop address.
- **Key file**: the owner key file made by `nightside init`. The app only passes its path
  to the command line and never reads it.
- **After a message is stored on this Mac**: keep it on the drop until it expires
  (`--no-ack`, the default), or delete it from the drop. With delete, you can also delete
  messages that fail to open (`--ack-failed`).
- **Network**: a DNS over HTTPS resolver for name addresses (`--doh`), a Tor proxy
  (`--tor-proxy`), and the route (`--via onion` or `--via http`).
- **Checking**: check when the app opens, and every N minutes (0 for never, at least 5).

A reply can carry attached files (`--file`), picked in a file dialog.

## Keeping or deleting on the drop

With "delete", each message is acknowledged, which removes it from the drop. From then on
the only copy is the local store below. Back it up; do not delete it. With "keep", the
drop still deletes it once it expires (the profile's time to live). Deleting leaves less
for anyone who later gets the key file.

## Where messages are stored

`~/Library/Application Support/Nightside Client/`

- `inbox/<envelope-id>/`: one folder per message, kept permanently
  - `part-1`: the message body; `part-2` and up: attached files, as the command line wrote them
  - `files/`: copies of the attached files under the sender's file names
  - `reply-to`: what a reply needs (public data, no key)
  - `manifest.txt`: the manifest the command line printed
  - `meta.json`: received time, sender details, attachment names
  - `reply.json`: your reply, once sent (a message takes one reply only)
- `staging/`: where `nightside inbox` writes; complete messages are moved to `inbox/`
  after each run, leaving a `stored` marker so the command line does not fetch them
  again, and an interrupted download stays here to be resumed

## Testing against a local drop

`NIGHTSIDE_CLIENT_DATA=DIR` uses another data folder instead of the one above.
`NIGHTSIDE_CLIENT_INSECURE_LOOPBACK=1` adds `--insecure-plain-http-loopback` to the
command line, only when the drop URL is on 127.0.0.1 or localhost, for a test drop
without TLS. Never point a test setup at the real drop.

## Building the app

`npm run build:app` packages the app and installs it as `~/Applications/Nightside.app`,
replacing the previous build. Git runs it after every commit through
`.githooks/post-commit` (set up with `git config core.hooksPath .githooks`), in the
background, with a notification when it is done and the log in `dist/build.log`.

The icon is drawn in `build/icon.svg`; `npm run icon` renders `build/icon.icns` and
`build/icon.png` from it (needs `rsvg-convert` and `iconutil`).

The dock badge counts unread messages. A message counts as read once it is opened.

## License

Apache License 2.0. See [LICENSE](LICENSE).
