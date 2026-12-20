#!/usr/bin/env python3
"""Jamcorder-style always-on MIDI recorder for a Mac (or any machine with MIDI).

Listens to your keyboard's MIDI input all the time. As soon as you play a note
a session starts; after a stretch of silence (default 10 s) it is saved as a
.mid file under ~/jamcorder-recordings/YYYY/MM/. Nothing to press, nothing to remember.

    python jamcorder.py app               # recorder + web page together (what Jamcorder.app runs)
    python jamcorder.py record            # just the recorder
    python jamcorder.py devices           # list MIDI inputs
    python jamcorder.py stats             # practice time per day / week
    python jamcorder.py serve             # browse + play back recordings at http://localhost:8765
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import html
import io
import json
import os
import queue
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
import zlib
from dataclasses import dataclass, field
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import mido

HOME = Path(os.environ.get("JAMCORDER_DIR", Path.home() / "jamcorder-recordings"))
INDEX = "sessions.jsonl"
SHARES = "shares.json"
PLAYER_URL = "https://hmku.github.io/jamcorder/"  # docs/index.html, plays shared clips
TICKS_PER_BEAT = 480
TEMPO = 500_000  # µs per beat = 120 bpm -> 960 ticks per second
TICKS_PER_SEC = TICKS_PER_BEAT * 1_000_000 / TEMPO
# Only musical channel messages are recorded; clock / active sensing would keep "activity" alive forever.
RECORDED = {"note_on", "note_off", "control_change", "pitchwheel", "aftertouch",
            "polytouch", "program_change"}


def log(*a: object) -> None:
    print(dt.datetime.now().strftime("%H:%M:%S"), *a, flush=True)


@dataclass
class Session:
    start_wall: dt.datetime
    start_t: float
    device: str
    events: list[tuple[float, mido.Message]] = field(default_factory=list)
    held: set[tuple[int, int]] = field(default_factory=set)
    sustain: bool = False
    notes: int = 0
    last_t: float = 0.0


class Recorder:
    """Pure session logic (no I/O to MIDI ports) so it can be tested with fake timestamps."""

    def __init__(self, out_dir: Path, idle: float = 10.0, max_hold: float = 60.0, min_notes: int = 1,
                 pre_roll_cc: bool = True):
        self.out_dir, self.idle, self.max_hold, self.min_notes = out_dir, idle, max_hold, min_notes
        self.pre_roll_cc = pre_roll_cc
        self.session: Session | None = None
        self.pedal: dict[int, int] = {}  # last sustain value per channel, replayed at session start

    def feed(self, t: float, msg: mido.Message, device: str = "") -> None:
        if msg.type not in RECORDED:
            return
        is_note_on = msg.type == "note_on" and msg.velocity > 0
        if msg.type == "control_change" and msg.control == 64:
            self.pedal[msg.channel] = msg.value
        if self.session is None:
            if not is_note_on:
                return  # pedal fiddling alone doesn't start a recording
            self.session = Session(dt.datetime.now(), t, device, last_t=t)
            if self.pre_roll_cc:
                for ch, v in self.pedal.items():
                    if v >= 64:
                        self.session.events.append((t, mido.Message("control_change", channel=ch, control=64, value=v)))
                        self.session.sustain = True
            log(f"● recording ({device})")
        s = self.session
        s.events.append((t, msg))
        s.last_t = t
        if is_note_on:
            s.notes += 1
            s.held.add((msg.channel, msg.note))
        elif msg.type in ("note_on", "note_off"):
            s.held.discard((msg.channel, msg.note))
        elif msg.type == "control_change" and msg.control == 64:
            s.sustain = msg.value >= 64

    def tick(self, now: float) -> Path | None:
        """Close the session if it has gone quiet. Returns the saved file, if any."""
        s = self.session
        if s is None:
            return None
        quiet = now - s.last_t
        sounding = bool(s.held) or s.sustain
        if (quiet >= self.idle and not sounding) or quiet >= self.max_hold:
            return self.close(end_t=s.last_t + min(quiet, 1.0))
        return None

    def close(self, end_t: float | None = None) -> Path | None:
        s, self.session = self.session, None
        if s is None:
            return None
        if s.notes < self.min_notes:
            log(f"○ discarded ({s.notes} notes)")
            return None
        end_t = s.last_t + 1.0 if end_t is None else end_t
        path = self.save(s, end_t)
        log(f"■ saved {path.name}: {s.notes} notes, {end_t - s.start_t:.0f}s")
        return path

    def save(self, s: Session, end_t: float) -> Path:
        mid = mido.MidiFile(ticks_per_beat=TICKS_PER_BEAT)
        tr = mido.MidiTrack()
        mid.tracks.append(tr)
        tr.append(mido.MetaMessage("track_name", name=s.start_wall.strftime("Jam %Y-%m-%d %H:%M"), time=0))
        tr.append(mido.MetaMessage("set_tempo", tempo=TEMPO, time=0))
        prev = 0
        for t, msg in s.events:
            tick = round((t - s.start_t) * TICKS_PER_SEC)
            tr.append(msg.copy(time=max(0, tick - prev)))
            prev = max(prev, tick)
        # Release anything still held/pedalled so playback doesn't hang notes.
        end_tick = max(prev, round((end_t - s.start_t) * TICKS_PER_SEC))
        gap = end_tick - prev
        for ch, note in sorted(s.held):
            tr.append(mido.Message("note_off", channel=ch, note=note, velocity=0, time=gap))
            gap = 0
        if s.sustain:
            for ch in {m.channel for _, m in s.events if hasattr(m, "channel")}:
                tr.append(mido.Message("control_change", channel=ch, control=64, value=0, time=gap))
                gap = 0
        tr.append(mido.MetaMessage("end_of_track", time=gap))

        folder = self.out_dir / s.start_wall.strftime("%Y/%m")
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / (s.start_wall.strftime("%Y-%m-%d_%H-%M-%S") + ".mid")
        tmp = path.with_suffix(".mid.tmp")
        mid.save(tmp)
        tmp.replace(path)  # atomic: never leave a half-written file
        entry = {"file": str(path.relative_to(self.out_dir)), "start": s.start_wall.isoformat(timespec="seconds"),
                 "duration_s": round(end_t - s.start_t, 1), "notes": s.notes, "device": s.device}
        with open(self.out_dir / INDEX, "a") as f:
            f.write(json.dumps(entry) + "\n")
        return path


# ---------------------------------------------------------------- backup

class Backup(threading.Thread):
    """Commits and pushes the recordings folder in the background, so a slow network never delays recording.

    Only used when that folder is a git repo. Syncs at startup and on request(); retries if it fails.
    """

    def __init__(self, repo: Path, retry: float = 300.0):
        super().__init__(daemon=True)
        self.repo, self.retry = repo, retry
        self.wake = threading.Event()
        self.stopping = False

    def request(self) -> None:
        self.wake.set()

    def stop(self) -> None:
        self.stopping = True
        self.wake.set()
        self.join(10)  # let a running git command finish; anything unsent goes out at the next start

    def run(self) -> None:
        while not self.stopping:
            ok = self.sync()
            self.wake.wait(None if ok else self.retry)
            self.wake.clear()

    def git(self, *args: str, check: bool = True) -> subprocess.CompletedProcess:
        return subprocess.run(["git", "-C", str(self.repo), *args], check=check, capture_output=True, text=True,
                              timeout=120, stdin=subprocess.DEVNULL, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})

    def sync(self) -> bool:
        try:
            self.git("add", "-A")
            if self.git("diff", "--cached", "--quiet", check=False).returncode:
                self.git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "Back up recordings")
            if "[up to date]" not in self.git("push", "--porcelain", "-u", "origin", "HEAD").stdout:
                log("↑ backed up")
            return True
        except (subprocess.SubprocessError, OSError) as e:
            why = (getattr(e, "stderr", None) or str(e)).strip()
            log(f"! backup failed, will retry: {why}")
            return False


# ---------------------------------------------------------------- live MIDI loop

def cmd_record(a: argparse.Namespace) -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    rec = Recorder(HOME, idle=a.idle, min_notes=a.min_notes)
    backup = Backup(HOME) if (HOME / ".git").exists() else None
    if backup:
        backup.start()
    q: queue.Queue[tuple[float, mido.Message, str]] = queue.Queue()
    ports: dict[str, mido.ports.BaseInput] = {}
    stop = False

    def on_signal(*_: object) -> None:
        nonlocal stop
        stop = True
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    def wanted(name: str) -> bool:
        if a.device:
            return a.device.lower() in name.lower()
        return not any(x in name.lower() for x in ("through", "iac", "logic pro virtual"))

    def refresh() -> None:
        names = set(mido.get_input_names())
        for name in list(ports):
            if name not in names:
                log(f"✕ disconnected: {name}")
                try:
                    ports.pop(name).close()
                except Exception:
                    pass
        for name in names:
            if name not in ports and wanted(name):
                try:
                    ports[name] = mido.open_input(
                        name, callback=lambda m, n=name: q.put((time.monotonic(), m, n)))
                    log(f"✓ listening: {name}")
                except Exception as e:  # device busy / vanished mid-scan
                    log(f"! could not open {name}: {e}")

    log(f"Jamcorder recording to {HOME} (session ends after {a.idle:g}s of silence)")
    last_scan = 0.0
    while not stop:
        now = time.monotonic()
        if now - last_scan > 3:
            refresh()
            last_scan = now
        try:
            t, msg, name = q.get(timeout=0.25)
            rec.feed(t, msg, name)
            while True:  # drain bursts (chords) without sleeping
                t, msg, name = q.get_nowait()
                rec.feed(t, msg, name)
        except queue.Empty:
            pass
        if rec.tick(time.monotonic()) and backup:
            backup.request()
    rec.close()
    for p in ports.values():
        p.close()
    if backup:
        backup.stop()
    log("stopped")


def cmd_devices(_: argparse.Namespace) -> None:
    names = mido.get_input_names()
    print("\n".join(names) if names else "No MIDI inputs found.")


# ---------------------------------------------------------------- stats

def load_index() -> list[dict]:
    p = HOME / INDEX
    if not p.exists():
        return []
    return [json.loads(line) for line in p.read_text().splitlines() if line.strip()]


def fmt(sec: float) -> str:
    if sec < 60:
        return f"{sec:.0f}s"
    h, m = divmod(round(sec / 60), 60)
    return f"{h}h {m:02d}m" if h else f"{m}m"


def summarize(rows: list[dict], days: int) -> tuple[list[tuple[dt.date, float, int, int]], int]:
    """Per-day (date, seconds played, sessions, notes) for the last `days` days, plus the current streak."""
    by_day: dict[str, list[dict]] = {}
    for r in rows:
        by_day.setdefault(r["start"][:10], []).append(r)
    today = dt.date.today()
    out = []
    for i in range(days - 1, -1, -1):
        d = today - dt.timedelta(days=i)
        rs = by_day.get(d.isoformat(), [])
        out.append((d, sum(r["duration_s"] for r in rs), len(rs), sum(r["notes"] for r in rs)))
    streak = 0
    if today.isoformat() not in by_day:  # haven't played yet today: streak still counts from yesterday
        today -= dt.timedelta(days=1)
    while (today - dt.timedelta(days=streak)).isoformat() in by_day:
        streak += 1
    return out, streak


def cmd_stats(a: argparse.Namespace) -> None:
    rows = load_index()
    if not rows:
        print("No recordings yet.")
        return
    days, streak = summarize(rows, a.days)
    print(f"{'day':<12}{'played':>9}{'sessions':>10}{'notes':>9}")
    for d, sec, n, notes in days:
        print(f"{d.isoformat():<12}{fmt(sec):>9}{n:>10}{notes:>9}  {'█' * round(sec / 300)}")  # block = 5 min
    total = sum(r["duration_s"] for r in rows)
    print(f"\nAll time: {fmt(total)} over {len(rows)} sessions, "
          f"{sum(r['notes'] for r in rows):,} notes. Current streak: {streak} day(s).")


# ---------------------------------------------------------------- sharing

def cut(mid: mido.MidiFile, start: float, end: float) -> mido.MidiFile:
    """The part of one of our recordings between two times (seconds), without its title (which has the date)."""
    lo, hi = round(start * TICKS_PER_SEC), round(end * TICKS_PER_SEC)
    state: dict[tuple, mido.Message] = {}  # pedal, instrument, etc. already set when the clip starts
    events: list[tuple[int, mido.Message]] = []
    held: list[tuple[int, int]] = []  # a list: a key can be struck again before its first release arrives
    t = 0
    for msg in mido.merge_tracks(mid.tracks):
        t += msg.time
        if msg.is_meta or t >= hi:
            continue
        is_note = msg.type in ("note_on", "note_off")
        if t < lo:
            if not is_note and msg.type != "polytouch":
                state[(msg.type, msg.channel, getattr(msg, "control", None))] = msg
            continue
        if is_note:
            key = (msg.channel, msg.note)
            if msg.type == "note_on" and msg.velocity > 0:
                held.append(key)
            elif key in held:
                held.remove(key)
            else:
                continue  # its note started before the clip
        events.append((t - lo, msg))
    last = min(hi, t) - lo
    events = [(0, m) for m in state.values()] + events
    events += [(last, mido.Message("note_off", channel=ch, note=n, velocity=0)) for ch, n in sorted(held)]
    out = mido.MidiFile(ticks_per_beat=TICKS_PER_BEAT)
    tr = mido.MidiTrack([mido.MetaMessage("set_tempo", tempo=TEMPO, time=0)])
    out.tracks.append(tr)
    prev = 0
    for at, msg in events:
        tr.append(msg.copy(time=at - prev))
        prev = at
    return out


def pack(path: Path, start: float, end: float) -> str:
    """A clip as link-safe text. docs/index.html unpacks it; "1" is the format version."""
    buf = io.BytesIO()
    cut(mido.MidiFile(path), start, end).save(file=buf)
    return "1." + base64.urlsafe_b64encode(zlib.compress(buf.getvalue(), 9)).decode().rstrip("=")


def gist_api(method: str, path: str, body: dict | None = None) -> dict:
    """Calls GitHub as the user logged in to `gh`. launchd has a bare PATH, so look where gh is usually installed."""
    gh = shutil.which("gh", path=os.pathsep.join([os.environ.get("PATH", ""), "/opt/homebrew/bin", "/usr/local/bin"]))
    if not gh:
        raise OSError("the GitHub command line tool (gh) isn't installed")
    out = subprocess.run([gh, "api", "-X", method, path, *(["--input", "-"] if body else [])], check=True, text=True,
                         capture_output=True, timeout=30, input=json.dumps(body) if body else "").stdout
    return json.loads(out) if out.strip() else {}


class Shares:
    """Shared clips, each in a secret (unlisted) gist, so links are short. Remembers them, to reuse and delete."""

    def __init__(self, folder: Path):
        self.folder, self.lock = folder, threading.Lock()

    def load(self) -> dict[str, str]:  # "file|from|to" -> gist id
        p = self.folder / SHARES
        return json.loads(p.read_text()) if p.exists() else {}

    def write(self, shares: dict[str, str]) -> None:
        tmp = self.folder / (SHARES + ".tmp")
        tmp.write_text(json.dumps(shares, indent=1) + "\n")
        tmp.replace(self.folder / SHARES)

    def create(self, name: str, start: float, end: float) -> dict:
        key, clip = f"{name}|{start:g}|{end:g}", pack(self.folder / name, start, end)
        with self.lock:
            shares = self.load()
            if key not in shares:
                try:
                    shares[key] = gist_api("POST", "gists", {
                        "description": "Jamcorder clip", "public": False,
                        "files": {"jamcorder-clip.txt": {"content": clip}}})["id"]
                except (subprocess.SubprocessError, OSError, ValueError, KeyError) as e:
                    why = (getattr(e, "stderr", None) or str(e)).strip()
                    return {"link": PLAYER_URL + "#" + clip,  # still works: the whole clip is in the link
                            "note": f"This is a long link, because a short one couldn't be made: {why}"}
                self.write(shares)
            gist = shares[key]
        return {"link": PLAYER_URL + "#g." + base64.urlsafe_b64encode(bytes.fromhex(gist)).decode().rstrip("="),
                "id": gist}

    def delete(self, gist: str) -> None:
        with self.lock:
            shares = self.load()
            if gist not in shares.values():
                raise KeyError(gist)
            try:
                gist_api("DELETE", f"gists/{gist}")
            except subprocess.CalledProcessError as e:
                if "404" not in (e.stderr or ""):  # 404: already deleted on GitHub
                    raise
            self.write({k: v for k, v in shares.items() if v != gist})


# ---------------------------------------------------------------- web UI

PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>Jamcorder</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<script src="https://cdn.jsdelivr.net/combine/npm/tone@14.7.58,npm/@magenta/music@1.23.1/es6/core.js,npm/focus-visible@5"></script>
<script>
// The player ignores the sustain pedal: hold each note until the pedal comes up. Must run before html-midi-player loads.
const core0 = window.core;
window.core = {{...core0, urlToNoteSequence: async url => core0.sequences.applySustainControlChanges(await core0.urlToNoteSequence(url))}};
</script>
<script src="https://cdn.jsdelivr.net/npm/html-midi-player@1.5.0"></script>
<style>body{{font:15px -apple-system,system-ui,sans-serif;max-width:900px;margin:2em auto;padding:0 1em;color:#222}}
h2{{margin-top:2em;border-bottom:1px solid #ddd}}.s{{margin:1em 0}}.m{{color:#666;font-size:13px}}
midi-player{{width:100%}}midi-visualizer{{max-height:160px;overflow:auto;background:#fafafa}}
input{{width:100%;box-sizing:border-box;padding:.5em;font-size:15px}}.k{{display:flex;gap:2em;margin:1em 0}}.k div b{{display:block;font-size:24px}}.c{{display:flex;align-items:flex-end;gap:4px;height:110px;margin:1em 0 .3em}}.c div{{flex:1;background:#4a7bd0;border-radius:3px 3px 0 0;min-height:2px}}.cl{{display:flex;gap:4px;font-size:11px;color:#888}}.cl span{{flex:1;text-align:center}}.share input{{width:5em}}.share .u{{width:100%;margin:.5em 0}}</style></head><body>
<h1>🎹 Jamcorder</h1><div id="top"><p class="m">{summary}</p>{stats}</div>
<input id="filter" placeholder="filter by date, e.g. 2026-12" oninput="applyFilter()">
<div id="list">{body}</div>
<script>
function applyFilter() {{
  const v = document.getElementById('filter').value;
  for (const e of document.querySelectorAll('.s')) e.style.display = e.dataset.k.includes(v) ? '' : 'none';
}}
// Live updates: when the library changes, add what's new and leave the rest alone, so playback isn't interrupted.
let version = '{version}', busy = false;
const key = e => e.dataset.f || e.textContent;
async function update() {{
  if (busy) return;
  busy = true;
  try {{
    const r = await fetch('/version'), v = await r.text();
    if (!r.ok || v === version) return;
    const page = await fetch('/');
    if (!page.ok) return;
    const doc = new DOMParser().parseFromString(await page.text(), 'text/html');
    document.getElementById('top').innerHTML = doc.getElementById('top').innerHTML;
    const list = document.getElementById('list'), fresh = [...doc.getElementById('list').children];
    const keys = new Set(fresh.map(key));
    for (const e of [...list.children]) if (!keys.has(key(e))) e.remove();
    let at = list.firstElementChild;
    for (const e of fresh) {{
      if (at && key(at) === key(e)) at = at.nextElementSibling;
      else {{
        const n = list.insertBefore(document.importNode(e, true), at), player = n.querySelector('midi-player');
        // The player looked for its piano roll before it was on the page: set it again to link them.
        if (player) player.setAttribute('visualizer', player.getAttribute('visualizer'));
      }}
    }}
    applyFilter();
    version = v;
  }} catch (e) {{  // Jamcorder is restarting: try again next time
  }} finally {{ busy = false; }}
}}
setInterval(update, 3000);
document.addEventListener('visibilitychange', () => {{ if (!document.hidden) update(); }});
// Share panel: pick from/to, then Get link uploads just that part and shows a link to it
function share(b) {{
  const p = b.closest('.s').querySelector('.share');
  p.hidden = !p.hidden;
}}
function showLink(p, link, id, note) {{
  p.querySelector('.u').value = link;
  p.querySelector('.got').hidden = !link;
  p.querySelector('.del').hidden = !id;
  p.querySelector('.del').dataset.id = id || '';
  p.querySelector('.n').textContent = note || '';
}}
function callShare(method, body) {{
  return fetch('/share', {{method, headers: {{'X-Jamcorder': '1'}}, body: JSON.stringify(body)}});
}}
async function getLink(b) {{
  const s = b.closest('.s'), p = s.querySelector('.share'), [from, to] = p.querySelectorAll('input[type=number]');
  showLink(p, '', '', 'Making link…');
  from.disabled = to.disabled = b.disabled = true;
  try {{
    const r = await callShare('POST', {{file: s.dataset.f, from: +from.value, to: +to.value}});
    if (!r.ok) throw new Error(await r.text());
    const d = await r.json();
    showLink(p, d.link, d.id, d.note);
  }} catch (e) {{ showLink(p, '', '', e.message); }}
  from.disabled = to.disabled = b.disabled = false;
}}
async function deleteLink(b) {{
  const p = b.closest('.share');
  if (!confirm('Delete this link? Anyone who has it will no longer be able to play the clip.')) return;
  const r = await callShare('DELETE', {{id: b.dataset.id}});
  if (r.ok) showLink(p, '', '', 'Link deleted. It can take a few minutes to stop working everywhere.');
  else p.querySelector('.n').textContent = await r.text();
}}
async function copyLink(b) {{
  const u = b.closest('.share').querySelector('.u');
  if (!u.value) return;
  u.select();
  try {{ await navigator.clipboard.writeText(u.value); }} catch (e) {{ document.execCommand('copy'); }}
  b.textContent = 'Copied'; setTimeout(() => b.textContent = 'Copy link', 1500);
}}
</script></body></html>"""


