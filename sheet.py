"""Turns a recording into simple piano sheet music (MusicXML).

People speed up and slow down, so the beat has to be guessed: of all the ways to lay beats over the notes, this picks
the one where the notes fall in simple places (on beats, halves, quarters, thirds), chords and bass notes land on
beats, and the tempo drifts gently. Then: where bars start, which hand plays what, the key, and writing it down.
"""
from __future__ import annotations

import bisect
import json
import math
import sys
from dataclasses import dataclass, field
from pathlib import Path
from xml.sax.saxutils import escape

import mido

Q = 12  # ticks per beat: divides into halves, quarters and thirds
LONGEST = 15 * 60  # seconds


@dataclass
class Note:
    start: float
    end: float  # when it stops sounding, so after the pedal if that held it
    pitch: int
    velocity: int


@dataclass
class Chord:
    """Notes struck together, give or take a moment."""
    time: float
    notes: list[Note]
    weight: float = 1.0  # how much it sounds like a beat
    at: int = 0  # ticks from the first beat
    split: int = 60  # pitches from here up are the right hand's


@dataclass
class Event:
    start: int
    end: int
    pitches: list[int] = field(default_factory=list)


def read(path: Path) -> list[Note]:
    notes, held, ringing, pedal, t = [], {}, [], False, 0.0
    for m in mido.MidiFile(path):
        t += m.time
        if m.type == "note_on" and m.velocity:
            key = (m.channel, m.note)
            for n in [held.pop(key, None), *[r for r in ringing if r.pitch == m.note]]:
                if n:
                    n.end = t
            ringing = [r for r in ringing if r.pitch != m.note]
            held[key] = Note(t, t, m.note, m.velocity)
            notes.append(held[key])
        elif m.type in ("note_on", "note_off"):
            n = held.pop((m.channel, m.note), None)
            if n:
                n.end = t
                if pedal:
                    ringing.append(n)
        elif m.type == "control_change" and m.control == 64:
            pedal = m.value >= 64
            if not pedal:
                for n in ringing:
                    n.end = t
                ringing = []
    for n in [*held.values(), *ringing]:
        n.end = t
    return notes


