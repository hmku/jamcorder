"""Simulates a practice session with fake timestamps and checks the saved file."""
import base64
import io
import json
import subprocess
import tempfile
import time
import zlib
from pathlib import Path

import mido

from jamcorder import PLAYER_URL, TICKS_PER_SEC, Backup, Recorder, share_link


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
    assert abs(mid.length - 4.0) < 0.05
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


def test_share_link_holds_just_the_chosen_part():
    r = Recorder(Path(tempfile.mkdtemp()), idle=10, min_notes=3)
    r.feed(0, on(60)); r.feed(0.5, ped(127)); r.feed(1.5, off(60))
    r.feed(2, on(62)); r.feed(2.5, off(62))
    r.feed(3, on(64)); r.feed(5, off(64))             # still held where the clip ends
    r.feed(6, on(65)); r.feed(6.5, off(65)); r.feed(7, ped(0))
    path = r.tick(20)

    def unpack(link):
        head, data = link.split("#1.")
        assert head == PLAYER_URL
        return mido.MidiFile(file=io.BytesIO(zlib.decompress(base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)))))

    clip, t, got = unpack(share_link(path, 1, 4)), 0.0, []
    for m in clip:
        t += m.time
        if not m.is_meta:
            got.append((round(t, 2), m.type, getattr(m, "note", getattr(m, "value", None))))
    assert got == [(0, "control_change", 127), (1, "note_on", 62), (1.5, "note_off", 62),
                   (2, "note_on", 64), (3, "note_off", 64)]
    assert not any(m.type == "track_name" for m in clip)   # no date in shared clips
    whole = [m.note for m in unpack(share_link(path, 0, 99)) if m.type == "note_on"]
    assert whole == [60, 62, 64, 65]


def test_share_link_keeps_a_note_struck_again_before_its_release():
    r = Recorder(Path(tempfile.mkdtemp()), idle=10, min_notes=2)
    r.feed(0, on(57)); r.feed(1, on(57)); r.feed(1.5, off(57)); r.feed(2, off(57))
    data = share_link(r.tick(20), 0, 99).split("#1.")[1]
    clip = mido.MidiFile(file=io.BytesIO(zlib.decompress(base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)))))
    assert [m.type for m in clip if not m.is_meta] == ["note_on", "note_on", "note_off", "note_off"]