def version() -> str:
    """Changes whenever the page would: a recording was added, or a new day started."""
    p = HOME / INDEX
    return f"{p.stat().st_mtime_ns if p.exists() else 0}-{dt.date.today()}"


def render() -> str:
    seen = version()  # read before the index, so a recording saved meanwhile is picked up by the next check
    rows = sorted(load_index(), key=lambda r: r["start"], reverse=True)
    body, day = [], None
    for i, r in zip(range(len(rows), 0, -1), rows):  # oldest is 1, so ids stay put as recordings are added
        if r["start"][:10] != day:
            day = r["start"][:10]
            body.append(f"<h2>{dt.date.fromisoformat(day):%A %d %B %Y}</h2>")
        src = "/files/" + urllib.parse.quote(r["file"])
        body.append(
            f'<div class="s" data-k="{html.escape(r["start"])}" data-f="{html.escape(r["file"])}"><b>{r["start"][11:16]}</b> '
            f'<span class="m">{fmt(r["duration_s"])} · {r["notes"]} notes · '
            f'<a href="{src}" download>download .mid</a></span> '
            f'<button onclick="share(this)">Share</button>'
            f'<div class="share m" hidden>from <input type="number" min="0" step="any" value="0" oninput="showLink(this.parentNode)"> '
            f'to <input type="number" min="0" step="any" value="{r["duration_s"]}" oninput="showLink(this.parentNode)"> seconds '
            f'<button onclick="getLink(this)">Get link</button>'
            f'<div class="got" hidden><input class="u" readonly aria-label="link"><button onclick="copyLink(this)">Copy link</button> '
            f'<button class="del" onclick="deleteLink(this)">Delete link</button></div> <span class="n"></span></div>'
            f'<midi-player src="{src}" sound-font visualizer="#v{i}"></midi-player>'
            f'<midi-visualizer type="piano-roll" id="v{i}" src="{src}"></midi-visualizer></div>')
    total = sum(r["duration_s"] for r in rows)
    summary = f"{len(rows)} recordings · {fmt(total)} played in total" if rows else "No recordings yet — go play!"
    days, streak = summarize(rows, 14)
    week = sum(sec for _, sec, _, _ in days[-7:])
    top = max([sec for _, sec, _, _ in days] + [60])
    bars = "".join(f'<div title="{d:%a %d %b}: {fmt(sec)}" style="height:{100 * sec / top:.0f}%"></div>'
                   for d, sec, _, _ in days)
    labels = "".join(f"<span>{d:%a}</span>" for d, *_ in days)
    stats = (f'<div class="k"><div><b>{fmt(days[-1][1])}</b>today</div><div><b>{fmt(week)}</b>last 7 days</div>'
             f'<div><b>{streak}</b>day streak</div></div>'
             f'<div class="c">{bars}</div><div class="cl">{labels}</div>')
    return PAGE.format(version=seen, summary=summary, stats=stats, body="\n".join(body))


