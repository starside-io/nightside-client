#!/bin/sh
# Renders build/icon.svg into build/icon.icns (macOS) and build/icon.png.
set -e
cd "$(dirname "$0")"
rm -rf icon.iconset && mkdir icon.iconset
for s in 16 32 128 256 512; do
  rsvg-convert -w $s -h $s icon.svg -o icon.iconset/icon_${s}x${s}.png
  rsvg-convert -w $((s*2)) -h $((s*2)) icon.svg -o icon.iconset/icon_${s}x${s}@2x.png
done
iconutil -c icns icon.iconset -o icon.icns
rsvg-convert -w 512 -h 512 icon.svg -o icon.png
rm -rf icon.iconset
