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
4. The store key is a random 256-bit key kept in the vault (`vault.bin` in the app's data
   folder). Sealed files sit directly in `inbox/` under random 32-character hex names, next to
   a sealed `index`. Each file is AES-256-GCM under HKDF-SHA256(store key, "nightside-store-file-v1:"
   + relative path), with the path as associated data. A file is iv, tag and ciphertext, with no
   header.
5. The sealed store keeps no named copies of attachments (`files/`): the part files hold the same
   bytes. Converting back writes the named copies again, quarantined as before.
6. Without a RAM disk, encryption cannot be turned on, and checking and replying are refused, as
   in decision 2: plain parts are never written to the SSD while encryption is on.
7. Turning encryption on turns the lock on (06), since the passphrase is needed at every launch.
   It stays on, greyed out, while the store is encrypted.
8. Resuming: an encryption that did not finish is finished right after the next unlock; a
   decryption that did not finish asks for the passphrase at the next launch, then finishes. A
   progress bar shows on the lock screen or in Settings.
9. A RAM disk a crash left attached is taken back at the next launch while encryption is on, so
   messages fetched but not yet sealed are sealed at the next check. Other modes detach it.
10. Burned message ids (08) are kept in the sealed store, so the command line does not fetch them
    again. They become plain `stored` markers when converting back.

## Done when

- [ ] With encryption on, no file under the store reads as a message, image or JSON.
- [ ] A wrong passphrase reveals nothing and leaves the store untouched.
- [ ] Killing the app mid conversion loses no message.