SHARED = Shares(HOME)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kw):
        super().__init__(*args, directory=str(HOME), **kw)

    def do_GET(self) -> None:
        if self.path in ("/", "/index.html"):
            self.send(200, render(), "text/html")
        elif self.path == "/version":
            self.send(200, version())
        elif self.path.startswith("/files/") and self.path.endswith(".mid"):
            self.path = self.path[len("/files"):]
            super().do_GET()
        else:
            self.send_error(404)

    def do_POST(self) -> None:
        self.change_share()

    def do_DELETE(self) -> None:
        self.change_share()

    def change_share(self) -> None:
        # Only our own page may share or delete: other sites can't send this header, or use another name for this Mac.
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        local = self.server.server_address[0] != "127.0.0.1" or host in ("localhost", "127.0.0.1")
        if self.path != "/share" or not local or self.headers.get("X-Jamcorder") != "1":
            return self.send(403, "Not allowed.")
        try:
            q = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 10_000)))
            if self.command == "DELETE":
                SHARED.delete(str(q["id"]))
                return self.send(200, "Deleted.")
            name, start, end = str(q["file"]), float(q["from"]), float(q["to"])
            if not 0 <= start < end < float("inf"):
                return self.send(400, "Pick a start time before the end time.")
            if name not in {r["file"] for r in load_index()} or not (HOME / name).is_file():
                return self.send(404, "That recording is missing.")
            self.send(200, json.dumps(SHARED.create(name, start, end)), "application/json")
        except (KeyError, TypeError, ValueError):
            self.send(400, "That didn't work. Refresh the page and try again.")
        except (subprocess.SubprocessError, OSError) as e:
            self.send(502, f"GitHub didn't respond as expected: {(getattr(e, 'stderr', None) or str(e)).strip()}")

    def send(self, status: int, text: str, kind: str = "text/plain") -> None:
        data = text.encode()
        self.send_response(status)
        self.send_header("Content-Type", f"{kind}; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_: object) -> None:
        pass


def cmd_app(a: argparse.Namespace) -> None:
    """Runs until stdin closes, so it always stops with the app that started it (even if that crashes), after saving."""
    def serve() -> None:
        try:
            cmd_serve(a)
        except OSError as e:  # e.g. the port is taken: recording matters more than the page
            log(f"! the recordings page could not start: {e}")

    def stop_with_parent() -> None:
        while sys.stdin.buffer.read(4096):
            pass
        os.kill(os.getpid(), signal.SIGTERM)
    threading.Thread(target=serve, daemon=True).start()
    threading.Thread(target=stop_with_parent, daemon=True).start()
    cmd_record(a)


def cmd_serve(a: argparse.Namespace) -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    print(f"Jamcorder library at http://{'localhost' if a.host == '127.0.0.1' else a.host}:{a.port}")
    srv.serve_forever()


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    both = sub.add_parser("app", help="recorder and web page together, until stdin closes")
    r = sub.add_parser("record", help="always-on recorder")
    w = sub.add_parser("serve", help="web page to browse and play recordings")
    for x in (both, r):
        x.add_argument("--device", help="only record inputs whose name contains this (default: all keyboards)")
        x.add_argument("--idle", type=float, default=10.0, help="seconds of silence that end a session")
        x.add_argument("--min-notes", type=int, default=3, help="discard sessions with fewer notes")
    for x in (both, w):
        x.add_argument("--port", type=int, default=8765)
        x.add_argument("--host", default="127.0.0.1", help="use 0.0.0.0 to open it from your phone on the same Wi-Fi")
    sub.add_parser("devices", help="list MIDI inputs")
    s = sub.add_parser("stats", help="practice time per day")
    s.add_argument("--days", type=int, default=14)
    a = p.parse_args()
    {"app": cmd_app, "record": cmd_record, "devices": cmd_devices, "stats": cmd_stats, "serve": cmd_serve}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
