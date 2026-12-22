# 04. Attachment safety

Make opening a sender's file a deliberate, informed step.

Needs: 00.

## What the person sees

Each file tile shows:

- The sender's file name, the real type the app detected, and the size.
- A warning line for risky types: "This is a program. Only open it if you expected it."
- The SHA-256, shortened, with a copy button for the full value.
- Buttons by type: images and plain text open in the app's own viewer, images and PDFs in
  Preview; everything else gets Show in Finder only. Risky types never get an Open button.

## Behaviour

- Type is detected from the first bytes (magic numbers), not from the sender's name. When the two
  disagree (`invoice.pdf` that is really a zip), the tile says so.
- Risky: Mach-O and other executables, `.app` bundles inside archives, scripts (`.sh`, `.command`,
  `.js`, `.py`, `.applescript`), installers (`.pkg`, `.dmg`), Office files with macros, archives
  (zip, tar, 7z, rar), disk images, shortcuts and URL files.
- Files are stored with mode 0600 and with the `com.apple.quarantine` attribute set, so
  Gatekeeper checks them if they are ever opened outside the app.
- Show in Finder reveals the named copy in `files/`, never runs it.
- The hash is computed when the message is stored and kept in `meta.json`.

## Decisions

1. Plain text previews inside the app. PDFs and images open in Preview, which runs no
   scripts, rather than in an in-app viewer (that needs Chromium's PDF plugin).
2. The app never unpacks archives.
3. Windows: stored files get the Mark of the Web (a `Zone.Identifier`
   stream with zone 3, internet) instead of the macOS quarantine attribute, so Windows SmartScreen
   and Office Protected View check them. Images and PDFs open in the default app (Photos, the
   browser's PDF viewer) instead of Preview; the button says "Open" and "Show in File Explorer".

## Done when

- [ ] A renamed executable is detected and flagged whatever its name.
- [ ] Stored files carry the quarantine attribute.
- [ ] No code path executes or opens a risky file.
