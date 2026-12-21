# 12. Fingerprint card

Show your owner fingerprint so people can check they write to the real you: as a QR code to scan
and as a visual fingerprint to compare by eye.

Needs: 00, 01.

## What the person sees

A card per inbox (Settings, Inboxes, Share):

- **Star chart:** a circular night sky drawn from the fingerprint. Comparing two charts by eye
  is much faster than comparing 52 characters.
- **QR code:** holds the key address `ns1:FINGERPRINT@HOST`, so a phone or another Nightside
  app can scan it and pin the key (11).
- **Text:** the 52 characters in groups of four.
- Buttons: Copy key address, Save card as PNG, Save star chart as SVG.

## Star chart (visual fingerprint)

Deterministic drawing of the 260-bit fingerprint, in the Nightside palette:

- Bits 0 to 159: 16 stars. Each star takes 10 bits: 4 for its angle sector, 3 for its ring
  (distance from centre), 3 for its size and brightness.
- Bits 160 to 223: constellation lines. Each 4-bit group picks a pair of stars to join, in order,
  skipping pairs already joined.
- Bits 224 to 259: the moon. 6 bits for its phase, 6 for its position on the rim, the rest for
  the colour mix of the sky gradient from the palette.
- Same input always gives the same picture; any single changed bit moves a star, a line or the
  moon visibly.
- Drawn as SVG at any size; legible down to 96 px.

The star chart is for comparing, not for scanning. The QR code is the machine-readable form.

## Decisions

1. Star chart, not an identicon or SSH randomart: it fits the name and stays recognisable.
2. The QR holds the key address, not the descriptor, so it stays small (one code at level M).
3. The chart algorithm is versioned (`chart v1`) and written into the spec, so other clients can
   draw the same picture.
4. Chart v1, exactly. Bits are numbered from the most significant bit of the first base32
   character (a to z then 2 to 7, 5 bits each). The view box is 100 by 100, centre (50, 50).
   - Sky: 8 rings, ring j (0 outermost) of radius 48 - 6j, filled with shade `read(236 + 3j, 3)`
     of #041820, #06202b, #082a36, #0a3340, #0b3d4a, #0c4854, #0d535e, #0e5f69.
   - Star k (0 to 15): sector s = `read(10k, 4)`, ring r = `read(10k + 4, 3)`, size z =
     `read(10k + 7, 3)`. Angle (16s + k) * 360 / 256 degrees clockwise from the top, distance
     8 + 5r, radius 0.8 + 0.3z, opacity 0.5 + z / 14, colour #fdeb9e.
   - Line i (0 to 15): v = `read(160 + 4i, 4)`; v = 15 draws nothing, otherwise star i is joined
     to star (i + 1 + v) mod 16, colour #7ae2cf, width 0.35.
   - Moon: phase p = `read(224, 6)`, place q = `read(230, 6)`. Centre at angle q * 360 / 64,
     distance 41, radius 5, colour #fdeb9e; a disc of the darkest shade, shifted right by
     ((p + 0.5) / 16 - 2) * 5, is drawn over it, clipped to the moon.
   Coordinates are rounded to two decimals.
5. A pair joined from both ends is drawn once, twice as wide (0.8), instead of being skipped, so
   every line group changes the picture. Star k always sits on its own angle step, so no two
   stars share a place and a moved star is always visible.
6. The colour mix of the sky is 8 rings of 3 bits, each choosing one of 8 palette shades, so
   every colour bit changes a ring.
7. The QR code comes from the app's own encoder (a port of the project's packages/carrier-qr
   encoder, with one byte segment, since `@` and lower case letters are not in the alphanumeric
   set). `nightside qr` only takes sealed messages and descriptors, and no QR library is
   installed; no dependency was added.
8. The key address host is the drop URL's host without its port (key addresses have no port),
   the host of a key address as it is, or for a name address the host of its DNS record's `d`
   (`o` with Tor on). A folder inbox has no key address: its card shows the chart and the
   fingerprint only.
9. The card is in Settings, Inboxes, Share. Save card as PNG captures the card as drawn; PNG and
   SVG files go only where the person chooses in a save dialog. Reading the QR in 15 and 11 comes
   with 19.

## Done when

- [ ] For every one-bit change of a test fingerprint, the chart differs visibly: a star changes
      ring or sector, a line changes, or the moon changes.
- [ ] Scanning the QR in 15 or 11 fills in the key address and fingerprint.
