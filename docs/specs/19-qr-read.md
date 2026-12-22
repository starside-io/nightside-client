# 19. Read QR codes from images

Rebuild a message from QR codes in screenshots, photos or the camera, then open it.

Needs: 00, 18, 14.

## What the person sees

- "Read QR codes" in the menu: a panel to drop images onto, or Use camera.
- Progress: "5 of 7 codes read", with which ones are missing.
- When complete: the rebuilt envelope opens straight into the inbox it was sealed to (if the app
  holds that key), or offers Inspect (14) and Save envelope.
- A descriptor code set opens the address lookup (10) with it.

## Behaviour

- Decoding: a pinned QR decoding library runs in a separate sandboxed utility process, never in
  the renderer and never in the main process. It only turns pixels into frame text.
- Frame texts are piped to `nightside qr --read --out SCRATCH/FILE` on standard input; the CLI
  checks and assembles the frames and writes the file only once every frame is read.
- Opening: `nightside open FILE --out-dir SCRATCH --key KEYFILE` for each inbox key until one
  opens it; the parts are taken into that inbox like a fetched message.
- Camera: asks for camera permission once, frames are decoded in memory and never saved.
- Images the person drops are read, decoded and forgotten; the app keeps no copy.

## Decisions

1. Decoder library: **jsQR 1.4.0** (Apache-2.0, no dependencies), pinned exact in
   `package.json`. Chosen over the ZXing port because it is one small file with no
   dependencies, reads every QR version and the alphanumeric mode the frames use, and is easy
   to load in a page with no Node. It reads one code per look, so a picture with several codes
   is also searched in parts, with a time limit of 4 s per picture.
2. Camera support included, as screenshots alone are awkward for phone-to-Mac transfer.
3. The decoder process is a hidden `BrowserWindow`, not an Electron `utilityProcess`. A utility
   process runs Node, with the file system and the network open to it; Node's permission model
   can close the file system but not the network. A sandboxed renderer has neither: Chromium's
   OS sandbox (Seatbelt on macOS, a restricted token on Windows) keeps it off the file system
   and from starting processes, it has no Node (`sandbox: true`, `contextIsolation: true`,
   `nodeIntegration: false`), and its own in-memory session cancels every request except its
   three files (`qr-decoder.html`, `qr-decoder.js`, `jsQR.js`), with a CSP of
   `connect-src 'none'` on top. Its preload exposes two calls: take a job, give back texts. It
   also decodes the image files itself (PNG, JPEG, GIF, WebP, BMP, SVG), so untrusted image
   parsing never runs in the main process. Checked in a run: `fetch` and `XMLHttpRequest` to
   `file://` and to a local web server, an image from `file://` and a WebSocket all fail, and
   the server saw no request.
4. The main process only reads the bytes of a picture the person chose or dropped, hands them
   to the decoder and forgets them. HEIC photos cannot be decoded there; the app asks for a
   screenshot or a JPEG instead.
5. The frames are kept in memory in the main process. Each new frame text sends every frame
   read so far to `qr --read --out SCRATCH/read-N` on standard input; the command line checks
   and joins them, prints the progress ("9 of 10 codes read, missing 4"), and writes the file
   only when a set is whole. The app reads that file into memory and removes it at once. A set
   that does not rebuild is dropped whole, as Q4 says, and the person is asked to scan it again.
6. Opening: the envelope id (SHA-256 of the header bytes, S3) is computed in the app. A message
   already in an inbox is not opened again ("You already have this message"); one burned before
   is not opened again either. Otherwise `nightside open - --out-dir STAGING/ID --key KEYFILE`
   runs for each inbox key, the envelope on standard input (nothing of it is written), into the
   inbox's own staging folder, and the store takes the parts exactly like a fetched message.
   No key opens it: Save the sealed message and Inspect (14) are offered.
7. A code that holds a drop address (D1) is named as one, with Look it up (10).
8. An address card opens the address lookup (10) with the card itself, verified by
   `inspect - --as descriptor`, with no network. Under the fingerprint it says the card was read
   from codes and should be checked with the owner another way (Q5); a saved contact is
   compared as in 10.
9. Camera: Use camera asks macOS for the camera once (the answer is remembered by the system),
   and the window's permission rule allows video only, never the microphone, and only while the
   reader is open after Use camera. Frames are taken from the video into memory, at most 1280
   pixels wide, one at a time, sent as pixels to the decoder and cleared. The packaged app
   carries a camera usage description.
10. Entry point: Tools, Read QR Codes. Pictures can be chosen or dropped on the reader; while it
    is open, files dropped on the window go to it instead of the inspector.

## Done when

- [x] Codes from 18 at every density read back from screenshots into the same envelope.
      In the app: screenshots of all 10 Most data codes, of all 17 Easier to scan codes, the 17
      saved print SVG files and a simulated camera each rebuilt a file byte for byte the same as
      the sealed message (`cmp`); `test/qr.test.js` does the same at all three densities.
- [x] A missing code is named and nothing is written until it is read ("9 of 10 codes of a
      sealed message read. Still missing: code 4."; the scratch folder stayed empty).
- [x] The decoder process has no file system or network access (decision 3).
- [ ] With a real camera and a phone screen: not tried (a simulated camera was used).
- [ ] In no-trace mode and with the encrypted store: not tried in a run; the reader uses the same
      staging folder and store calls as a check.
