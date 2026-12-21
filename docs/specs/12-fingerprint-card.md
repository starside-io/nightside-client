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

## Done when

- [ ] For every one-bit change of a test fingerprint, the chart differs visibly: a star changes
      ring or sector, a line changes, or the moon changes.
- [ ] Scanning the QR in 15 or 11 fills in the key address and fingerprint.
