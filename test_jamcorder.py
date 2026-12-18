"""Simulates a practice session with fake timestamps and checks the saved file."""
import json
import tempfile
from pathlib import Path

import mido

from jamcorder import TICKS_PER_SEC, Recorder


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
