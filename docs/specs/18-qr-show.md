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
3. Entry points: "Show as QR codes" after "Seal to a file instead" (15), in the inspector (14)
   for any sealed message or address card it shows (a file dropped onto the window, a file
   picked with Inspect a File, a message rebuilt from codes in 19, a looked-up drop), and
   "Show my drop's address card as QR codes" in Settings, Share for an inbox that reads a drop.
   The card is the drop's own descriptor, fetched as in 10 and refused when its owner key is not
   the inbox key's. In plain words the descriptor is "your drop's address card".
4. Before the codes, a first screen says how many codes each density needs (from
   `qr - --text` at each density), lets the person pick one, and offers Save for printing.
5. The codes are the command line's SVG files, shown as images (data URLs), never as markup in
   the page. Each is sized to the window's shorter side in whole device pixels per module; the
   SVG carries its own white background and 4-module quiet border, so the theme never touches
   the code.
6. Save for printing asks for a place and writes a new folder there ("Sealed message QR codes",
   numbered if it exists), straight from the command line at level Q / 1495 bytes, with one SVG
   file per code. The person picks no level: printing always uses Q.
7. A message that carries a receipt still shows, with a plain note that receipt words cannot be
   checked through codes (Q8). The composer still seals with a receipt by default; sealing
   without one for QR is left for the owner to decide.
8. Keys: left and right arrows step, space plays or pauses, Escape closes.

## Limits

- The QR carrier holds at most 32,768 bytes in at most 99 codes (spec/carriers/qr.md, Q6),
  so a 50 KB sealed message cannot be shown: the app says it is too large and suggests a file
  or the drop instead. The first "Done when" item below was checked with a 25 KB message.

## Done when

- [x] A sealed message shows as the smallest number of codes the CLI allows at level L
      (`ceil(size / 2667)`, checked in `test/qr.test.js` and in the app: 25,055 bytes, 10 codes).
      A 50 KB message is over the carrier's limit and is refused in plain words (see Limits).
- [ ] A phone reading the cycling codes rebuilds the envelope with `qr --read`. Not tried with a
      real phone; screenshots of every code at both densities, the saved print SVGs and a
      simulated camera all rebuilt the same bytes in the app (19).
