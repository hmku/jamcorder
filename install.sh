#!/bin/bash
# Installs Jamcorder on macOS: a private Python venv + two LaunchAgents that start the
# recorder and the library page at login, restarting them if they ever crash.
#   ./install.sh            install / update
#   ./install.sh uninstall  remove the LaunchAgents (recordings in ~/jamcorder-recordings are kept)
# Options (environment variables):
#   RECORD_ARGS='--device "Roland" --idle 20'   extra arguments for `jamcorder.py record`
#   LIBRARY_HOST=0.0.0.0                        make the page reachable from your phone on the same Wi-Fi
set -euo pipefail
APP="$HOME/.jamcorder"
LABELS=(com.jamcorder.recorder com.jamcorder.library)
HERE="$(cd "$(dirname "$0")" && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
PIANO="$HOME/Applications/Jamcorder Piano.app"

unload() { launchctl bootout "gui/$(id -u)" "$AGENTS/$1.plist" 2>/dev/null || true; }

if [[ "${1:-}" == "uninstall" ]]; then
  for l in "${LABELS[@]}"; do unload "$l"; rm -f "$AGENTS/$l.plist"; done
  rm -rf "$PIANO"
  echo "Uninstalled. Recordings are still in ~/jamcorder-recordings."
  exit 0
fi

command -v python3 >/dev/null || { echo "python3 not found: run 'xcode-select --install' or 'brew install python'"; exit 1; }
mkdir -p "$APP" "$HOME/jamcorder-recordings" "$AGENTS"
cp "$HERE/jamcorder.py" "$APP/jamcorder.py"
[[ -x "$APP/venv/bin/python" ]] || python3 -m venv "$APP/venv"
"$APP/venv/bin/pip" install -q --upgrade pip mido python-rtmidi

# agent LABEL ARGS... : write and (re)load a LaunchAgent running `jamcorder.py ARGS...`
agent() {
  local label="$1"; shift
  local args="" a
  for a in "$@"; do args+="<string>$a</string>"; done
  cat > "$AGENTS/$label.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array>
    <string>$APP/venv/bin/python</string><string>-u</string><string>$APP/jamcorder.py</string>$args
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$HOME/jamcorder-recordings/$label.log</string>
  <key>StandardErrorPath</key><string>$HOME/jamcorder-recordings/$label.log</string>
</dict></plist>
PLIST
  unload "$label"
  launchctl bootstrap "gui/$(id -u)" "$AGENTS/$label.plist"
}

eval "record_args=(${RECORD_ARGS:-})"  # keeps quoted values like --device "Digital Piano" together
agent com.jamcorder.recorder record "${record_args[@]+"${record_args[@]}"}"
agent com.jamcorder.library serve --host "${LIBRARY_HOST:-127.0.0.1}"
sleep 2

# The piano app is optional: recording works without it.
if [[ "$HERE/piano/JamcorderPiano.swift" -nt "$PIANO/Contents/MacOS/JamcorderPiano" ]]; then
  echo "Building Jamcorder Piano..."
  if "$HERE/piano/build.sh" > "$APP/piano-build.log" 2>&1; then
    echo "Installed $PIANO (if it was open, quit and reopen it)"
  else
    echo "Could not build it, see $APP/piano-build.log. Recording is not affected."
  fi
fi

echo "MIDI inputs seen:"
"$APP/venv/bin/python" "$APP/jamcorder.py" devices
echo
echo "Done. Recorder and library run in the background and start at every login."
echo "Play something, wait 10 s, then open http://localhost:8765 (bookmark it)."
open "http://localhost:8765" 2>/dev/null || true
