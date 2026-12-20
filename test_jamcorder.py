"""Simulates a practice session with fake timestamps and checks the saved file."""
import base64
import io
import json
import math
import os
import random
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zlib
from pathlib import Path

import mido
import pytest

import jamcorder
import sheet
from jamcorder import PLAYER_URL, TICKS_PER_SEC, Backup, Recorder, Shares, pack


def on(n, v=80):
    return mido.Message("note_on", note=n, velocity=v)


def off(n):
    return mido.Message("note_off", note=n)


def ped(v):
    return mido.Message("control_change", control=64, value=v)


def test_session_lifecycle():
    d = Path(tempfile.mkdtemp())
    r = Recorder(d, idle=10, min_notes=3)
    r.feed(0.0, ped(127))                 # pedal down before playing: not a session yet...
    assert r.session is None
    r.feed(1.0, mido.Message("clock"))    # clock messages ignored
    for i, n in enumerate([60, 64, 67]):
        r.feed(2.0 + i * 0.5, on(n))
        r.feed(2.4 + i * 0.5, off(n))
    assert r.session and r.session.sustain          # ...but its state is replayed at session start
    assert r.tick(20.0) is None                     # pedal still down -> keep recording
    r.feed(20.5, ped(0))
    assert r.tick(25.0) is None                     # only 4.5 s quiet
    path = r.tick(31.0)
    assert path and path.exists()
    mid = mido.MidiFile(path)
    notes = [m for m in mid if m.type == "note_on" and m.velocity > 0]
    assert len(notes) == 3
    # mido's iteration yields seconds: first note at t=0, last off at 3.4 s relative to start
    times, t = [], 0.0
    for m in mid:
        t += m.time
        times.append((round(t, 3), m.type))
    assert (0.0, "note_on") in times and (1.0, "note_on") in times
    entry = json.loads((d / "sessions.jsonl").read_text())
    assert entry["notes"] == 3 and entry["file"].endswith(".mid")


def test_short_noodle_discarded_and_stuck_note_flushed():
    d = Path(tempfile.mkdtemp())
    r = Recorder(d, idle=10, max_hold=60, min_notes=3)
    r.feed(0, on(60)); r.feed(0.1, off(60))
    assert r.tick(15) is None and r.session is None   # 1 note < min_notes -> discarded
    for i in range(4):
        r.feed(100 + i, on(50 + i))                   # never released (missed note_offs)
    assert r.tick(120) is None                        # notes held -> wait
    p = r.tick(170)                                   # but give up after max_hold
    mid = mido.MidiFile(p)
    offs = [m for m in mid if m.type == "note_off"]
    assert len(offs) == 4                             # hanging notes closed in the file
    assert abs(mid.length - 18.0) < 0.05              # 15 s after the last one, so they can fade
    assert TICKS_PER_SEC == 960


def test_backup_retries_then_pushes_each_recording():
    d = Path(tempfile.mkdtemp())
    repo, remote = d / "recordings", d / "remote.git"

    def git(*args):
        return subprocess.run(["git", *map(str, args)], check=True, capture_output=True, text=True).stdout

    def wait_for(n):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if remote.exists() and git("-C", remote, "for-each-ref") \
                    and git("-C", remote, "rev-list", "--count", "main").strip() == str(n):
                return
            time.sleep(0.05)
        raise AssertionError(f"remote never reached {n} commits")

    git("init", "-q", "-b", "main", repo)
    git("-C", repo, "config", "user.name", "Test")
    git("-C", repo, "config", "user.email", "test@example.com")
    git("-C", repo, "remote", "add", "origin", remote)
    (repo / "a.mid").write_text("a")
    b = Backup(repo, retry=0.1)
    assert b.sync() is False                          # remote unreachable: kept locally
    b.start()
    git("init", "-q", "--bare", remote)               # remote comes back: retried without a request
    wait_for(1)
    (repo / "b.mid").write_text("b")
    b.request()
    wait_for(2)
    b.stop()
    assert not b.is_alive()


