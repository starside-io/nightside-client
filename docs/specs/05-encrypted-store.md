# 05. Encrypt the local store

Every stored message, file and meta file is encrypted on disk, so a copied disk or backup shows
nothing readable.

Needs: 00 (F2, F3).

## What the person sees

- Settings, Privacy: "Encrypt messages on this Mac". Turning it on asks for a passphrase twice
  (or uses the existing vault), then converts the store with a progress bar.
- At launch the app shows a lock screen: passphrase field, and Touch ID when 06 is on.
- Turning it off asks for the passphrase and converts back, with a warning that messages will be
  readable on disk again.

## Behaviour

- A random store key lives in the vault. Each file is sealed with AES-256-GCM under a key derived
  per file (HKDF from the store key and the file's relative path), so files cannot be swapped.
- File names inside `inbox/` are replaced by random ids; a sealed index maps them back.
- The CLI still writes plain part files into `scratchDir()`. That folder becomes a RAM disk while
  the store is encrypted (same mechanism as 07), and the app seals each file as it takes it.
- Opening an image or PDF decrypts it in memory. "Open in Preview" and "Show in Finder" write a
  temporary plain copy to the RAM disk and say so; the copy is removed when the app locks.
- Conversion is resumable: each file is converted then the plain one removed; a crash mid way
  leaves both forms readable on the next launch.

## Decisions

1. AES-256-GCM from Node's crypto; no native dependency.
2. Plain copies are never written to the SSD while encrypted is on; if the RAM disk cannot be
   made, Open in Preview is disabled rather than falling back to disk.
3. SSD wear levelling means files written in plain form before encryption was turned on may
   survive in free blocks. The settings page says this once, plainly.

## Done when

- [ ] With encryption on, no file under the store reads as a message, image or JSON.
- [ ] A wrong passphrase reveals nothing and leaves the store untouched.
- [ ] Killing the app mid conversion loses no message.
