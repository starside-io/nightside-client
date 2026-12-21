# 12. Fingerprint card

Show your owner fingerprint so people can check they write to the real you: as a QR code to scan
and as a visual fingerprint to compare by eye.

Needs: 00, 01.

## What the person sees

A card per inbox (Settings, Inboxes, Share):

- **Fingerprint drawing:** ridges like a real fingertip, drawn from the fingerprint. Comparing
  two drawings by eye is much faster than comparing 52 characters.
- **QR code:** holds the key address `ns1:FINGERPRINT@HOST`, so a phone or another Nightside
  app can scan it and pin the key (11).
- **Text:** the 52 characters in groups of four.
- Buttons: Copy key address, Save card as PNG, Save fingerprint drawing as SVG.

## Fingerprint drawing (print v1)

Deterministic drawing of the 260-bit fingerprint that looks like a fingerprint and carries every
bit, so a reader can get the fingerprint back from a picture of it:

- 17 ridges of fixed shape: 2 arches over the top, then 15 nested loops around a short core
  ridge, like the loop pattern of a pressed fingertip.
- The whole print is turned left or right by 6, 12, 18 or 24 degrees, chosen from the fingerprint,
  so two keys usually differ at a glance. The turn carries no payload: breaks are placed and read
  on the upright ridges, so a reader decodes them whatever the turn.
- Payload: the 260 fingerprint bits, a CRC-16 of them, then zero bits up to 290: 58 values of
  5 bits.
- Each ridge is cut into a fixed number of sectors (58 in all, by ridge length). Each sector has
  exactly one break, and its value (0 to 31) sets where in the sector the break sits. Real
  ridges break too, so the drawing keeps its fingerprint look.
- Same input always gives the same drawing; a single changed bit moves its own break and the
  checksum's, so at least two breaks move.
- A misread break fails the checksum instead of giving a wrong fingerprint.

The drawing is first for comparing by eye. The QR code stays the form a phone camera reads today;
reading the drawing back from a camera comes with 19.

## Decisions

1. A drawing that looks like a fingerprint (owner's choice, replacing the star chart of chart
   v1): people know at once what it is for.
2. The QR holds the key address, not the descriptor, so it stays small (one code at level M).
3. The drawing rule is versioned (`print v1`) and written into the spec and into
   `renderer/printmark.js`, so other clients can draw and read the same picture.
4. Print v1, exactly. Bits are numbered from the most significant bit of the first base32
   character (a to z then 2 to 7, 5 bits each). The view box is 100 by 100. Ridge shapes, the
   sector counts per ridge, break length 2.8, edge margin 2.2, end lead 3 and stroke width 1.9 are
   the constants in `renderer/printmark.js` (stroke 1.5, break length 2.5, edge margin 2 in
   print v1 as built; see decision 7); break k of a ridge starts at arc length
   `3 + k * S + 2 + v * (S - 6.5) / 31`, where S is the ridge's sector length and v the value.
   The checksum is CRC-16/CCITT-FALSE over the 260 bits packed most significant bit first.
5. 58 breaks of 5 bits: the fewest breaks that hold 276 bits while the drawing still reads as a
   fingerprint. With 17 ridges each break gets a longer stretch of ridge than with 13, so its 32
   positions sit further apart, which helps a camera. A camera needs a sharp picture
   of at least about 400 px across to tell the 32 positions apart; the QR code remains the
   reliable machine form.
6. Ink #fdeb9e on the card's dark ground; a saved SVG brings its own #06202b rounded square, so
   it reads on any page.
7. Owner's choices of 21 December 2026: 17 ridges instead of 13 (21 was tried and judged too dense), and a turn chosen from the key.
   The turn is a rotation about (50, 52) by -side * amount degrees with the drawing scaled by 0.9,
   where FNV-1a (32 bit) of the 52 characters gives side (bit 0: 0 right, 1 left) and amount
   (bits 1 and 2: 6, 12, 18 or 24 degrees). The core ridge runs from (50, 53.2) to (49.7, 85)
   before the turn.
8. The QR code comes from the app's own encoder (a port of the project's packages/carrier-qr
   encoder, with one byte segment, since `@` and lower case letters are not in the alphanumeric
   set). `nightside qr` only takes sealed messages and descriptors, and no QR library is
   installed; no dependency was added.
9. The key address host is the drop URL's host without its port (key addresses have no port),
   the host of a key address as it is, or for a name address the host of its DNS record's `d`
   (`o` with Tor on). A folder inbox has no key address: its card shows the drawing and the
   fingerprint only.
10. The card is in Settings, Inboxes, Share. Save card as PNG captures the card as drawn; PNG and
   SVG files go only where the person chooses in a save dialog. Reading the QR in 15 and 11 comes
   with 19.

## Done when

- [ ] For every one-bit change of a test fingerprint, at least two breaks move.
- [ ] Break positions read back give the same fingerprint; a misread break fails the checksum.
- [ ] Scanning the QR in 15 or 11 fills in the key address and fingerprint.
