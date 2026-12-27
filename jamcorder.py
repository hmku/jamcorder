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
import functools
import io
import json
import os
import queue
import re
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

CODE = Path(__file__).resolve().parent


def recordings_folder() -> Path:
    """Where recordings go: ~/jamcorder-recordings, unless install.sh was given another folder (it leaves a note of it)."""
    try:
        chosen = (CODE / "recordings").read_text().strip()
    except OSError:
        chosen = ""
    return Path(os.environ.get("JAMCORDER_DIR") or chosen or Path.home() / "jamcorder-recordings")


HOME = recordings_folder()
INDEX_LOCK = threading.Lock()  # held to change the index: recordings are added and deleted on different threads
INDEX = "sessions.jsonl"
SHARES = "shares.json"
PLAYER_URL = "https://jamcorder.harrisonku.com/"  # docs/index.html, plays shared clips (also at hmku.github.io/jamcorder)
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
            # A chord still held or pedalled keeps ringing: leave it time to fade before the file releases it.
            return self.close(end_t=s.last_t + min(quiet, 15.0 if sounding else 1.0))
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
        with INDEX_LOCK, open(self.out_dir / INDEX, "a") as f:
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
    rec = LIVE["recorder"] = Recorder(HOME, idle=a.idle, min_notes=a.min_notes)
    backup = Backup(HOME) if (HOME / ".git").exists() else None
    if backup:
        LIVE["backup"] = backup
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
        LIVE["recording"] = rec.session is not None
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
        if r.get("from"):  # a cleaned-up copy isn't more playing
            continue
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

PAGES = {"/": ("docs/library.html", "text/html"), "/library.js": ("docs/library.js", "text/javascript"),
         "/piano.js": ("docs/piano.js", "text/javascript"), "/clip.js": ("docs/clip.js", "text/javascript"),
         "/style.css": ("docs/style.css", "text/css"), "/live.js": ("docs/live.js", "text/javascript"),
         "/sheet.js": ("docs/sheet.js", "text/javascript"), "/midi.js": ("docs/midi.js", "text/javascript"),
         "/recorder.js": ("docs/recorder.js", "text/javascript"), "/fix.js": ("docs/fix.js", "text/javascript")}
SHARED = Shares(HOME)
LIVE: dict = {"recording": False, "backup": None, "recorder": None}


def version() -> str:
    """Changes whenever the page would: a recording was added, or a new day started."""
    p = HOME / INDEX
    return f"{p.stat().st_mtime_ns if p.exists() else 0}-{dt.date.today()}"


def recordings() -> dict:
    seen = version()  # read before the index, so a recording saved meanwhile is picked up by the next check
    rows = sorted(load_index(), key=lambda r: (r["start"], r["file"]), reverse=True)
    return {"version": seen, "rows": rows, "web": web_page()}


def live(seen: int) -> dict:
    """The recording being made now: notes and pedal from event number `seen` on, with times in seconds."""
    s = LIVE["recorder"].session if LIVE["recorder"] else None
    if s is None:
        return {"id": None}
    events = s.events[seen:]  # the recorder only ever adds to this list, so reading it from here is safe
    out = []
    for t, m in events:
        if m.type in ("note_on", "note_off"):
            out.append([round(t - s.start_t, 3), m.note, m.velocity if m.type == "note_on" else 0])
        elif m.type == "control_change" and m.control == 64:
            out.append([round(t - s.start_t, 3), "pedal", m.value])
    return {"id": s.start_wall.isoformat(), "now": round(time.monotonic() - s.start_t, 3),
            "next": seen + len(events), "events": out}


def write_index(rows: list[dict]) -> None:
    """Replaces the index in one step. Hold INDEX_LOCK from before reading the rows."""
    tmp = HOME / (INDEX + ".tmp")
    tmp.write_text("".join(json.dumps(r) + "\n" for r in rows))
    tmp.replace(HOME / INDEX)


def mark_recording(name: str, marks: dict) -> None:
    """Stars a recording ("star": true or false) or sets its note ("note": text, or "" for none)."""
    new = {}
    if "star" in marks:
        new["star"] = marks["star"] is True
    if "note" in marks:
        new["note"] = " ".join(str(marks["note"]).split())[:300]
    with INDEX_LOCK:
        rows = load_index()
        row = next((r for r in rows if r["file"] == name), None)
        if row is None or not new:
            raise KeyError(name)
        row.update(new)
        for k in new:
            if not row[k]:
                del row[k]
        write_index(rows)
    if LIVE["backup"]:
        LIVE["backup"].request()


