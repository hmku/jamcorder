#!/bin/bash
# Builds "Jamcorder.app" into the folder given (default ~/Applications). Needs Apple's command line tools.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="${1:-$HOME/Applications}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
APP="$TMP/Jamcorder.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$DEST"
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Jamcorder</string>
  <key>CFBundleIdentifier</key><string>com.jamcorder.app</string>
  <key>CFBundleExecutable</key><string>Jamcorder</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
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
swiftc -O ${extra[@]+"${extra[@]}"} -swift-version 5 -target "$(uname -m)-apple-macos13.0" "$HERE/Jamcorder.swift" -o "$APP/Contents/MacOS/Jamcorder"
"$APP/Contents/MacOS/Jamcorder" --icon "$TMP/icon.png"
mkdir "$TMP/icon.iconset"
for size in 16 32 128 256 512; do
  sips -z $size $size "$TMP/icon.png" --out "$TMP/icon.iconset/icon_${size}x${size}.png" > /dev/null
  sips -z $((size * 2)) $((size * 2)) "$TMP/icon.png" --out "$TMP/icon.iconset/icon_${size}x${size}@2x.png" > /dev/null
done
iconutil -c icns "$TMP/icon.iconset" -o "$APP/Contents/Resources/icon.icns"
codesign --force --sign - "$APP"
rm -rf "$DEST/Jamcorder.app"
mv "$APP" "$DEST/"
echo "Built $DEST/Jamcorder.app"
