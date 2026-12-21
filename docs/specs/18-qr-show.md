# 18. Show a message as QR codes

Carry a sealed message across an air gap: show it as QR codes, scan them with another device.

Needs: 00, 15 (sealing to a file), 14.

## What the person sees

- "Show as QR codes" for any sealed envelope: one just sealed with 15, or an envelope file
  dropped onto the window. Also for descriptors ("Share my drop as QR").
- A full-window viewer: one big code at a time, "3 of 7", Previous and Next, and Play, which
  cycles the codes every 0.8 s so a phone camera can catch them all in any order.
- A density control: **Most data** (default) and **Easier to scan**.
- Save all as SVG files, for printing.

## Packing as much as possible

- Most data: `nightside qr FILE --svg DIR --level L --frame-bytes 2667`, the largest a single
  code holds. Screens are clean, so the lowest error correction level is fine.
- Easier to scan: `--level M --frame-bytes 1500`.
- For print: `--level Q --frame-bytes 1495`, chosen automatically by Save for printing.
- The app sizes each code to fill the window's shorter side with a quiet border of 4 modules,
  white on the code's own background whatever the theme, so the largest codes stay scannable.
- Before showing, the app says how many codes the message needs at each density.

## Behaviour

- The SVG files are written to `scratchDir()` (a RAM disk in 05 and 07) and removed when the
  viewer closes, unless the person chose Save.
- Only sealed envelopes and descriptors can be shown; plain text never is.

## Decisions

1. Default density L / 2667 bytes on screen, as the owner asked for maximum packing.
2. Play speed 0.8 s per code, adjustable 0.3 to 3 s.

## Done when

- [ ] A 50 KB envelope shows as the smallest number of codes the CLI allows at level L.
- [ ] A phone reading the cycling codes rebuilds the envelope with `qr --read`.