def save_copy(name: str, midi: bytes) -> str:
    """Keeps a cleaned-up copy of a recording next to it, and lists it. The original isn't touched."""
    row = next((r for r in load_index() if r["file"] == name), None)
    if row is None:
        raise KeyError(name)
    try:
        notes = sum(m.type == "note_on" and m.velocity > 0 for m in mido.MidiFile(file=io.BytesIO(midi)))
    except (EOFError, OSError, IndexError, KeyError) as e:
        raise ValueError("not a MIDI file") from e
    with INDEX_LOCK:
        stem, n = (HOME / name).with_suffix(""), 1
        while (path := stem.with_name(f"{stem.name}-clean{n if n > 1 else ''}.mid")).exists():
            n += 1
        tmp = path.with_suffix(".mid.tmp")
        tmp.write_bytes(midi)
        tmp.replace(path)
        copy = {k: v for k, v in row.items() if k != "star"} | {"file": str(path.relative_to(HOME)), "notes": notes, "from": name}
        write_index([*load_index(), copy])
    log(f"✎ cleaned up copy {path.name}")
    if LIVE["backup"]:
        LIVE["backup"].request()
    return copy["file"]


def delete_recording(name: str) -> None:
    """Removes a recording and the links to it. A backup's git history still has it."""
    if name not in {r["file"] for r in load_index()}:
        raise KeyError(name)
    for key, gist in SHARED.load().items():
        if key.split("|")[0] == name:
            SHARED.delete(gist)
    with INDEX_LOCK:
        write_index([r for r in load_index() if r["file"] != name])
    (HOME / name).unlink(missing_ok=True)
    log(f"✕ deleted {name}")
    if LIVE["backup"]:
        LIVE["backup"].request()


@functools.lru_cache(maxsize=None)
def web_page() -> str | None:
    """Where these recordings play from anywhere, if they're backed up to GitHub (and that repo is public)."""
    try:
        origin = subprocess.run(["git", "-C", str(HOME), "config", "--get", "remote.origin.url"], timeout=10,
                                capture_output=True, text=True).stdout.strip()
    except (subprocess.SubprocessError, OSError):
        return None
    m = re.search(r"github\.com[:/]([\w-]+)/jamcorder-recordings(\.git)?$", origin)
    return f"{PLAYER_URL}{m[1]}" if m else None


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kw):
        super().__init__(*args, directory=str(HOME), **kw)

    def allowed(self) -> bool:
        """Only this Mac, by its own name so other websites can't reach in, unless --host opened it up to the Wi-Fi."""
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        return self.server.server_address[0] != "127.0.0.1" or host in ("localhost", "127.0.0.1")

    def do_GET(self) -> None:
        url = urllib.parse.urlsplit(self.path)
        path, ask = url.path, dict(urllib.parse.parse_qsl(url.query))
        if not self.allowed():
            self.send(403, "Not allowed.")
        elif path in PAGES:
            name, kind = PAGES[path]
            self.send(200, (CODE / name).read_text(encoding="utf-8"), kind)
        elif path == "/status":
            self.send(200, json.dumps({"version": version(), "recording": LIVE["recording"]}), "application/json")
        elif path == "/live":
            seen = ask.get("from", "0")
            self.send(200, json.dumps(live(int(seen) if seen.isdecimal() else 0)), "application/json")
        elif path == "/recordings":
            self.send(200, json.dumps(recordings()), "application/json")
        elif path.startswith("/files/") and path.endswith(".mid"):
            self.path = path[len("/files"):]
            super().do_GET()
        else:
            self.send_error(404)

    def do_HEAD(self) -> None:
        self.send_error(405)

    def do_POST(self) -> None:
        self.change()

    def do_DELETE(self) -> None:
        self.change()

    def change(self) -> None:
        # Other websites can't send this header, so they can't share or delete on your behalf.
        if self.path not in ("/share", "/recordings", "/copies") or not self.allowed() or self.headers.get("X-Jamcorder") != "1":
            return self.send(403, "Not allowed.")
        try:
            most = 20_000_000 if self.path == "/copies" else 10_000
            q = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), most)))
            if self.path == "/copies":
                if self.command != "POST":
                    return self.send(405, "Not allowed.")
                return self.send(200, save_copy(str(q["file"]), base64.b64decode(q["midi"], validate=True)))
            if self.path == "/recordings":
                if self.command == "POST":
                    mark_recording(str(q["file"]), q)
                    return self.send(200, "Saved.")
                delete_recording(str(q["file"]))
                return self.send(200, "Deleted.")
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

    def send(self, status: int, text: str, kind: str = "text/plain", more: dict[str, str] | None = None) -> None:
        data = text.encode()
        self.send_response(status)
        self.send_header("Content-Type", f"{kind}; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (more or {}).items():
            self.send_header(k, v)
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
        x.add_argument("--host", default="127.0.0.1", help="use 0.0.0.0 to let other devices on this Wi-Fi open it")
    sub.add_parser("devices", help="list MIDI inputs")
    s = sub.add_parser("stats", help="practice time per day")
    s.add_argument("--days", type=int, default=14)
    a = p.parse_args()
    {"app": cmd_app, "record": cmd_record, "devices": cmd_devices, "stats": cmd_stats, "serve": cmd_serve}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
