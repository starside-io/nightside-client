#!/bin/sh
# Packages the app and installs it as ~/Applications/Nightside.app.
# Runs after every commit (see .githooks/post-commit), or by hand:
#   npm run build:app
# For a release, `scripts/build-app.sh arm64 --dmg` (or x64) builds that
# architecture and writes dist/Nightside-macos-<arch>.dmg instead of installing.
set -e
cd "$(dirname "$0")/.."

HOST="$(uname -m)"
[ "$HOST" = "x86_64" ] && HOST="x64"
ARCH="${1:-$HOST}"
if [ "$ARCH" != "$HOST" ]; then
  # npm only installs the command line for the machine it runs on.
  CLI_VERSION="$(node -p "require('./package.json').dependencies['@starside-io/nightside-cli']")"
  npm install --no-save --force --ignore-scripts "@starside-io/nightside-cli-darwin-$ARCH@$CLI_VERSION" >/dev/null
fi
DEST="$HOME/Applications"
APP="Nightside.app"

./node_modules/.bin/electron-packager . Nightside \
  --platform=darwin \
  --arch="$ARCH" \
  --icon=build/icon.icns \
  --app-bundle-id=io.starside.nightside-client \
  --app-version="$(node -p "require('./package.json').version")" \
  --usage-description.Camera="Nightside reads QR codes of sealed messages with the camera. Nothing from the camera is saved." \
  --out=dist \
  --overwrite \
  --prune=true \
  --no-asar \
  --ignore='^/dist($|/)' \
  --ignore='^/scripts($|/)' \
  --ignore='^/\.githooks($|/)' \
  --ignore='^/build/(icon\.svg|make-icon\.sh)$' \
  --ignore='^/README\.md$' \
  --ignore='^/(test|docs)($|/)'

BUILT="dist/Nightside-darwin-$ARCH/$APP"
test -x "$BUILT/Contents/Resources/app/node_modules/@starside-io/nightside-cli-darwin-$ARCH/bin/nightside"

if [ "$2" = "--dmg" ]; then
  # Not signed by a paid Apple certificate: an ad hoc signature only, which
  # Apple silicon needs to run the app at all.
  codesign --force --deep --sign - "$BUILT"
  STAGE="dist/dmg-$ARCH"
  rm -rf "$STAGE" "dist/Nightside-macos-$ARCH.dmg"
  mkdir -p "$STAGE"
  cp -R "$BUILT" "$STAGE/"
  ln -s /Applications "$STAGE/Applications"
  hdiutil create -volname Nightside -srcfolder "$STAGE" -format UDZO -ov "dist/Nightside-macos-$ARCH.dmg"
  rm -rf "$STAGE"
  echo "Built dist/Nightside-macos-$ARCH.dmg"
  exit 0
fi

mkdir -p "$DEST"
rm -rf "$DEST/$APP.new"
cp -R "$BUILT" "$DEST/$APP.new"
rm -rf "$DEST/$APP"
mv "$DEST/$APP.new" "$DEST/$APP"
# Let Finder and the Dock pick up a changed icon.
touch "$DEST/$APP"
echo "Installed $DEST/$APP"
