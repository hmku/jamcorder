# Jamcorder (DIY)

Always-on recorder for a MIDI keyboard plugged into a Mac. Everything you play is saved as a `.mid`
file in `~/Jamcorder/YYYY/MM/`, with nothing to press, and you browse it all in your browser.

## Install (once)
```bash
git clone <this repo> ~/jamcorder-src && cd ~/jamcorder-src && ./install.sh
```
Don't clone into `~/jamcorder`: macOS ignores case by default, so that is the same folder as `~/Jamcorder`,
where the recordings are kept.

Then bookmark **http://localhost:8765**: playback with a piano roll, downloads, practice time today and
this week, a 14-day chart and your streak. The recorder and the page both run in the background, start
at login and restart if they crash. The recorder reconnects if you unplug the keyboard.

Options (re-run `./install.sh` with them):
- `RECORD_ARGS='--device "Roland"' ./install.sh`: record only the input whose name contains this (see `devices` below)
- `RECORD_ARGS='--idle 20' ./install.sh`: wait 20 s of silence instead of 10 before ending a recording
- `LIBRARY_HOST=0.0.0.0 ./install.sh`: open the page from your phone on the same Wi-Fi at `http://<mac-name>.local:8765`

## How recordings are cut
- Starts on the first note (pedal or clock messages alone don't start one).
- Ends after 10 s of silence with no keys held and the sustain pedal up (forced after 60 s, for missed note-offs).
- Recordings under 3 notes are dropped (`--min-notes`).

## Troubleshooting
```bash
~/.jamcorder/venv/bin/python ~/.jamcorder/jamcorder.py devices   # MIDI inputs it can see
tail ~/Jamcorder/com.jamcorder.recorder.log                     # a "saved ..." line after each recording
```
Uninstall: `./install.sh uninstall` (recordings are kept).

## Development
`pip install mido pytest && pytest -q`
