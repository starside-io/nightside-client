#!/bin/sh
# Packages the app for Windows (x64 or arm64) into dist/Nightside-win32-<arch>
# and a zip next to it, from macOS or Linux. Usage: npm run build:win [-- arm64]
#
# The Windows command line comes from npm as @starside-io/nightside-cli-win32-<arch>;
# it is fetched here because npm only installs the package for the machine it
# runs on. The build is not signed: Windows SmartScreen asks once before it runs.
set -e
cd "$(dirname "$0")/.."

ARCH="${1:-x64}"
CLI_VERSION="$(node -p "require('./package.json').dependencies['@starside-io/nightside-cli']")"
npm install --no-save --force --ignore-scripts "@starside-io/nightside-cli-win32-$ARCH@$CLI_VERSION" >/dev/null

./node_modules/.bin/electron-packager . Nightside \
  --platform=win32 \
  --arch="$ARCH" \
  --app-version="$(node -p "require('./package.json').version")" \
  --out=dist \
  --overwrite \
  --prune=true \
  --no-asar \
  --ignore='^/dist($|/)' \
  --ignore='^/scripts($|/)' \
  --ignore='^/\.githooks($|/)' \
  --ignore='^/build/(icon\.svg|badge\.svg|make-icon\.sh|icon\.icns)$' \
  --ignore='^/README\.md$' \
  --ignore='^/(test|docs)($|/)'

OUT="dist/Nightside-win32-$ARCH"
test -f "$OUT/resources/app/node_modules/@starside-io/nightside-cli-win32-$ARCH/bin/nightside.exe"
rm -f "dist/Nightside-windows-$ARCH.zip"
(cd dist && zip -qr "Nightside-windows-$ARCH.zip" "Nightside-win32-$ARCH")
echo "Built dist/Nightside-windows-$ARCH.zip"
