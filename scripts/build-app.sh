#!/bin/sh
# Packages the app and installs it as ~/Applications/Nightside.app.
# Runs after every commit (see .githooks/post-commit), or by hand:
#   npm run build:app
set -e
cd "$(dirname "$0")/.."

ARCH="$(uname -m)"
[ "$ARCH" = "x86_64" ] && ARCH="x64"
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

mkdir -p "$DEST"
rm -rf "$DEST/$APP.new"
cp -R "dist/Nightside-darwin-$ARCH/$APP" "$DEST/$APP.new"
rm -rf "$DEST/$APP"
mv "$DEST/$APP.new" "$DEST/$APP"
# Let Finder and the Dock pick up a changed icon.
touch "$DEST/$APP"
echo "Installed $DEST/$APP"