def test_clip_holds_just_the_chosen_part():
    r = Recorder(Path(tempfile.mkdtemp()), idle=10, min_notes=3)
    r.feed(0, on(60)); r.feed(0.5, ped(127)); r.feed(1.5, off(60))
    r.feed(2, on(62)); r.feed(2.5, off(62))
    r.feed(3, on(64)); r.feed(5, off(64))             # still held where the clip ends
    r.feed(6, on(65)); r.feed(6.5, off(65)); r.feed(7, ped(0))
    path = r.tick(20)

    def unpack(text):
        version, data = text.split(".")
        assert version == "1"
        return mido.MidiFile(file=io.BytesIO(zlib.decompress(base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)))))

    clip, t, got = unpack(pack(path, 1, 4)), 0.0, []
    for m in clip:
        t += m.time
        if not m.is_meta:
            got.append((round(t, 2), m.type, getattr(m, "note", getattr(m, "value", None))))
    assert got == [(0, "control_change", 127), (1, "note_on", 62), (1.5, "note_off", 62),
                   (2, "note_on", 64), (3, "note_off", 64)]
    assert not any(m.type == "track_name" for m in clip)   # no date in shared clips
    whole = [m.note for m in unpack(pack(path, 0, 99)) if m.type == "note_on"]
    assert whole == [60, 62, 64, 65]


def test_clip_keeps_a_note_struck_again_before_its_release():
    r = Recorder(Path(tempfile.mkdtemp()), idle=10, min_notes=2)
    r.feed(0, on(57)); r.feed(1, on(57)); r.feed(1.5, off(57)); r.feed(2, off(57))
    data = pack(r.tick(20), 0, 99).split(".")[1]
    clip = mido.MidiFile(file=io.BytesIO(zlib.decompress(base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)))))
    assert [m.type for m in clip if not m.is_meta] == ["note_on", "note_on", "note_off", "note_off"]


def test_shares_are_reused_deleted_and_fall_back_to_a_long_link(monkeypatch):
    d = Path(tempfile.mkdtemp())
    r = Recorder(d, idle=10, min_notes=1)
    r.feed(0, on(60)); r.feed(1, off(60))
    name, calls = str(r.tick(20).relative_to(d)), []

    def github(method, path, body=None):
        calls.append((method, path))
        if body:
            assert body["public"] is False
        return {"id": "ab" * 16}
    monkeypatch.setattr("jamcorder.gist_api", github)
    s = Shares(d)
    got = s.create(name, 0, 2)
    assert got["link"] == PLAYER_URL + "#g." + base64.urlsafe_b64encode(b"\xab" * 16).decode().rstrip("=")
    assert Shares(d).create(name, 0, 2) == got and len(calls) == 1      # same clip: same link, even after a restart
    s.delete(got["id"])
    assert calls[-1] == ("DELETE", "gists/" + "ab" * 16) and s.load() == {}

    def offline(*_):
        raise OSError("offline")
    monkeypatch.setattr("jamcorder.gist_api", offline)
    got = s.create(name, 0, 2)
    assert got["link"].startswith(PLAYER_URL + "#1.") and "offline" in got["note"] and s.load() == {}


def test_app_serves_the_page_and_stops_when_its_parent_goes_away():
    pytest.importorskip("rtmidi")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    p = subprocess.Popen([sys.executable, "-u", Path(__file__).with_name("jamcorder.py"), "app", "--port", str(port),
                          "--device", "no such keyboard"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                         env={**os.environ, "JAMCORDER_DIR": tempfile.mkdtemp()})

    def get(path, **headers):
        try:
            r = urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=headers))
            return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, ""
    for _ in range(100):
        try:
            get("/")
            break
        except OSError:
            time.sleep(0.1)
    for path in ("/", "/library.js", "/live.js", "/clip.js", "/style.css"):
        assert get(path)[0] == 200
    empty = json.loads(get("/recordings")[1])
    assert empty["rows"] == [] and empty["web"] is None
    assert json.loads(get("/status")[1]) == {"version": empty["version"], "recording": False}
    assert get("/files/../jamcorder.py")[0] == get("/sessions.jsonl")[0] == 404
    assert get("/recordings", Host=f"evil.example:{port}")[0] == 403   # another website pointing its name at this Mac
    out, _ = p.communicate(timeout=10)                # closes stdin, as when the app quits or crashes
    assert p.returncode == 0 and "stopped" in out


