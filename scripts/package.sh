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
codesign --force --deep --sign - --identifier com.chordgrid.app "$APP"
echo "Built $APP"
