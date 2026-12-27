#!/bin/bash
# Installs or updates Jamcorder on macOS: builds ~/Applications/Jamcorder.app and opens it at every login.
#   ./install.sh            install / update
#   ./install.sh uninstall  remove the app (recordings are kept)
# Options (environment variables; pass them again when you update):
#   RECORD_ARGS='--device "Roland" --idle 20'   which keyboard to record, and how long a silence ends a recording
#   RECORDINGS=~/dev/jamcorder-recordings       where recordings go (default ~/jamcorder-recordings). Remembered when you
#                                               update. It doesn't move the ones you have: quit Jamcorder and move the folder
#   LIBRARY_HOST=0.0.0.0                        make the page reachable from your phone on the same Wi-Fi
set -euo pipefail
FILES="$HOME/.jamcorder"
HERE="$(cd "$(dirname "$0")" && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
APP="$HOME/Applications/Jamcorder.app"
LABEL=com.jamcorder
RECORDINGS="${RECORDINGS:-$(cat "$FILES/recordings" 2>/dev/null || true)}"
RECORDINGS="${RECORDINGS:-$HOME/jamcorder-recordings}"
[[ "$RECORDINGS" == /* ]] || { echo "RECORDINGS needs a full path, like ~/dev/jamcorder-recordings."; exit 1; }

# Stops an agent and waits for it to finish saving. The last two are from older versions, which had separate parts.
remove_agents() {
  local l
  for l in "$LABEL" com.jamcorder.recorder com.jamcorder.library; do
    launchctl bootout "gui/$(id -u)/$l" 2>/dev/null || true
    for _ in $(seq 1 40); do launchctl print "gui/$(id -u)/$l" >/dev/null 2>&1 || break; sleep 0.5; done
    rm -f "$AGENTS/$l.plist"
  done
}

if [[ "${1:-}" == "uninstall" ]]; then
  remove_agents
  rm -rf "$APP"
  echo "Uninstalled. Recordings are still in $RECORDINGS."
  exit 0
fi

if ! xcode-select -p >/dev/null 2>&1; then
  echo "Jamcorder needs Apple's command line tools. Run 'xcode-select --install', then run this again."; exit 1
fi
mkdir -p "$FILES" "$AGENTS" "$RECORDINGS"
[[ -x "$FILES/venv/bin/python" ]] || python3 -m venv "$FILES/venv"
"$FILES/venv/bin/pip" install -q --disable-pip-version-check --upgrade mido python-rtmidi

# Build first: if that fails, whatever is installed now keeps running.
BUILD="$(mktemp -d)"; trap 'rm -rf "$BUILD"' EXIT
if [[ "$HERE/app/Jamcorder.swift" -nt "$APP/Contents/MacOS/Jamcorder" || "$HERE/app/build.sh" -nt "$APP/Contents/MacOS/Jamcorder" ]]; then
  echo "Building Jamcorder (about a minute)..."
  "$HERE/app/build.sh" "$BUILD" > "$FILES/build.log" 2>&1 || { echo "The build failed, see $FILES/build.log"; exit 1; }
fi

remove_agents
if [[ -d "$BUILD/Jamcorder.app" ]]; then
  mkdir -p "$HOME/Applications"
  rm -rf "$APP"
  mv "$BUILD/Jamcorder.app" "$APP"
fi
cp "$HERE/jamcorder.py" "$FILES/"
printf '%s\n' "$RECORDINGS" > "$FILES/recordings"
rm -f "$FILES/sheet.py"  # sheet music is written in the page now (docs/sheet.js)
rm -rf "$FILES/docs"
cp -R "$HERE/docs" "$FILES/docs"
eval "options=(${RECORD_ARGS:-})"  # keeps quoted values like --device "Digital Piano" together
options+=(--host "${LIBRARY_HOST:-127.0.0.1}")
printf '%s\n' "${options[@]}" > "$FILES/options"

# Opens it at login, and again if it crashes, but not if you quit it.
cat > "$AGENTS/$LABEL.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$APP/Contents/MacOS/Jamcorder</string><string>--background</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
PLIST
launchctl bootstrap "gui/$(id -u)" "$AGENTS/$LABEL.plist"
sleep 3

echo "Keyboards and other MIDI inputs seen:"
"$FILES/venv/bin/python" "$FILES/jamcorder.py" devices
echo
echo "Done. Jamcorder is running (🎹 in the menu bar) and opens at every login. Just play."
open "$APP"