def chords(notes: list[Note]) -> list[Chord]:
    out: list[Chord] = []
    for n in sorted(notes, key=lambda n: n.start):
        if out and n.start - out[-1].notes[0].start < .09:
            out[-1].notes.append(n)
        else:
            out.append(Chord(n.start, [n]))
    loud = sum(n.velocity for n in notes) / len(notes)
    for i, c in enumerate(out):
        starts = sorted(n.start for n in c.notes)
        c.time = starts[len(starts) // 2]
        low = min(n.pitch for n in c.notes)
        near = [min(n.pitch for n in o.notes) for o in out[max(0, i - 8):i + 9] if o is not c and abs(o.time - c.time) < 1]
        bass = low < 58 and all(low <= p for p in near)
        c.weight = .5 + .2 * min(4, len(c.notes)) + (2 if bass else 0) + .5 * (max(n.velocity for n in c.notes) / loud - 1)
    return out


# ---------------------------------------------------------------- the beat

PERIODS = [.3 * 1.04 ** i for i in range(38)]  # seconds per beat: 200 down to 47 a minute
PLACES = [(0, 0), (1, 0), (1 / 2, 1), (1 / 4, 1.8), (3 / 4, 1.8), (1 / 3, 2.2), (2 / 3, 2.2)]  # in a beat, and how unlikely
THREES = [(0, 0), (1, 0), (1 / 3, 1), (2 / 3, 1), (1 / 6, 1.8), (1 / 2, 1.8), (5 / 6, 1.8)]  # a beat of three eighths (6/8)
BLUR = .035  # seconds a note is typically off


def find_beats(cs: list[Chord], places: list[tuple[float, float]] = PLACES) -> tuple[float, list[float]]:
    """How well beats fit, and their times. Dynamic programming: best[j][period] is the cheapest way to have a beat on chord j."""
    n, times = len(cs), [c.time for c in cs]
    if n < 2:
        return 0, [times[0], times[0] + .5]
    steps = range(-4, 5)
    prior = [.5 * (math.log(p / .58) / .45) ** 2 for p in PERIODS]
    change = {d: .5 * (d * math.log(1.04) / .06) ** 2 for d in steps}
    best: list[dict[int, tuple[float, tuple | None]]] = [{} for _ in cs]
    for i in range(min(n - 1, 8)):  # what comes before the first beat is a pickup
        for p in range(len(PERIODS)):
            best[i][p] = (1.5 * i + prior[p] - cs[i].weight, None)
    for i in range(n - 1):
        if not best[i]:
            continue
        for j in range(i + 1, n):
            gap = times[j] - times[i]
            if j > i + 1 and (gap > 4 * PERIODS[-1] or j > i + 14):  # 14: more notes than fit in a beat
                break
            # A long silence (nothing between) tells us nothing about the beat: start afresh after it.
            if gap > 4 * PERIODS[-1]:
                (cost, _), p = min((v, k) for k, v in best[i].items())
                for q in range(len(PERIODS)):
                    new = cost + 4 + change.get(q - p, 3)
                    if q not in best[j] or new < best[j][q][0]:
                        best[j][q] = (new, (i, p, max(1, round(gap / PERIODS[q]))))
                break
            for k in (1, 1.5, 2, 3, 4, 5, 6, 7, 8):  # 1.5 is one stretched beat, for coming back in half a beat off
                period = gap / k
                if period < PERIODS[0] * .98:
                    break
                if period > PERIODS[-1] * 1.02:
                    continue
                q = min(len(PERIODS) - 1, max(0, round(math.log(period / PERIODS[0]) / math.log(1.04))))
                came = min(((best[i][q + d][0] + change[d], q + d) for d in steps if q + d in best[i]), default=None)
                if came is None:
                    continue
                cost = came[0] + k * (1 + .35 * prior[q]) - cs[j].weight + (4 if k == 1.5 else 0)
                filled = set()
                for m in range(i + 1, j):
                    x = (times[m] - times[i]) / (gap if k == 1.5 else period)
                    beat, x = int(x), x % 1
                    here, place = min((unlikely * cs[m].weight + .5 * ((x - at) * period / BLUR) ** 2, at) for at, unlikely in places)
                    cost += min(here, 8)
                    if place in (0, 1):
                        filled.add(beat + place)
                cost += .7 * max(0, int(k) - 1 - len(filled))  # beats where nothing is played
                if q not in best[j] or cost < best[j][q][0]:
                    best[j][q] = (cost, (i, came[1], k))
    cost, j, p = min((v[0] + 2.5 * (n - 1 - j), j, p) for j in range(n) for p, v in best[j].items())
    beats = [times[j]]
    while best[j][p][1]:
        i, before, k = best[j][p][1]
        k = int(k)
        for s in range(1, k + 1):  # a beat in between goes to the note played there, if there is one
            guess = times[j] + (times[i] - times[j]) * s / k
            near = min(times[i:j + 1], key=lambda t: abs(t - guess))
            beats.append(near if s == k or abs(near - guess) < .06 else guess)
        j, p = i, before
    return cost, beats[::-1]


def extend(beats: list[float], first: float, last: float) -> list[float]:
    """Carries on the beat to cover everything from first to last."""
    if len(beats) < 2:
        beats = [beats[0], beats[0] + .5]
    gaps = [y - x for x, y in zip(beats, beats[1:])]
    a, b = (sorted(some)[len(some) // 2] for some in (gaps[:4], gaps[-4:]))
    beats = beats[:]
    while beats[0] > first + .04:
        beats.insert(0, beats[0] - a)
    while beats[-1] <= last:
        beats.append(beats[-1] + b)
    return beats


def change_speed(beats: list[float], speed: float) -> list[float]:
    if speed == 2:
        return sorted(beats + [(a + b) / 2 for a, b in zip(beats, beats[1:])])
    return beats[::2] if speed == .5 else beats


def regrid(beats: list[float], factor: float, anchor: int) -> list[float]:
    """Beats `factor` times as long, one of them on beat `anchor`: 1.5 turns quarter notes into the dotted quarters of 6/8,
    2/3 turns them back."""
    def time(x: float) -> float:
        i = max(0, min(len(beats) - 2, int(math.floor(x))))
        return beats[i] + (x - i) * (beats[i + 1] - beats[i])
    x = anchor - factor * math.floor(anchor / factor)
    out = []
    while x <= len(beats) - 1 + 1e-9:
        out.append(time(x))
        x += factor
    return out if len(out) > 1 else [beats[0], beats[0] + factor * (beats[1] - beats[0])]


SPLITS = {False: {1: 0, 2: .5, 4: 2, 3: 2.5}, True: {1: 0, 3: .5, 6: 2, 2: 2.5}}  # ways to divide a beat, and how unlikely


def place(cs: list[Chord], beats: list[float], compound: bool = False) -> None:
    """Moves every chord to the nearest simple place in its beat. A compound beat (6/8) divides into three eighths."""
    inside: dict[int, list[tuple[float, Chord]]] = {}
    for c in cs:
        b = max(0, min(len(beats) - 2, bisect.bisect_right(beats, c.time + 1e-6) - 1))
        inside.setdefault(b, []).append(((c.time - beats[b]) / (beats[b + 1] - beats[b]), c))
    for b, here in inside.items():
        length = beats[b + 1] - beats[b]

        def cost(parts: int) -> float:
            spots = [round(x * parts) for x, _ in here]
            off = sum(.5 * ((x - s / parts) * length / BLUR) ** 2 for (x, _), s in zip(here, spots))
            return off + SPLITS[compound][parts] + 4 * (len(spots) - len(set(spots)))
        parts = min(SPLITS[compound], key=cost)
        for x, c in here:
            c.at = b * Q + round(x * parts) * Q // parts


def find_bars(cs: list[Chord], beats: int, choices: list[int]) -> tuple[int, list[int]]:
    """Beats in a bar (one of the choices), and the beats where bars start. A few bars may be longer or shorter, where the playing was."""
    strength = [0.0] * beats
    before: set[int] = set()
    for c in cs:
        now = {n.pitch % 12 for n in c.notes}
        if c.at % Q == 0 and c.at // Q < beats:
            low = min(n.pitch for n in c.notes)
            strength[c.at // Q] += c.weight + max(0, 55 - low) / 12 + .2 * len(now - before)
        before = now
    mean = sum(strength) / beats or 1
    strength = [min(3, x / mean) for x in strength]

    def lay(m: int) -> tuple[float, list[int]]:
        best: list[tuple[float, int]] = []
        for b in range(beats):
            came = (0.0, -1) if b < m else (-1e9, -1)
            for size in range(2, 7):
                if b >= size:
                    came = max(came, (best[b - size][0] - (0 if size == m else 3.5), b - size))
            best.append((came[0] + strength[b] - 1, came[1]))
        score, b = max((best[b][0], b) for b in range(max(0, beats - m), beats))
        starts = [b]
        while best[b][1] >= 0:
            b = best[b][1]
            starts.append(b)
        return score * m - (.1 * beats if m == 3 else 0), starts[::-1]  # fewer, longer bars have fewer chances to score
    return max(((*lay(m), m) for m in choices), key=lambda x: x[0])[:0:-1]


METERS = {"2/4": (2, False), "3/4": (3, False), "4/4": (4, False), "6/8": (2, True), "9/8": (3, True), "12/8": (4, True)}


def find_meter(cs: list[Chord], beats: list[float], want: str | None, felt: bool) -> tuple[str, list[float], list[int]]:
    """The time signature, the beats (redrawn if the beat had to change, as from quarters to the dotted quarters of 6/8),
    and the beats where bars start. Places the chords on those beats."""
    place(cs, beats, felt)
    count = lambda: max(1, cs[-1].at // Q + 1)
    if want is None:
        if felt:
            place(cs, beats, True)
            n, starts = find_bars(cs, count(), [2, 3])  # 12/8 looks like two bars of 6/8: only if asked for
            return {2: "6/8", 3: "9/8", 4: "12/8"}[n], beats, starts
        n, starts = find_bars(cs, count(), [4, 3])
        return f"{n}/4", beats, starts
    n, compound = METERS[want]
    if compound != felt:  # change the beat, keeping the bar lines where they'd fall
        _, starts = find_bars(cs, count(), [2 if felt else 3])
        beats = regrid(beats, 2 / 3 if felt else 1.5, starts[0])
        beats = extend(beats, cs[0].time, max(n.start for c in cs for n in c.notes) + 1)
    place(cs, beats, compound)
    return want, beats, find_bars(cs, count(), [n])[1]


# ---------------------------------------------------------------- hands and key

HOME = (50, 69)  # where each hand usually plays: around D3 and A4


def split_hands(cs: list[Chord]) -> None:
    """Picks where the left hand ends for each chord. Each hand keeps to its own part of the keyboard as it moves: a guess,
    then three times over, notes are kept near where that hand was playing in the seconds around, and the line between the
    hands moves smoothly. Tuned on made-up pieces where the hands were known (about 2% of notes end up in the wrong hand)."""
    splits = list(range(36, 85))
    times = [c.time for c in cs]
    pitches = [sorted(n.pitch for n in c.notes) for c in cs]
    guess: list[int] = []
    for round in range(4):
        where: list[tuple[float | None, float | None]] = []  # each hand's usual pitch around each chord, from the last guess
        if guess:
            for i, t in enumerate(times):
                sums = [[0.0, 0.0], [0.0, 0.0]]
                for j in range(bisect.bisect_left(times, t - 2.5), bisect.bisect_right(times, t + 2.5)):
                    if j != i:
                        w = math.exp(-abs(times[j] - t) / 1.2)
                        for p in pitches[j]:
                            sums[p >= guess[j]][0] += w * p
                            sums[p >= guess[j]][1] += w
                where.append(tuple(a / b if b > .05 else None for a, b in sums))
        costs = []
        for i, now in enumerate(pitches):
            row = []
            for s in splits:
                k = bisect.bisect_left(now, s)
                cost = .02 * abs(s - 60)
                for h, notes in enumerate((now[:k], now[k:])):
                    if notes:
                        cost += 2 * max(0, notes[-1] - notes[0] - 10) + 3 * max(0, len(notes) - 5)  # a hand's reach
                        if where:  # near where this hand has been playing, or, if it hasn't lately, near its home
                            at, weight = (where[i][h], .6) if where[i][h] is not None else (HOME[h], .2)
                            cost += weight * sum(max(0, abs(p - at) - 2) for p in notes)
                row.append(cost)
            costs.append(row)
        guess = [splits[k] for k in cheapest_path(costs, .15)]
    for c, s in zip(cs, guess):
        c.split = s


def cheapest_path(costs: list[list[float]], move: float) -> list[int]:
    """One choice per row, adding up the costs plus `move` for each step the choice shifts between rows."""
    total, back = costs[0], []
    for row in costs[1:]:
        came = [(x, a) for a, x in enumerate(total)]
        for b in range(1, len(came)):  # the cost of moving grows evenly, so two sweeps find the cheapest way to each choice
            if came[b - 1][0] + move < came[b][0]:
                came[b] = (came[b - 1][0] + move, came[b - 1][1])
        for b in range(len(came) - 2, -1, -1):
            if came[b + 1][0] + move < came[b][0]:
                came[b] = (came[b + 1][0] + move, came[b + 1][1])
        back.append([a for _, a in came])
        total = [x + c for x, (c, _) in zip(row, came)]
    k = total.index(min(total))
    out = [k]
    for b in reversed(back):
        k = b[k]
        out.append(k)
    return out[::-1]


MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]  # Krumhansl & Kessler's key profiles
MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]


def find_key(notes: list[Note]) -> int:
    """Sharps (positive) or flats (negative) in the key signature."""
    heard = [0.0] * 12
    for n in notes:
        heard[n.pitch % 12] += min(1.5, n.end - n.start) + .1

    def match(profile: list[float], scale: set[int], tonic: int) -> float:
        a, b = heard, [profile[(p - tonic) % 12] for p in range(12)]
        ma, mb = sum(a) / 12, sum(b) / 12
        fits = sum(x for p, x in enumerate(heard) if (p - tonic) % 12 in scale) / sum(heard)
        return 10 * fits + sum((x - ma) * (y - mb) for x, y in zip(a, b)) / (math.sqrt(sum((x - ma) ** 2 for x in a) * sum((y - mb) ** 2 for y in b)) or 1)
    _, tonic = max((match(profile, scale, t), (t + shift) % 12) for profile, scale, shift in
                   ((MAJOR, {0, 2, 4, 5, 7, 9, 11}, 0), (MINOR, {0, 2, 3, 5, 7, 8, 10}, 3)) for t in range(12))
    sharps = tonic * 7 % 12
    return sharps - 12 if sharps > 6 else sharps


def spell(pitch: int, key: int) -> tuple[str, int, int]:
    """Note name, sharps or flats on it, and octave, as they'd be written in this key."""
    fifths = key - 3 + (pitch * 7 - key + 3) % 12  # on the circle of fifths, where C is 0
    alter = (fifths + 1) // 7
    return "FCGDAEB"[(fifths + 1) % 7], alter, (pitch - alter) // 12 - 1


# ---------------------------------------------------------------- writing it down

def line(cs: list[Chord], beats: list[float], right: bool) -> list[Event]:
    """One hand's part. Each chord lasts until that hand's next one, or until it stopped sounding if that was much earlier."""
    parts: dict[int, list[Note]] = {}
    for c in cs:
        mine = [n for n in c.notes if (n.pitch >= c.split) == right]
        if mine:
            parts.setdefault(c.at, []).extend(mine)
    out, spots = [], sorted(parts)
    for i, at in enumerate(spots):
        stop = max(n.end for n in parts[at])
        b = max(0, min(len(beats) - 2, bisect.bisect_right(beats, stop) - 1))
        end = max(at + Q, math.ceil((b + (stop - beats[b]) / (beats[b + 1] - beats[b])) - .25) * Q)  # whole beats
        if i + 1 < len(spots):
            end = spots[i + 1] if spots[i + 1] - end <= Q else (end // Q) * Q
        out.append(Event(at, max(end, at + 1), sorted({n.pitch for n in parts[at]})))
    return out


COMPOUND = {2: ("16th", 0), 4: ("eighth", 0), 6: ("eighth", 1), 8: ("quarter", 0), 12: ("quarter", 1), 24: ("half", 1),
            48: ("whole", 1)}
NAMES = {3: ("16th", 0), 6: ("eighth", 0), 9: ("eighth", 1), 12: ("quarter", 0), 18: ("quarter", 1), 24: ("half", 0),
         36: ("half", 1), 48: ("whole", 0), 4: ("eighth", 0), 8: ("quarter", 0)}


def pieces(start: int, end: int, meter: int, compound: bool = False) -> list[tuple[int, int]]:
    """Cuts a stretch within one bar into lengths that can be written, keeping the beats easy to see."""
    out = []
    while start < end:
        into, left = start % Q, end - start
        if compound:  # a beat is three eighths of 4 ticks
            if into == 0 and left >= Q:
                size = 48 if meter == 4 and start == 0 and left >= 48 else 24 if left >= 24 and start % 24 == 0 else Q
            elif into == 0:
                size = 8 if left >= 8 else left
            elif into % 4 == 0:
                size = min(left, 8 if into == 4 else 4)
            else:
                size = 2
            if size not in COMPOUND:
                raise ValueError(f"a note came out {size} long")
            out.append((start, start + size))
            start += size
            continue
        if into == 0:
            size = next((s for s in (48, 36, 24, 12) if s <= left and not (s == 24 and meter == 4 and start % 24)), None) or left
            if left >= 18 and left < 24 and left % Q == 6:
                size = 18
        elif into == 6 and left >= 12 and left % 6 == 0 and not (meter == 4 and start % 24 == 18):
            size = 12  # off the beat, but easy to read
        else:
            size = min(left, Q - into)
        if size not in NAMES:
            raise ValueError(f"a note came out {size} long")  # rather than go on forever
        out.append((start, start + size))
        start += size
    return out


ACCIDENTALS = {-2: "flat-flat", -1: "flat", 0: "natural", 1: "sharp", 2: "double-sharp"}


def bar_xml(events: list[Event], lo: int, hi: int, staff: int, key: int, compound: bool = False, zero: int = 0) -> str:
    """One staff of one bar. Each note's id says when it starts, in ticks from `zero`, so the page can follow along."""
    names = COMPOUND if compound else NAMES
    signed = {step: 1 for step in "FCGDAEB"[:max(0, key)]} | {step: -1 for step in "BEADGCF"[:max(0, -key)]}
    marked: dict[tuple[str, int], int] = {}  # what a sharp, flat or natural earlier in the bar has made of a line
    size = hi - lo
    meter = size // Q
    segments: list[tuple[int, int, list[int], bool, bool]] = []  # start, end, pitches, tied from, tied to
    at = lo
    for e in events:
        if e.end <= lo or e.start >= hi:
            continue
        a, b = max(e.start, lo), min(e.end, hi)
        segments += [(s, t, [], False, False) for s, t in pieces(at - lo, a - lo, meter, compound)]
        segments += [(s, t, e.pitches, s + lo > e.start, t + lo < e.end) for s, t in pieces(a - lo, b - lo, meter, compound)]
        at = b
    if at == lo:
        return f'<note><rest measure="yes"/><duration>{size}</duration><voice>{staff}</voice><staff>{staff}</staff></note>'
    segments += [(s, t, [], False, False) for s, t in pieces(at - lo, hi - lo, meter, compound)]

    threes = set() if compound else {s // Q for s, t, *_ in segments if s % Q in (4, 8) or t % Q in (4, 8)}
    short = {s // Q for s, t, *_ in segments if (t - s) % 6 and s // Q not in threes}

    def group(s: int) -> int:  # what's joined by a beam: a beat, or two when they're plain eighth notes
        b = s // Q
        pair = b - b % 2
        return pair if meter == 4 and not compound and not {pair, pair + 1} & (threes | short) else b
    out = []
    for i, (s, t, pitches, tied_from, tied_to) in enumerate(segments):
        triplet = s // Q in threes and (t - s) in (4, 8)
        kind, dots = names[t - s]

        def joins(j: int, level: int) -> bool:
            if not 0 <= j < len(segments) or not segments[j][2]:
                return False
            longest = 6 if level == 1 else 3
            size_j = segments[j][1] - segments[j][0]
            small = size_j <= longest or (level == 1 and size_j == 9 and not compound)
            if segments[j][0] // Q in threes:
                small = level == 1 and size_j == 4
            return small and group(segments[j][0]) == group(s)
        beams = ""
        for level in (1, 2):
            if pitches and joins(i, level):
                prev, nxt = joins(i - 1, level), joins(i + 1, level)
                word = "continue" if prev and nxt else "end" if prev else "begin" if nxt else None
                if level == 2 and not word and "beam" in beams:
                    word = "backward hook" if joins(i - 1, 1) else "forward hook"
                if word:
                    beams += f'<beam number="{level}">{word}</beam>'
        notation = ""
        if triplet:
            if s % Q == 0:
                notation += '<tuplet type="start" bracket="yes"/>'
            if t % Q == 0:
                notation += '<tuplet type="stop"/>'
        for k, pitch in enumerate(pitches or [None]):
            body, ties, marks, sign = "<rest/>", "", notation if k == 0 else "", ""
            if pitch is not None:
                step, alter, octave = spell(pitch, key)
                if not tied_from and marked.get((step, octave), signed.get(step, 0)) != alter:
                    marked[step, octave] = alter
                    sign = f"<accidental>{ACCIDENTALS[alter]}</accidental>"
                body = f"<pitch><step>{step}</step>" + (f"<alter>{alter}</alter>" if alter else "") + f"<octave>{octave}</octave></pitch>"
                for yes, word in ((tied_from, "stop"), (tied_to, "start")):
                    if yes:
                        ties += f'<tie type="{word}"/>'
                        marks += f'<tied type="{word}"/>'
            out.append(f'<note id="j{lo + s - zero}-{staff}-{k}">' + ("<chord/>" if k else "") + body + f"<duration>{t - s}</duration>{ties}<voice>{staff}</voice><type>{kind}</type>"
                       + "<dot/>" * dots + sign
                       + ("<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>" if triplet else "")
                       + f"<staff>{staff}</staff>" + (beams if k == 0 else "") + (f"<notations>{marks}</notations>" if marks else "") + "</note>")
    return "".join(out)


def make(path: Path, title: str = "", meter: str | None = None, shift: int = 0, speed: float = 1) -> tuple[str, dict]:
    """The sheet music, and what was guessed. The last three correct a wrong guess: the time signature ("6/8"), beats
    to move the bar lines by, and twice (2) or half (.5) as many beats."""
    notes = read(path)
    if not notes:
        raise ValueError("there are no notes in it")
    if notes[-1].start > LONGEST:
        raise ValueError(f"it's longer than {LONGEST // 60} minutes")
    cs = chords(notes)
    (in_twos, beats), (in_threes, threes) = find_beats(cs), find_beats(cs, THREES)
    felt = in_threes < in_twos - 1  # the beat divides into three
    beats = change_speed(extend(threes if felt else beats, cs[0].time, notes[-1].start + 1), speed)
    beats = extend(beats, cs[0].time, notes[-1].start + 1)
    signature, beats, starts = find_meter(cs, beats, meter, felt)
    meter, compound = METERS[signature]
    split_hands(cs)
    starts = [b + shift for b in starts]
    while starts[0] > cs[0].at // Q:  # the notes before the first full bar go in a partly empty one
        starts.insert(0, starts[0] - meter)
    while starts[-1] <= cs[-1].at // Q:
        starts.append(starts[-1] + meter)
    starts = [b * Q for b in starts if b > cs[-1].at // Q or b + meter > cs[0].at // Q]
    starts = starts[:next(i for i, b in enumerate(starts) if b > cs[-1].at) + 1]
    key, hands = find_key(notes), [line(cs, beats, right) for right in (True, False)]
    for h in hands:
        for e in h:
            e.end = min(e.end, starts[-1])
    gaps = sorted(b - a for a, b in zip(beats, beats[1:]))
    bpm = round(60 / gaps[len(gaps) // 2])
    per_quarter = 8 if compound else Q

    xml = ['<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
           '"http://www.musicxml.org/dtds/partwise.dtd">\n<score-partwise version="4.0">'
           f"<work><work-title>{escape(title)}</work-title></work><identification><encoding><software>Jamcorder</software></encoding></identification>"
           '<part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">']
    before = None
    for i, (lo, hi) in enumerate(zip(starts, starts[1:])):
        xml.append(f'\n<measure number="{i + 1}">')
        time = (f"<time><beats>{(hi - lo) // Q * (3 if compound else 1)}</beats><beat-type>{8 if compound else 4}</beat-type></time>"
                if hi - lo != before else "")
        before = hi - lo
        if i == 0:
            xml.append(f"<attributes><divisions>{per_quarter}</divisions><key><fifths>{key}</fifths></key>{time}"
                       '<staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'
                       '<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>'
                       + ("<beat-unit-dot/>" if compound else "") + f'<per-minute>{bpm}</per-minute></metronome></direction-type>'
                       f'<sound tempo="{bpm * 1.5 if compound else bpm}"/></direction>')
        elif time:
            xml.append(f"<attributes>{time}</attributes>")
        xml.append(bar_xml(hands[0], lo, hi, 1, key, compound, starts[0]))
        xml.append(f"<backup><duration>{hi - lo}</duration></backup>")
        xml.append(bar_xml(hands[1], lo, hi, 2, key, compound, starts[0]))
        xml.append("</measure>")
    xml.append("\n</part></score-partwise>\n")
    # To follow along while it plays: when each beat was played, and where bars start, in ticks from the first bar (tick 0 is beat 0).
    timing = {"beats": [round(b, 3) for b in beats], "start": starts[0], "bars": [b - starts[0] for b in starts], "per_beat": Q}
    return "".join(xml), {"meter": signature, "beats_in_bar": meter, "bpm": bpm, "key": key, "bars": len(starts) - 1, "timing": timing}


if __name__ == "__main__":  # python sheet.py FILE.mid TITLE METER SHIFT SPEED (METER like 6/8, or 0 to guess it)
    try:
        music, guessed = make(Path(sys.argv[1]), sys.argv[2], sys.argv[3] if sys.argv[3] in METERS else None, int(sys.argv[4]), float(sys.argv[5]))
    except ValueError as e:
        sys.exit(str(e))
    json.dump({"xml": music, **guessed}, sys.stdout)
