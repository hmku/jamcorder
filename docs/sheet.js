// Turns a recording into simple piano sheet music (MusicXML). The same code runs in the Mac app, on the website and in
// the tests: in a page it works in the background (new Worker('sheet.js')), and `node sheet.js FILE` prints a score.
//
// People speed up and slow down, so the beat has to be guessed: of all the ways to lay beats over the notes, this picks
// the one where the notes fall in simple places (on beats, halves, quarters, thirds), chords and bass notes land on
// beats, and the tempo drifts gently. Then: where bars start, which hand plays what, the key, and writing it down.
const Sheet = (() => {
  const Q = 12;  // ticks per beat: divides into halves, quarters and thirds
  const LONGEST = 15 * 60;  // seconds

  // Whole-number arithmetic that rounds down, and rounding that goes to the even number on a tie.
  const div = (a, b) => Math.floor(a / b);
  const mod = (a, b) => ((a % b) + b) % b;
  const round = x => { const f = Math.floor(x), d = x - f; return d > .5 ? f + 1 : d < .5 ? f : f % 2 === 0 ? f : f + 1; };
  const sum = xs => xs.reduce((a, b) => a + b, 0);
  // Compares lists item by item (and numbers, and null for "nothing"), to pick the first of equals the same way every time.
  const compare = (a, b) => {
    if (Array.isArray(a)) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = compare(a[i], b[i]); if (c) return c; }
      return a.length - b.length;
    }
    if (a === b) return 0;
    if (a === null) return -1;
    if (b === null) return 1;
    return a < b ? -1 : 1;
  };
  const least = (items, key = x => x) => {  // the first one with the smallest key
    let best, bestKey;
    for (const x of items) { const k = key(x); if (bestKey === undefined || compare(k, bestKey) < 0) { best = x; bestKey = k; } }
    return best;
  };
  const most = items => {  // the largest, and of equals the last
    let best;
    for (const x of items) if (best === undefined || compare(x, best) >= 0) best = x;
    return best;
  };
  const bisectRight = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (x < a[m]) hi = m; else lo = m + 1; } return lo; };
  const bisectLeft = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; };
  const range = (a, b) => Array.from({length: Math.max(0, b - a)}, (_, i) => a + i);

  class Problem extends Error {}  // something about the recording, said in words

  // ---------------------------------------------------------------- reading the recording

  /** The messages of a MIDI file in playing order, each with its time in seconds. */
  function messages(bytes) {
    let p = 0;
    const byte = () => { if (p >= bytes.length) throw new Problem('the file is cut short'); return bytes[p++]; };
    const word = n => { let x = 0; for (let i = 0; i < n; i++) x = x * 256 + byte(); return x; };
    const tag = () => String.fromCharCode(byte(), byte(), byte(), byte());
    const varlen = () => { let x = 0, b; do { b = byte(); x = x * 128 + (b & 127); } while (b & 128); return x; };
    if (tag() !== 'MThd') throw new Problem('it isn’t a MIDI file');
    const size = word(4), start = p;
    word(2);
    const tracks = word(2), perBeat = word(2);
    if (perBeat & 0x8000) throw new Problem('its timing is in a format this can’t read');
    p = start + size;
    const all = [];
    for (let t = 0; t < tracks && p < bytes.length; t++) {
      const name = tag(), length = word(4), end = p + length;
      if (name !== 'MTrk') { p = end; t--; continue; }
      let tick = 0, status = null;
      while (p < end) {
        tick += varlen();
        let first = byte(), data = null;
        if (first < 0x80) {
          if (status === null) throw new Problem('the file is damaged');
          data = first;
          first = status;
        } else if (first !== 0xff) status = first;
        const msg = {tick};
        if (first === 0xff) {
          const type = byte(), n = varlen();
          msg.type = type === 0x51 ? 'set_tempo' : type === 0x2f ? 'end_of_track' : 'meta';
          if (type === 0x51 && n === 3) msg.tempo = word(3); else p += n;
        } else if (first === 0xf0 || first === 0xf7) {
          const n = varlen();
          p += n;
          msg.type = 'sysex';
        } else {
          const kind = first & 0xf0, two = kind !== 0xc0 && kind !== 0xd0;
          const a = data ?? byte(), b = two ? byte() : 0;
          msg.channel = first & 15;
          msg.type = {0x80: 'note_off', 0x90: 'note_on', 0xa0: 'polytouch', 0xb0: 'control_change', 0xc0: 'program_change',
            0xd0: 'aftertouch', 0xe0: 'pitchwheel'}[kind];
          if (kind === 0x80 || kind === 0x90) { msg.note = a; msg.velocity = b; }
          if (kind === 0xb0) { msg.control = a; msg.value = b; }
        }
        all.push(msg);
      }
      p = end;
    }
    all.sort((a, b) => a.tick - b.tick);  // keeps the order of messages at the same moment
    const out = [];
    let tempo = 500000, before = 0;
    for (const m of all) {
      if (m.type === 'end_of_track') continue;
      const delta = m.tick - before;
      before = m.tick;
      m.time = delta > 0 ? delta * (tempo * 1e-6 / perBeat) : 0;
      out.push(m);
      if (m.type === 'set_tempo') tempo = m.tempo;
    }
    return out;
  }

  /** The notes played: start, when it stops sounding (after the pedal if that held it), pitch and how hard. */
  function read(bytes) {
    const notes = [], held = new Map();
    let ringing = [], pedal = false, t = 0;
    for (const m of messages(bytes)) {
      t += m.time;
      if (m.type === 'note_on' && m.velocity) {
        const key = m.channel * 128 + m.note, before = held.get(key);
        held.delete(key);
        for (const n of [before, ...ringing.filter(r => r.pitch === m.note)]) if (n) n.end = t;
        ringing = ringing.filter(r => r.pitch !== m.note);
        const n = {start: t, end: t, pitch: m.note, velocity: m.velocity};
        held.set(key, n);
        notes.push(n);
      } else if (m.type === 'note_on' || m.type === 'note_off') {
        const key = m.channel * 128 + m.note, n = held.get(key);
        held.delete(key);
        if (n) { n.end = t; if (pedal) ringing.push(n); }
      } else if (m.type === 'control_change' && m.control === 64) {
        pedal = m.value >= 64;
        if (!pedal) { for (const n of ringing) n.end = t; ringing = []; }
      }
    }
    for (const n of [...held.values(), ...ringing]) n.end = t;
    return notes;
  }

  /** Notes struck together, give or take a moment, and how much each sounds like a beat. */
  function chords(notes) {
    const out = [];
    for (const n of [...notes].sort((a, b) => a.start - b.start)) {
      if (out.length && n.start - out.at(-1).notes[0].start < .09) out.at(-1).notes.push(n);
      else out.push({time: n.start, notes: [n], weight: 1, at: 0, split: 60});
    }
    const loud = sum(notes.map(n => n.velocity)) / notes.length;
    out.forEach((c, i) => {
      const starts = c.notes.map(n => n.start).sort((a, b) => a - b);
      c.time = starts[div(starts.length, 2)];
      const low = Math.min(...c.notes.map(n => n.pitch));
      const near = out.slice(Math.max(0, i - 8), i + 9).filter(o => o !== c && Math.abs(o.time - c.time) < 1)
        .map(o => Math.min(...o.notes.map(n => n.pitch)));
      const bass = low < 58 && near.every(p => low <= p);
      c.weight = .5 + .2 * Math.min(4, c.notes.length) + (bass ? 2 : 0) + .5 * (Math.max(...c.notes.map(n => n.velocity)) / loud - 1);
    });
    return out;
  }

  // ---------------------------------------------------------------- the beat

  const PERIODS = range(0, 38).map(i => .3 * 1.04 ** i);  // seconds per beat: 200 down to 47 a minute
  const PLACES = [[0, 0], [1, 0], [1 / 2, 1], [1 / 4, 1.8], [3 / 4, 1.8], [1 / 3, 2.2], [2 / 3, 2.2]];  // in a beat, and how unlikely
  const THREES = [[0, 0], [1, 0], [1 / 3, 1], [2 / 3, 1], [1 / 6, 1.8], [1 / 2, 1.8], [5 / 6, 1.8]];  // a beat of three eighths (6/8)
  const BLUR = .035;  // seconds a note is typically off

  /** How well beats fit, and their times. Dynamic programming: best[j] holds the cheapest ways to have a beat on chord j. */
  function findBeats(cs, places = PLACES) {
    const n = cs.length, times = cs.map(c => c.time), last = PERIODS.length - 1;
    if (n < 2) return [0, [times[0], times[0] + .5]];
    const steps = range(-4, 5);
    const prior = PERIODS.map(p => .5 * (Math.log(p / .58) / .45) ** 2);
    const change = d => .5 * (d * Math.log(1.04) / .06) ** 2;
    const best = cs.map(() => new Map());  // period -> [cost, [chord before, its period, beats between] or null]
    for (let i = 0; i < Math.min(n - 1, 8); i++) {  // what comes before the first beat is a pickup
      for (let p = 0; p <= last; p++) best[i].set(p, [1.5 * i + prior[p] - cs[i].weight, null]);
    }
    for (let i = 0; i < n - 1; i++) {
      if (!best[i].size) continue;
      for (let j = i + 1; j < n; j++) {
        const gap = times[j] - times[i];
        if (j > i + 1 && (gap > 4 * PERIODS[last] || j > i + 14)) break;  // 14: more notes than fit in a beat
        // A long silence (nothing between) tells us nothing about the beat: start afresh after it.
        if (gap > 4 * PERIODS[last]) {
          const [[cost], p] = least([...best[i]].map(([k, v]) => [v, k]));
          for (let q = 0; q <= last; q++) {
            const fresh = cost + 4 + (Math.abs(q - p) <= 4 ? change(q - p) : 3);
            if (!best[j].has(q) || fresh < best[j].get(q)[0]) best[j].set(q, [fresh, [i, p, Math.max(1, round(gap / PERIODS[q]))]]);
          }
          break;
        }
        for (const k of [1, 1.5, 2, 3, 4, 5, 6, 7, 8]) {  // 1.5 is one stretched beat, for coming back in half a beat off
          const period = gap / k;
          if (period < PERIODS[0] * .98) break;
          if (period > PERIODS[last] * 1.02) continue;
          const q = Math.min(last, Math.max(0, round(Math.log(period / PERIODS[0]) / Math.log(1.04))));
          const came = least(steps.filter(d => best[i].has(q + d)).map(d => [best[i].get(q + d)[0] + change(d), q + d]));
          if (came === undefined) continue;
          let cost = came[0] + k * (1 + .35 * prior[q]) - cs[j].weight + (k === 1.5 ? 4 : 0);
          const filled = new Set();
          for (let m = i + 1; m < j; m++) {
            let x = (times[m] - times[i]) / (k === 1.5 ? gap : period);
            const beat = Math.trunc(x);
            x = x % 1;
            const [here, place] = least(places.map(([at, unlikely]) => [unlikely * cs[m].weight + .5 * ((x - at) * period / BLUR) ** 2, at]));
            cost += Math.min(here, 8);
            if (place === 0 || place === 1) filled.add(beat + place);
          }
          cost += .7 * Math.max(0, Math.trunc(k) - 1 - filled.size);  // beats where nothing is played
          if (!best[j].has(q) || cost < best[j].get(q)[0]) best[j].set(q, [cost, [i, came[1], k]]);
        }
      }
    }
    let [cost, j, p] = least(range(0, n).flatMap(j => [...best[j]].map(([p, v]) => [v[0] + 2.5 * (n - 1 - j), j, p])));
    const beats = [times[j]];
    while (best[j].get(p)[1]) {
      const [i, before, stretch] = best[j].get(p)[1], k = Math.trunc(stretch);
      for (let s = 1; s <= k; s++) {  // a beat in between goes to the note played there, if there is one
        const guess = times[j] + (times[i] - times[j]) * s / k;
        const near = least(times.slice(i, j + 1), t => Math.abs(t - guess));
        beats.push(s === k || Math.abs(near - guess) < .06 ? near : guess);
      }
      [j, p] = [i, before];
    }
    return [cost, beats.reverse()];
  }

  const median = xs => [...xs].sort((a, b) => a - b)[div(xs.length, 2)];

  /** Carries on the beat to cover everything from first to last. */
  function extend(beats, first, last) {
    if (beats.length < 2) beats = [beats[0], beats[0] + .5];
    const gaps = beats.slice(1).map((y, i) => y - beats[i]);
    const a = median(gaps.slice(0, 4)), b = median(gaps.slice(-4));
    beats = [...beats];
    while (beats[0] > first + .04) beats.unshift(beats[0] - a);
    while (beats.at(-1) <= last) beats.push(beats.at(-1) + b);
    return beats;
  }

  function changeSpeed(beats, speed) {
    if (speed === 2) return [...beats, ...beats.slice(1).map((b, i) => (beats[i] + b) / 2)].sort((a, b) => a - b);
    return speed === .5 ? beats.filter((_, i) => i % 2 === 0) : beats;
  }

  /** Beats `factor` times as long, one of them on beat `anchor`: 1.5 turns quarter notes into the dotted quarters of 6/8,
   *  2/3 turns them back. */
  function regrid(beats, factor, anchor) {
    const time = x => {
      const i = Math.max(0, Math.min(beats.length - 2, Math.floor(x)));
      return beats[i] + (x - i) * (beats[i + 1] - beats[i]);
    };
    const out = [];
    for (let x = anchor - factor * Math.floor(anchor / factor); x <= beats.length - 1 + 1e-9; x += factor) out.push(time(x));
    return out.length > 1 ? out : [beats[0], beats[0] + factor * (beats[1] - beats[0])];
  }

  // Ways to divide a beat, and how unlikely: a simple beat in halves and quarters, a compound one (6/8) in three eighths.
  const SPLITS = {false: [[1, 0], [2, .5], [4, 2], [3, 2.5]], true: [[1, 0], [3, .5], [6, 2], [2, 2.5]]};

  /** Moves every chord to the nearest simple place in its beat. */
  function place(cs, beats, compound = false) {
    const inside = new Map();
    for (const c of cs) {
      const b = Math.max(0, Math.min(beats.length - 2, bisectRight(beats, c.time + 1e-6) - 1));
      if (!inside.has(b)) inside.set(b, []);
      inside.get(b).push([(c.time - beats[b]) / (beats[b + 1] - beats[b]), c]);
    }
    for (const [b, here] of inside) {
      const length = beats[b + 1] - beats[b];
      const cost = ([parts, unlikely]) => {
        const spots = here.map(([x]) => round(x * parts));
        const off = sum(here.map(([x], i) => .5 * ((x - spots[i] / parts) * length / BLUR) ** 2));
        return off + unlikely + 4 * (spots.length - new Set(spots).size);
      };
      const [parts] = least(SPLITS[compound], cost);
      for (const [x, c] of here) c.at = b * Q + div(round(x * parts) * Q, parts);
    }
  }

  /** Beats in a bar (one of the choices), and the beats where bars start. A few bars may be longer or shorter, where the playing was. */
  function findBars(cs, beats, choices) {
    let strength = Array(beats).fill(0), before = new Set();
    for (const c of cs) {
      const now = new Set(c.notes.map(n => n.pitch % 12));
      if (mod(c.at, Q) === 0 && div(c.at, Q) < beats) {
        const low = Math.min(...c.notes.map(n => n.pitch)), i = mod(div(c.at, Q), beats);
        strength[i] += c.weight + Math.max(0, 55 - low) / 12 + .2 * [...now].filter(p => !before.has(p)).length;
      }
      before = now;
    }
    const mean = sum(strength) / beats || 1;
    strength = strength.map(x => Math.min(3, x / mean));
    const lay = m => {
      const best = [];
      for (let b = 0; b < beats; b++) {
        let came = b < m ? [0, -1] : [-1e9, -1];
        for (let size = 2; size < 7; size++) if (b >= size) came = most([came, [best[b - size][0] - (size === m ? 0 : 3.5), b - size]]);
        best.push([came[0] + strength[b] - 1, came[1]]);
      }
      let [score, b] = most(range(Math.max(0, beats - m), beats).map(b => [best[b][0], b]));
      const starts = [b];
      while (best[b][1] >= 0) { b = best[b][1]; starts.push(b); }
      return [score * m - (m === 3 ? .1 * beats : 0), starts.reverse()];  // fewer, longer bars have fewer chances to score
    };
    let pick;
    for (const m of choices) { const [score, starts] = lay(m); if (!pick || score > pick[0]) pick = [score, starts, m]; }
    return [pick[2], pick[1]];
  }

  const METERS = {'2/4': [2, false], '3/4': [3, false], '4/4': [4, false], '6/8': [2, true], '9/8': [3, true], '12/8': [4, true]};

  /** The time signature, the beats (redrawn if the beat had to change, as from quarters to the dotted quarters of 6/8),
   *  and the beats where bars start. Places the chords on those beats. */
  function findMeter(cs, beats, want, felt) {
    place(cs, beats, felt);
    const count = () => Math.max(1, div(cs.at(-1).at, Q) + 1);
    if (!want) {
      if (felt) {
        place(cs, beats, true);
        const [n, starts] = findBars(cs, count(), [2, 3]);  // 12/8 looks like two bars of 6/8: only if asked for
        return [{2: '6/8', 3: '9/8', 4: '12/8'}[n], beats, starts];
      }
      const [n, starts] = findBars(cs, count(), [4, 3]);
      return [`${n}/4`, beats, starts];
    }
    const [n, compound] = METERS[want];
    if (compound !== felt) {  // change the beat, keeping the bar lines where they'd fall
      const [, starts] = findBars(cs, count(), [felt ? 2 : 3]);
      beats = regrid(beats, felt ? 2 / 3 : 1.5, starts[0]);
      beats = extend(beats, cs[0].time, Math.max(...cs.flatMap(c => c.notes.map(n => n.start))) + 1);
    }
    place(cs, beats, compound);
    return [want, beats, findBars(cs, count(), [n])[1]];
  }

  // ---------------------------------------------------------------- hands and key

  const HOME = [50, 69];  // where each hand usually plays: around D3 and A4

  /** Picks where the left hand ends for each chord. Each hand keeps to its own part of the keyboard as it moves: a guess,
   *  then three times over, notes are kept near where that hand was playing in the seconds around, and the line between the
   *  hands moves smoothly. Tuned on made-up pieces where the hands were known (about 2% of notes end up in the wrong hand). */
  function splitHands(cs) {
    const splits = range(36, 85), times = cs.map(c => c.time);
    const pitches = cs.map(c => c.notes.map(n => n.pitch).sort((a, b) => a - b));
    let guess = [];
    for (let turn = 0; turn < 4; turn++) {
      const where = [];  // each hand's usual pitch around each chord, from the last guess
      if (guess.length) {
        times.forEach((t, i) => {
          const sums = [[0, 0], [0, 0]];
          for (let j = bisectLeft(times, t - 2.5); j < bisectRight(times, t + 2.5); j++) {
            if (j === i) continue;
            const w = Math.exp(-Math.abs(times[j] - t) / 1.2);
            for (const p of pitches[j]) { const h = +(p >= guess[j]); sums[h][0] += w * p; sums[h][1] += w; }
          }
          where.push(sums.map(([a, b]) => b > .05 ? a / b : null));
        });
      }
      const costs = pitches.map((now, i) => splits.map(s => {
        const k = bisectLeft(now, s);
        let cost = .02 * Math.abs(s - 60);
        [now.slice(0, k), now.slice(k)].forEach((notes, h) => {
          if (!notes.length) return;
          cost += 2 * Math.max(0, notes.at(-1) - notes[0] - 10) + 3 * Math.max(0, notes.length - 5);  // a hand's reach
          if (where.length) {  // near where this hand has been playing, or, if it hasn't lately, near its home
            const [at, weight] = where[i][h] !== null ? [where[i][h], .6] : [HOME[h], .2];
            cost += weight * sum(notes.map(p => Math.max(0, Math.abs(p - at) - 2)));
          }
        });
        return cost;
      }));
      guess = cheapestPath(costs, .15).map(k => splits[k]);
    }
    cs.forEach((c, i) => { c.split = guess[i]; });
  }

  /** One choice per row, adding up the costs plus `move` for each step the choice shifts between rows. */
  function cheapestPath(costs, move) {
    let total = costs[0];
    const back = [];
    for (const row of costs.slice(1)) {
      const came = total.map((x, a) => [x, a]);
      for (let b = 1; b < came.length; b++) {  // the cost of moving grows evenly, so two sweeps find the cheapest way to each choice
        if (came[b - 1][0] + move < came[b][0]) came[b] = [came[b - 1][0] + move, came[b - 1][1]];
      }
      for (let b = came.length - 2; b >= 0; b--) {
        if (came[b + 1][0] + move < came[b][0]) came[b] = [came[b + 1][0] + move, came[b + 1][1]];
      }
      back.push(came.map(([, a]) => a));
      total = row.map((x, i) => x + came[i][0]);
    }
    let k = total.indexOf(Math.min(...total));
    const out = [k];
    for (const b of back.reverse()) { k = b[k]; out.push(k); }
    return out.reverse();
  }

  const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];  // Krumhansl & Kessler's key profiles
  const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  /** Sharps (positive) or flats (negative) in the key signature. */
  function findKey(notes) {
    const heard = Array(12).fill(0);
    for (const n of notes) heard[n.pitch % 12] += Math.min(1.5, n.end - n.start) + .1;
    const match = (profile, scale, tonic) => {
      const a = heard, b = range(0, 12).map(p => profile[mod(p - tonic, 12)]);
      const ma = sum(a) / 12, mb = sum(b) / 12;
      const fits = sum(heard.filter((_, p) => scale.has(mod(p - tonic, 12)))) / sum(heard);
      return 10 * fits + sum(a.map((x, i) => (x - ma) * (b[i] - mb))) /
        (Math.sqrt(sum(a.map(x => (x - ma) ** 2)) * sum(b.map(y => (y - mb) ** 2))) || 1);
    };
    const [, tonic] = most([[MAJOR, new Set([0, 2, 4, 5, 7, 9, 11]), 0], [MINOR, new Set([0, 2, 3, 5, 7, 8, 10]), 3]]
      .flatMap(([profile, scale, shift]) => range(0, 12).map(t => [match(profile, scale, t), (t + shift) % 12])));
    const sharps = tonic * 7 % 12;
    return sharps > 6 ? sharps - 12 : sharps;
  }

  const CHANGE = 1.5;  // how much better a new key must fit, in bars' worth of wrong notes, to be worth changing to

  /** The key signature of each bar. It changes only where the notes keep fitting another key better, so a borrowed chord
   *  or two stays an accidental. `bars` is each bar's notes. */
  function findKeys(bars) {
    const keys = range(0, 24).map(k => {  // 12 major, then the minor ones that share their signatures
      const minor = k >= 12, tonic = (k % 12 + (minor ? 9 : 0)) % 12, profile = minor ? MINOR : MAJOR;
      const scale = new Set(minor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11]);
      return range(0, 12).map(p => {  // what a note costs: 1 if it's not in the key, less for a minor key's raised 6th and 7th
        const step = mod(p - tonic, 12);
        return (scale.has(step) ? 0 : minor && step === 11 ? .3 : minor && step === 9 ? .6 : 1) + .05 * (6.35 - profile[step]);
      });
    });
    const costs = bars.map(notes => {
      const heard = Array(12).fill(0);
      for (const n of notes) heard[n.pitch % 12] += Math.min(1.5, n.end - n.start) + .1;
      const all = Math.max(2, sum(heard));  // a nearly empty bar says little
      return keys.map(cost => sum(heard.map((x, p) => x * cost[p])) / all);
    });
    const move = (a, b) => a === b ? 0 : a % 12 === b % 12 ? .3 : CHANGE;
    let total = costs[0];
    const back = [];
    for (const row of costs.slice(1)) {
      const from = row.map((_, b) => least(range(0, 24), a => total[a] + move(a, b)));
      total = row.map((x, b) => x + total[from[b]] + move(from[b], b));
      back.push(from);
    }
    let k = least(range(0, 24), a => total[a]);
    const path = [k % 12];
    for (const from of back.reverse()) { k = from[k]; path.unshift(k % 12); }
    if (path.every(x => x === path[0])) return Array(bars.length).fill(findKey(bars.flat()));
    let last = 0;
    return path.map(major => {
      let key = major * 7 % 12;
      if (key > 6 || (key === 6 && last < 0)) key -= 12;  // six sharps, or six flats after flats
      return last = key;
    });
  }

  /** Note name, sharps or flats on it, and octave, as they'd be written in this key. */
  function spell(pitch, key) {
    const fifths = key - 3 + mod(pitch * 7 - key + 3, 12);  // on the circle of fifths, where C is 0
    const alter = div(fifths + 1, 7);
    return ['FCGDAEB'[mod(fifths + 1, 7)], alter, div(pitch - alter, 12) - 1];
  }

  // ---------------------------------------------------------------- writing it down

  /** One hand's part. Each chord lasts until that hand's next one, or until it stopped sounding if that was much earlier. */
  function line(cs, beats, right) {
    const parts = new Map();
    for (const c of cs) {
      const mine = c.notes.filter(n => (n.pitch >= c.split) === right);
      if (mine.length) { if (!parts.has(c.at)) parts.set(c.at, []); parts.get(c.at).push(...mine); }
    }
    const spots = [...parts.keys()].sort((a, b) => a - b);
    return spots.map((at, i) => {
      const stop = Math.max(...parts.get(at).map(n => n.end));
      const b = Math.max(0, Math.min(beats.length - 2, bisectRight(beats, stop) - 1));
      let end = Math.max(at + Q, Math.ceil((b + (stop - beats[b]) / (beats[b + 1] - beats[b])) - .25) * Q);  // whole beats
      if (i + 1 < spots.length) end = spots[i + 1] - end <= Q ? spots[i + 1] : div(end, Q) * Q;
      return {start: at, end: Math.max(end, at + 1), pitches: [...new Set(parts.get(at).map(n => n.pitch))].sort((a, b) => a - b)};
    });
  }

  const COMPOUND = {2: ['16th', 0], 4: ['eighth', 0], 6: ['eighth', 1], 8: ['quarter', 0], 12: ['quarter', 1], 24: ['half', 1], 48: ['whole', 1]};
  const NAMES = {3: ['16th', 0], 6: ['eighth', 0], 9: ['eighth', 1], 12: ['quarter', 0], 18: ['quarter', 1], 24: ['half', 0],
    36: ['half', 1], 48: ['whole', 0], 4: ['eighth', 0], 8: ['quarter', 0]};

  /** Cuts a stretch within one bar into lengths that can be written, keeping the beats easy to see. */
  function pieces(start, end, meter, compound = false) {
    const out = [];
    while (start < end) {
      const into = start % Q, left = end - start;
      let size;
      if (compound) {  // a beat is three eighths of 4 ticks
        if (into === 0 && left >= Q) size = meter === 4 && start === 0 && left >= 48 ? 48 : left >= 24 && start % 24 === 0 ? 24 : Q;
        else if (into === 0) size = left >= 8 ? 8 : left;
        else if (into % 4 === 0) size = Math.min(left, into === 4 ? 8 : 4);
        else size = 2;
        if (!(size in COMPOUND)) throw new Problem(`a note came out ${size} long`);
      } else {
        if (into === 0) {
          size = [48, 36, 24, 12].find(s => s <= left && !(s === 24 && meter === 4 && start % 24)) || left;
          if (left >= 18 && left < 24 && left % Q === 6) size = 18;
        } else if (into === 6 && left >= 12 && left % 6 === 0 && !(meter === 4 && start % 24 === 18)) {
          size = 12;  // off the beat, but easy to read
        } else size = Math.min(left, Q - into);
        if (!(size in NAMES)) throw new Problem(`a note came out ${size} long`);  // rather than go on forever
      }
      out.push([start, start + size]);
      start += size;
    }
    return out;
  }

  const ACCIDENTALS = {'-2': 'flat-flat', '-1': 'flat', 0: 'natural', 1: 'sharp', 2: 'double-sharp'};

  /** One staff of one bar. Each note's id says when it starts, in ticks from `zero`, so the page can follow along. */
  function barXml(events, lo, hi, staff, key, compound = false, zero = 0) {
    const names = compound ? COMPOUND : NAMES;
    const signed = new Map([...[...'FCGDAEB'.slice(0, Math.max(0, key))].map(s => [s, 1]), ...[...'BEADGCF'.slice(0, Math.max(0, -key))].map(s => [s, -1])]);
    const marked = new Map();  // what a sharp, flat or natural earlier in the bar has made of a line
    const size = hi - lo, meter = div(size, Q);
    const segments = [];  // start, end, pitches, tied from, tied to
    let at = lo;
    for (const e of events) {
      if (e.end <= lo || e.start >= hi) continue;
      const a = Math.max(e.start, lo), b = Math.min(e.end, hi);
      for (const [s, t] of pieces(at - lo, a - lo, meter, compound)) segments.push([s, t, [], false, false]);
      for (const [s, t] of pieces(a - lo, b - lo, meter, compound)) segments.push([s, t, e.pitches, s + lo > e.start, t + lo < e.end]);
      at = b;
    }
    if (at === lo) return `<note><rest measure="yes"/><duration>${size}</duration><voice>${staff}</voice><staff>${staff}</staff></note>`;
    for (const [s, t] of pieces(at - lo, hi - lo, meter, compound)) segments.push([s, t, [], false, false]);

    const threes = new Set(compound ? [] : segments.filter(([s, t]) => [4, 8].includes(s % Q) || [4, 8].includes(t % Q)).map(([s]) => div(s, Q)));
    const short = new Set(segments.filter(([s, t]) => (t - s) % 6 && !threes.has(div(s, Q))).map(([s]) => div(s, Q)));
    const group = s => {  // what's joined by a beam: a beat, or two when they're plain eighth notes
      const b = div(s, Q), pair = b - b % 2;
      return meter === 4 && !compound && !(threes.has(pair) || threes.has(pair + 1) || short.has(pair) || short.has(pair + 1)) ? pair : b;
    };
    const out = [];
    segments.forEach(([s, t, pitches, tiedFrom, tiedTo], i) => {
      const triplet = threes.has(div(s, Q)) && [4, 8].includes(t - s);
      const [kind, dots] = names[t - s];
      const joins = (j, level) => {
        if (!(j >= 0 && j < segments.length) || !segments[j][2].length) return false;
        const longest = level === 1 ? 6 : 3, sizeJ = segments[j][1] - segments[j][0];
        let small = sizeJ <= longest || (level === 1 && sizeJ === 9 && !compound);
        if (threes.has(div(segments[j][0], Q))) small = level === 1 && sizeJ === 4;
        return small && group(segments[j][0]) === group(s);
      };
      let beams = '';
      for (const level of [1, 2]) {
        if (pitches.length && joins(i, level)) {
          const prev = joins(i - 1, level), next = joins(i + 1, level);
          let word = prev && next ? 'continue' : prev ? 'end' : next ? 'begin' : null;
          if (level === 2 && !word && beams.includes('beam')) word = joins(i - 1, 1) ? 'backward hook' : 'forward hook';
          if (word) beams += `<beam number="${level}">${word}</beam>`;
        }
      }
      let notation = '';
      if (triplet) {
        if (s % Q === 0) notation += '<tuplet type="start" bracket="yes"/>';
        if (t % Q === 0) notation += '<tuplet type="stop"/>';
      }
      (pitches.length ? pitches : [null]).forEach((pitch, k) => {
        let body = '<rest/>', ties = '', marks = k === 0 ? notation : '', sign = '';
        if (pitch !== null) {
          const [step, alter, octave] = spell(pitch, key), line = step + octave;
          if (!tiedFrom && (marked.has(line) ? marked.get(line) : signed.get(step) ?? 0) !== alter) {
            marked.set(line, alter);
            sign = `<accidental>${ACCIDENTALS[alter]}</accidental>`;
          }
          body = `<pitch><step>${step}</step>` + (alter ? `<alter>${alter}</alter>` : '') + `<octave>${octave}</octave></pitch>`;
          for (const [yes, word] of [[tiedFrom, 'stop'], [tiedTo, 'start']]) {
            if (yes) { ties += `<tie type="${word}"/>`; marks += `<tied type="${word}"/>`; }
          }
        }
        out.push(`<note id="j${lo + s - zero}-${staff}-${k}">` + (k ? '<chord/>' : '') + body + `<duration>${t - s}</duration>${ties}<voice>${staff}</voice><type>${kind}</type>`
          + '<dot/>'.repeat(dots) + sign
          + (triplet ? '<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>' : '')
          + `<staff>${staff}</staff>` + (k === 0 ? beams : '') + (marks ? `<notations>${marks}</notations>` : '') + '</note>');
      });
    });
    return out.join('');
  }

  const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const decimal = x => Number.isInteger(x) ? x.toFixed(1) : String(x);  // 117.0, as a tempo is usually written

  /** What was played, as music: chords on beats, bars, hands and keys. */
  function understand(notes, meter = null, shift = 0, speed = 1) {
    if (!notes.length) throw new Problem('there are no notes in it');
    if (notes.at(-1).start > LONGEST) throw new Problem(`it’s longer than ${LONGEST / 60} minutes`);
    const cs = chords(notes);
    const [inTwos, twos] = findBeats(cs), [inThrees, threes] = findBeats(cs, THREES);
    const felt = inThrees < inTwos - 1;  // the beat divides into three
    let beats = changeSpeed(extend(felt ? threes : twos, cs[0].time, notes.at(-1).start + 1), speed);
    beats = extend(beats, cs[0].time, notes.at(-1).start + 1);
    let signature, starts;
    [signature, beats, starts] = findMeter(cs, beats, meter, felt);
    const [inBar, compound] = METERS[signature];
    splitHands(cs);
    const first = div(cs[0].at, Q), last = div(cs.at(-1).at, Q);
    starts = starts.map(b => b + shift);
    while (starts[0] > first) starts.unshift(starts[0] - inBar);  // the notes before the first full bar go in a partly empty one
    while (starts.at(-1) <= last) starts.push(starts.at(-1) + inBar);
    starts = starts.filter(b => b > last || b + inBar > first).map(b => b * Q);
    starts = starts.slice(0, starts.findIndex(b => b > cs.at(-1).at) + 1);
    const barOf = cs.map(c => bisectRight(starts, c.at) - 1);
    const keys = findKeys(starts.slice(1).map((_, i) => cs.filter((c, j) => barOf[j] === i).flatMap(c => c.notes)));
    return {cs, beats, starts, keys, barOf, signature, inBar, compound};
  }

  /** The sheet music for a MIDI file (its bytes), and what was guessed. The rest correct a wrong guess: the time signature
   *  ("6/8"), beats to move the bar lines by, and twice (2) or half (.5) as many beats. */
  function make(bytes, title = '', meter = null, shift = 0, speed = 1) {
    const {cs, beats, starts, keys, signature, inBar, compound} = understand(read(bytes), meter, shift, speed);
    const hands = [true, false].map(right => line(cs, beats, right));
    for (const h of hands) for (const e of h) e.end = Math.min(e.end, starts.at(-1));
    const bpm = round(60 / median(beats.slice(1).map((b, i) => b - beats[i])));

    const xml = ['<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
      + '"http://www.musicxml.org/dtds/partwise.dtd">\n<score-partwise version="4.0">'
      + `<work><work-title>${escape(title)}</work-title></work><identification><encoding><software>Jamcorder</software></encoding></identification>`
      + '<part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">'];
    let before = null;
    for (let i = 0; i + 1 < starts.length; i++) {
      const lo = starts[i], hi = starts[i + 1], key = keys[i], newKey = i > 0 && key !== keys[i - 1];
      xml.push(`\n<measure number="${i + 1}">`);
      const time = hi - lo !== before
        ? `<time><beats>${div(hi - lo, Q) * (compound ? 3 : 1)}</beats><beat-type>${compound ? 8 : 4}</beat-type></time>` : '';
      before = hi - lo;
      if (i === 0) {
        xml.push(`<attributes><divisions>${compound ? 8 : Q}</divisions><key><fifths>${key}</fifths></key>${time}`
          + '<staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'
          + '<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>'
          + (compound ? '<beat-unit-dot/>' : '') + `<per-minute>${bpm}</per-minute></metronome></direction-type>`
          + `<sound tempo="${compound ? decimal(bpm * 1.5) : bpm}"/></direction>`);
      } else if (time || newKey) {
        const sign = newKey ? `<key><cancel>${keys[i - 1]}</cancel><fifths>${key}</fifths></key>` : '';
        xml.push(`<attributes>${sign}${time}</attributes>`);
      }
      xml.push(barXml(hands[0], lo, hi, 1, key, compound, starts[0]));
      xml.push(`<backup><duration>${hi - lo}</duration></backup>`);
      xml.push(barXml(hands[1], lo, hi, 2, key, compound, starts[0]));
      if (i + 2 < starts.length && keys[i + 1] !== key) xml.push('<barline location="right"><bar-style>light-light</bar-style></barline>');
      xml.push('</measure>');
    }
    xml.push('\n</part></score-partwise>\n');
    // To follow along while it plays: when each beat was played, and where bars start, in ticks from the first bar.
    const timing = {beats: beats.map(b => Number(b.toFixed(3))), start: starts[0], bars: starts.map(b => b - starts[0]), per_beat: Q};
    return {xml: xml.join(''), meter: signature, beats_in_bar: inBar, bpm, key: keys[0], keys, bars: starts.length - 1, timing};
  }

  /** The same, for a page: a reason in words if it can't be done. */
  function write({midi, title, meter, shift, speed}) {
    try {
      return make(new Uint8Array(midi), title, meter || null, shift || 0, speed || 1);
    } catch (e) {
      const why = e instanceof Problem ? e.message : e instanceof RangeError ? 'it’s too much to write down' : 'something went wrong';
      return {error: `Couldn’t write this one down: ${why}.`};
    }
  }

  return {make, write, read, understand, Q, chords, splitHands, findKeys, METERS, Problem};
})();

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {  // working in the background for a page
  onmessage = e => postMessage({id: e.data.id, ...Sheet.write(e.data)});
} else if (typeof module !== 'undefined') {
  module.exports = Sheet;
  if (require.main === module) {  // node sheet.js FILE.mid TITLE METER SHIFT SPEED (METER like 6/8, or 0 to guess it)
    const [file, title = '', meter = '0', shift = '0', speed = '1'] = process.argv.slice(2);
    try {
      const out = Sheet.make(require('fs').readFileSync(file), title, meter in Sheet.METERS ? meter : null, +shift, +speed);
      process.stdout.write(JSON.stringify(out));
    } catch (e) {
      process.stderr.write((e instanceof Sheet.Problem ? e.message : e.stack) + '\n');
      process.exit(1);
    }
  }
}
