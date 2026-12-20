# Jamcorder (DIY)

Always-on recorder for a MIDI keyboard plugged into a Mac. Everything you play is saved as a `.mid`
file in `~/jamcorder-recordings/YYYY/MM/`, with nothing to press, and you browse it all in your browser.

## Install (once)
```bash
git clone <this repo> ~/jamcorder && cd ~/jamcorder && ./install.sh
```
Then bookmark **http://localhost:8765**: playback with a piano roll, downloads, practice time today and
this week, a 14-day chart and your streak. New recordings appear on the open page by themselves. The recorder and the page both run in the background, start
at login and restart if they crash. The recorder reconnects if you unplug the keyboard.

Options (re-run `./install.sh` with them):
- `RECORD_ARGS='--device "Roland"' ./install.sh`: record only the input whose name contains this (see `devices` below)
- `RECORD_ARGS='--idle 20' ./install.sh`: wait 20 s of silence instead of 10 before ending a recording
- `LIBRARY_HOST=0.0.0.0 ./install.sh`: open the page from your phone on the same Wi-Fi at `http://<mac-name>.local:8765`

## Sharing a clip
Click **Share** next to a recording, pick the part you want and copy the link. Whoever opens it can listen in
their browser, with nothing to install. The notes are packed into the link itself, so nothing is uploaded and
anyone with the link can play it. Keep clips to a few minutes: some apps cut off very long links.
The player is `docs/index.html`, served by GitHub Pages.

## How recordings are cut
- Starts on the first note (pedal or clock messages alone don't start one).
- Ends after 10 s of silence with no keys held and the sustain pedal up (forced after 60 s, for missed note-offs).
- Recordings under 3 notes are dropped (`--min-notes`).

## Backup to GitHub (optional)
If the recordings folder is a git repo, each new recording is committed and pushed to its `origin` in the
background. If you're offline it retries every 5 minutes. To set it up with a private repo (needs
[`gh`](https://cli.github.com), logged in), then re-run `./install.sh` with your usual options:
```bash
cd ~/jamcorder-recordings && git init -b main && printf '*.log\n*.tmp\n.DS_Store\n' > .gitignore
git add -A && git commit -m "First recordings"
gh repo create jamcorder-recordings --private --source . --push
```
To restore on a new Mac, clone that repo to `~/jamcorder-recordings` before installing.

## Troubleshooting
```bash
~/.jamcorder/venv/bin/python ~/.jamcorder/jamcorder.py devices   # MIDI inputs it can see
tail ~/jamcorder-recordings/com.jamcorder.recorder.log          # a "saved ..." line after each recording
```
Uninstall: `./install.sh uninstall` (recordings are kept).

## Development
`pip install mido pytest && pytest -q`
