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

1. Decoder library chosen at build time, pinned exact, MIT or Apache licensed (jsQR or the ZXing
   port); the choice goes into this spec when made.
2. Camera support included, as screenshots alone are awkward for phone-to-Mac transfer.

## Done when

- [ ] Codes from 18 at every density read back from screenshots into the same envelope.
- [ ] A missing code is named and nothing is written until it is read.
- [ ] The decoder process has no file system or network access.
