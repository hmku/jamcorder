# Jamcorder (DIY)

One Mac app for playing a MIDI keyboard. Everything you play is recorded, with nothing to press, and you can play
through any piano plug-in you own without opening a DAW.

No Mac, or just want to try it? **[jamcorder.harrisonku.com](https://jamcorder.harrisonku.com/)** records a keyboard in
the browser. See [the website](#the-website) below.

## Install (once)
```bash
git clone https://github.com/hmku/jamcorder ~/jamcorder && cd ~/jamcorder && ./install.sh
```
It needs Apple's command line tools (`xcode-select --install`). This builds **Jamcorder** into `~/Applications`, opens
it, and opens it again at every login. To update, run `git pull && ./install.sh`.

- **The window** has your piano sound and volume at the top and your recordings below: playback with a piano roll, downloads,
  deleting, practice time, a 14-day chart and your streak. While you play, the notes scroll by at
  the top; the recording joins the list by itself when you stop.
- **Close the window** and it keeps recording, with a 🎹 in the menu bar. **Quit** stops recording until you open it again.
- If it crashes, it saves what you were playing and reopens itself. It reconnects if you unplug the keyboard.

Options (re-run `./install.sh` with them, also when you update):
- `RECORD_ARGS='--device "Roland"' ./install.sh`: record only the input whose name contains this (see `devices` below)
- `RECORD_ARGS='--idle 20' ./install.sh`: wait 20 s of silence instead of 10 before ending a recording

## Playing through a piano plug-in
Pick any Audio Unit instrument on your Mac, such as Pianoteq, LABS, or Kontakt (for Noire), under **Piano sound**. Its
window opens: choose a sound there, then close it. Jamcorder remembers it. Quit Logic or any other app that's also
playing the keyboard, or you'll hear every note twice.

If there's a delay between key and sound, use **Play through** to pick wired speakers or headphones, not Bluetooth.
If your keyboard makes its own sound, leave it on **None (just record)**. Recordings store the notes, not the plug-in's
sound, so playback uses its own piano.

## Sharing a clip
Click **Share** next to a recording, drag the red ends to pick a part, and click **Copy link**. Whoever opens it can
listen in their browser, with nothing to install. Only that part is uploaded, to a secret gist on your GitHub account:
it isn't listed publicly, but anyone with the link can play it. **Delete link** removes it.

This needs [`gh`](https://cli.github.com), logged in (`gh auth login`). Without it you get a long link with the whole
clip packed inside, which some apps cut off. The player is `docs/index.html`, served by GitHub Pages.

## Sheet music
Click **Sheet music** next to a recording. It's a rough first draft: the beat, bars, hands and key are all guessed from your
playing, so steady playing comes out best. It tells beats split in two (2/4, 3/4, 4/4) from beats split in three (6/8, 9/8,
12/8). If the guess is off, pick another time signature, move the bar lines, or use fewer or more beats. While a recording
plays, a bar moves along the music; click the music to play from that spot.
**Download score** saves a MusicXML file, which [MuseScore](https://musescore.org) (free) can open, edit and print. Drawing the
page needs the internet. The guessing is in `docs/sheet.js`, which runs in the page, so it works the same in the app, on
the website and on your phone page.

## Clean up
Click **Clean up** next to a recording to look for likely mistakes: keys brushed by accident, bouncing keys, a note that
differs from the other times you play the same passage, and notes that don't fit the key. Tick the ones to fix; the likeliest
are ticked already. Two sliders even out the timing and the loudness. Switch between **Before** and **After** while it plays,
then **Save a copy**: the original is never changed. It can't know what you meant, so it misses some wrong notes and
questions some right ones. The guessing is in `docs/fix.js`.

## Stars and notes
Click the star next to a recording to keep track of it, or **Note** to say what it is. **Starred** shows only those, and
the search box finds words in notes as well as days. They're saved with the recording's line in `sessions.jsonl`, so if your
backup is public, anyone who opens your page can see them (and only you can change them, on the Mac).

## How recordings are cut
- Starts on the first note (pedal or clock messages alone don't start one).
- Ends after 10 s of silence with no keys held and the sustain pedal up (forced after 60 s, for missed note-offs).
- Recordings under 3 notes are dropped (`--min-notes`).

## Backup to GitHub (optional)
If the recordings folder is a git repo, each new recording is committed and pushed to its `origin` in the
background. If you're offline it retries every 5 minutes. To set it up with a private repo (needs
[`gh`](https://cli.github.com), logged in), then quit and reopen Jamcorder:
```bash
cd ~/jamcorder-recordings && git init -b main && printf '*.log\n*.tmp\n.DS_Store\n' > .gitignore
git add -A && git commit -m "First recordings"
gh repo create jamcorder-recordings --private --source . --push
```
To restore on a new Mac, clone that repo to `~/jamcorder-recordings` before installing.

## Listening on your phone, from anywhere (optional, makes your recordings public)
Set up the backup above, then make that repo public:
```bash
gh repo edit jamcorder-recordings --visibility public --accept-visibility-change-consequences
```
All your recordings now play at `https://jamcorder.harrisonku.com/YOUR-GITHUB-NAME`, even with your Mac off, for
anyone who has that address or finds the repo. **Copy phone link** in Jamcorder copies it.

In the Mac app, recordings play through the piano plug-in you chose. In a browser or on a phone they use a built-in piano sound.

## The website
[jamcorder.harrisonku.com](https://jamcorder.harrisonku.com/) is the same page without the Mac app: plug a keyboard into
any computer, open it in Chrome or Edge (or Chrome on Android), click **Connect keyboard** and play. It records the
same way, with the same live view, sheet music, sharing and downloads. The differences:
- It only records while the page is open (it can be in a background tab). If the tab closes mid-piece, what you played so
  far is saved the next time you open it. Only one tab records at a time.
- Recordings stay in that browser, on that computer. **Download** any you want to keep: clearing the browser's data
  deletes them.
- You hear your keyboard's own sound, not a plug-in. Playback uses the built-in piano.
- Shared links have the whole clip inside, so they're long.
- iPhones and iPads can't record a keyboard from a web page. They can play, share and show sheet music.

## Troubleshooting
```bash
~/.jamcorder/venv/bin/python ~/.jamcorder/jamcorder.py devices   # MIDI inputs it can see
tail ~/jamcorder-recordings/jamcorder.log                       # a "saved" line after each recording
```
To keep recordings in another folder, quit Jamcorder, move the folder, then run
`RECORDINGS=~/dev/jamcorder-recordings ./install.sh`. It's remembered when you update.
Uninstall: `./install.sh uninstall` (recordings are kept).

## Development
`pip install mido python-rtmidi pytest && pytest -q` (the tests also need [Node](https://nodejs.org), to run the page's
own code). The app is `app/Jamcorder.swift`; it runs `jamcorder.py app` for recording and the page. The page is `docs/`,
which Vercel serves as the website (`docs/vercel.json`): `library.html` works out where it is (the Mac, `/NAME`, or the
website) and `recorder.js` is the website's recorder.
