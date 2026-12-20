#!/bin/bash
# Builds "Jamcorder Piano.app" into the folder given (default ~/Applications). Needs Apple's command line tools.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="${1:-$HOME/Applications}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
APP="$TMP/Jamcorder Piano.app"
mkdir -p "$APP/Contents/MacOS" "$DEST"
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Jamcorder Piano</string>
  <key>CFBundleIdentifier</key><string>com.jamcorder.piano</string>
  <key>CFBundleExecutable</key><string>JamcorderPiano</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
# Updating the command line tools can leave an old copy of this file behind, which breaks every Swift build
# ("redefinition of module 'SwiftBridging'"). If so, have the compiler see an empty file in its place.
extra=()
MAPS="/Library/Developer/CommandLineTools/usr/include/swift"
if [[ -f "$MAPS/module.modulemap" && -f "$MAPS/bridging.modulemap" ]]; then
  : > "$TMP/empty.modulemap"
  cat > "$TMP/overlay.yaml" <<YAML
{"version": 0, "roots": [{"type": "directory", "name": "$MAPS", "contents": [
  {"type": "file", "name": "module.modulemap", "external-contents": "$TMP/empty.modulemap"}]}]}
YAML
  extra=(-vfsoverlay "$TMP/overlay.yaml")
fi
swiftc -O ${extra[@]+"${extra[@]}"} -swift-version 5 -target "$(uname -m)-apple-macos13.0" "$HERE/JamcorderPiano.swift" -o "$APP/Contents/MacOS/JamcorderPiano"
codesign --force --sign - "$APP"
rm -rf "$DEST/Jamcorder Piano.app"
mv "$APP" "$DEST/"
echo "Built $DEST/Jamcorder Piano.app"