def test_deleting_a_recording_removes_its_file_row_and_links(monkeypatch, tmp_path):
    rows = [{"file": f"2026/12/{n}.mid", "start": "2026-12-19T20:00:00", "duration_s": 3, "notes": 2} for n in "ab"]
    (tmp_path / "2026/12").mkdir(parents=True)
    for r in rows:
        (tmp_path / r["file"]).write_bytes(b"x")
    (tmp_path / jamcorder.INDEX).write_text("".join(json.dumps(r) + "\n" for r in rows))
    shares, calls = jamcorder.Shares(tmp_path), []
    shares.write({"2026/12/a.mid|0|3": "aa", "2026/12/b.mid|0|3": "bb"})
    monkeypatch.setattr(jamcorder, "HOME", tmp_path)
    monkeypatch.setattr(jamcorder, "SHARED", shares)
    monkeypatch.setattr(jamcorder, "gist_api", lambda method, path, body=None: calls.append((method, path)) or {})

    jamcorder.delete_recording("2026/12/a.mid")
    assert jamcorder.load_index() == rows[1:] and shares.load() == {"2026/12/b.mid|0|3": "bb"}
    assert calls == [("DELETE", "gists/aa")]
    assert not (tmp_path / rows[0]["file"]).exists() and (tmp_path / rows[1]["file"]).exists()
    for name in ("2026/12/a.mid", "../elsewhere.mid"):  # only what's in the index can be deleted
        with pytest.raises(KeyError):
            jamcorder.delete_recording(name)


def test_live_shows_the_recording_so_far(monkeypatch, tmp_path):
    r = Recorder(tmp_path, idle=10, min_notes=1)
    monkeypatch.setitem(jamcorder.LIVE, "recorder", r)
    assert jamcorder.live(0) == {"id": None}
    t = time.monotonic() - 1
    r.feed(t, on(60)); r.feed(t + .25, ped(127)); r.feed(t + .5, off(60))
    got = jamcorder.live(0)
    assert got["events"] == [[0, 60, 80], [.25, "pedal", 127], [.5, 60, 0]] and 1 <= got["now"] < 2
    r.feed(t + .75, on(62))
    assert jamcorder.live(got["next"])["events"] == [[.75, 62, 80]]     # only what's new
    r.tick(t + 100)
    assert jamcorder.live(0) == {"id": None}


