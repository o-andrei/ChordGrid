#!/bin/sh
# Builds ChordGrid-darwin-arm64/ChordGrid.app. The Python engine (with its venv)
# stays outside app.asar so it can run, and the bundle is signed ad hoc so macOS
# remembers the microphone / screen-recording permissions.
set -e
cd "$(dirname "$0")/.."
npx electron-packager . ChordGrid --platform=darwin --arch=arm64 --overwrite \
  --app-bundle-id=com.chordgrid.app \
  --asar.unpackDir="{engine,engine/**}" \
  --extend-info=scripts/Info.extra.plist \
  --ignore='^/ChordGrid-darwin-' --ignore='^/scripts' --ignore='^/engine/tests' \
  --ignore='__pycache__' --ignore='\.DS_Store'
APP=ChordGrid-darwin-arm64/ChordGrid.app
# Sign with a fixed local certificate when there is one, so macOS keeps the
# microphone / screen-recording permissions across rebuilds. An ad-hoc signature
# is identified by a hash of the app's contents, which changes on every build,
# and macOS then asks for the permissions again.
# Make the certificate once with scripts/make-signing-cert.sh.
IDENTITY="ChordGrid Local Signing"
if security find-identity -p codesigning | grep -q "\"$IDENTITY\""; then
  codesign --force --deep --sign "$IDENTITY" --identifier com.chordgrid.app "$APP"
else
  echo "No \"$IDENTITY\" certificate: signing ad hoc (permissions reset on every build)."
  codesign --force --deep --sign - --identifier com.chordgrid.app "$APP"
fi
echo "Built $APP"