def play(path, quarter, bars, beats):
    """A waltz or march: bass note on 1, chords on the other beats, eighth notes on top. `quarter(b)` is a beat's length."""
    r, t = Recorder(path, idle=10, min_notes=1), 0.0
    for b in range(bars * beats):
        length = quarter(b)
        left = [48 - 5 * (b // beats % 2)] if b % beats == 0 else [52, 55]
        for n in (*left, (72, 74, 76, 77, 79)[b % 5]):
            r.feed(t, on(n)); r.feed(t + length * .45, off(n))
        then = (71, 72, 67, 69)[b % 4]
        r.feed(t + length / 2, on(then)); r.feed(t + length * .95, off(then))
        t += length
    return r.close()


@pytest.mark.parametrize("beats", [3, 4])
def test_sheet_music_follows_a_drifting_tempo(tmp_path, beats):
    path = play(tmp_path, lambda b: .55 * (1 + .2 * math.sin(b / 9)) * (1 + .02 * (-1) ** b), 16, beats)
    xml, guess = sheet.make(path)
    assert guess["meter"] == f"{beats}/4" and guess["bars"] == 16 and guess["key"] == 0
    for bar in ET.fromstring(xml).iter("measure"):
        bass = [n for n in bar.iter("note") if n.findtext("staff") == "2" and n.find("pitch") is not None]
        assert int(bass[0].findtext("pitch/octave")) < 4 and bass[0].findtext("type") == "quarter"    # bass on beat 1


def test_every_bar_of_sheet_music_adds_up(tmp_path):
    """However wild the playing, each staff of each bar holds exactly its time, in lengths that exist."""
    for seed in range(40):
        rnd = random.Random(seed)
        r, t, events = Recorder(tmp_path, idle=10, min_notes=1), 0.0, []
        for _ in range(rnd.choice([1, 2, 3, 5, 60])):
            n = rnd.randint(30, 95)
            events += [(t, 1, on(n)), (t + rnd.uniform(.03, 3), 0, off(n))]
            t += rnd.choice([0, .02, .1, .13, .27, .3, .55, 1.5, rnd.uniform(0, 9)])
        for at, _, m in sorted(events, key=lambda e: e[:2]):
            r.feed(at, m)
        path = r.close()
        for fix in ({}, {"meter": "3/4", "shift": 2}, {"meter": "6/8", "shift": 1}, {"meter": "12/8"}, {"speed": 2}, {"speed": .5, "shift": 1}):
            xml, guess = sheet.make(path, **fix)
            for bar in ET.fromstring(xml).iter("measure"):
                if bar.find("attributes/time") is not None:
                    size = int(bar.findtext("attributes/time/beats")) * (12 if bar.findtext("attributes/time/beat-type") == "4" else 4)
                for staff in ("1", "2"):
                    notes = [n for n in bar.iter("note") if n.findtext("staff") == staff and n.find("chord") is None]
                    assert sum(int(n.findtext("duration")) for n in notes) == size, (seed, fix)


@pytest.mark.parametrize("eighth", [.18, .26])
def test_sheet_music_hears_six_eight(tmp_path, eighth):
    """Bass on 1 and 4 of six eighths, a chord after each, a melody note on every eighth: 6/8, fast or slow."""
    r, t, events = Recorder(tmp_path, idle=10, min_notes=1), 0.0, []
    for e in range(16 * 6):
        length = eighth * (1 + .15 * math.sin(e / 20))
        notes = [(72, 76, 74, 79, 77, 76)[e % 6]] + ([43] if e % 3 == 0 else [55, 60] if e % 3 == 1 else [])
        events += [(t, 1, on(n)) for n in notes] + [(t + length * .9, 0, off(n)) for n in notes]
        t += length
    for at, _, m in sorted(events, key=lambda e: e[:2]):
        r.feed(at, m)
    path = r.close()
    xml, guess = sheet.make(path)
    assert guess["meter"] == "6/8" and guess["bars"] == 16
    bars = list(ET.fromstring(xml).iter("measure"))
    assert bars[0].findtext("attributes/time/beats") == "6" and bars[0].findtext("attributes/time/beat-type") == "8"
    for bar in bars:
        bass = [n for n in bar.iter("note") if n.findtext("staff") == "2" and n.find("pitch") is not None]
        assert int(bass[0].findtext("pitch/octave")) < 4    # bass on beat 1
    xml, guess = sheet.make(path, meter="3/4")
    assert guess["meter"] == "3/4" and guess["bars"] == 16


def test_sheet_music_marks_sharps_flats_and_naturals(tmp_path):
    """In C: F sharp, then F natural in the same bar, then F sharp again in the next bar."""
    r, t = Recorder(tmp_path, idle=10, min_notes=1), 0.0
    for b in range(8):
        for n in (66, 65, 67, 64) if b % 2 else (60, 64, 67, 72):
            r.feed(t, on(n)); r.feed(t, on(48)); r.feed(t + .45, off(n)); r.feed(t + .45, off(48))
            t += .5
    xml, guess = sheet.make(r.close(), meter="4/4")
    assert guess["key"] == 0
    marks = [(n.findtext("pitch/step"), n.findtext("pitch/alter"), n.findtext("accidental"))
             for n in ET.fromstring(xml).iter("note") if n.findtext("staff") == "1" and n.find("pitch") is not None]
    assert [m for m in marks if m[0] == "F"] == [("F", "1", "sharp"), ("F", None, "natural")] * 4


def test_hands_follow_their_own_part_of_the_keyboard():
    """A left hand rolling up from the bass to middle C, just under a right-hand tune with chords that comes down to D:
    every note goes to the hand that played it. And a tune alone stays in the right hand."""
    rnd, notes, played, t = random.Random(4), [], {}, 0.0
    for bar in range(24):
        root = 36 + rnd.choice([0, 3, 5])
        for k, p in enumerate([root, root + 7, root + 12, root + 16, root + 19, root + 16, root + 12, root + 7]):  # up to C4
            n = sheet.Note(t + k * .25, t + k * .25 + .3, p, 60)
            notes.append(n); played[id(n)] = "L"
        for k in range(4):
            top = 69 + rnd.randint(0, 10)
            for p in ([top, top - 4, top - 7] if k % 2 == 0 else [top]):
                n = sheet.Note(t + k * .5 + .01, t + k * .5 + .45, p, 75)
                notes.append(n); played[id(n)] = "R"
        t += 2
    cs = sheet.chords(sorted(notes, key=lambda n: n.start))
    sheet.split_hands(cs)
    wrong = sum((n.pitch >= c.split) != (played[id(n)] == "R") for c in cs for n in c.notes)
    assert wrong == 0
    tune = [sheet.Note(i * .4, i * .4 + .35, p, 70) for i, p in enumerate([62, 64, 65, 67, 69, 67, 65, 64, 62])]
    cs = sheet.chords(tune)
    sheet.split_hands(cs)
    assert all(n.pitch >= c.split for c in cs for n in c.notes)
