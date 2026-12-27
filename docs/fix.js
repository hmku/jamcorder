// Finds likely mistakes in a recording, and makes a cleaned-up copy. It only ever suggests: the page shows each one, and
// the original file isn't touched. Finding runs in the background (this file is also a Web Worker); making the copy is quick.
//
// Slips: keys brushed by accident, and the same key bouncing. Wrong notes: where a passage comes more than once and this
// time a note is a step or two off, or where a lone note doesn't belong to the key or anything near it. Timing: how far each note is
// from its beat, after evening out the beat itself. Loudness: notes that stick out from others in the same part.
if (typeof importScripts === 'function') importScripts('sheet.js' + location.search, 'midi.js' + location.search);
const Fix = (() => {
  const sheet = () => typeof Sheet !== 'undefined' ? Sheet : require('./sheet.js');
  const midi = () => typeof Midi !== 'undefined' ? Midi : require('./midi.js');
  const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
  const mod = (a, b) => ((a % b) + b) % b;

  /** The notes as the keys were pressed (the pedal aside), in order, and every other message. Times in seconds. */
  function parse(bytes) {
    const {perBeat, events, end} = midi().read(bytes), sec = t => t / perBeat / 2;  // our files are always 120 beats a minute
    const notes = [], others = [], held = new Map();
    for (const [tick, data] of events) {
      const kind = data[0] & 0xf0, key = (data[0] & 15) * 128 + data[1], t = sec(tick);
      if (kind === 0x90 && data[2]) {
        if (held.has(key)) held.get(key).end = t;
        const n = {id: notes.length, start: t, end: null, pitch: data[1], velocity: data[2], channel: data[0] & 15};
        held.set(key, n);
        notes.push(n);
      } else if (kind === 0x90 || kind === 0x80) {
        if (held.has(key)) { held.get(key).end = t; held.delete(key); }
      } else others.push({t, data});
    }
    for (const n of held.values()) n.end = sec(end);
    return {notes, others};
  }

  /** Suggested fixes, and where each note would go with perfectly even timing and loudness. */
  function find(bytes) {
    const {notes} = parse(bytes), sounding = sheet().read(bytes);  // the same notes; these ring on with the pedal
    if (!notes.length) throw new Error('empty');
    const music = sheet().understand(sounding), Q = sheet().Q;
    const chordOf = new Map();
    for (const c of music.cs) for (const n of c.notes) chordOf.set(sounding.indexOf(n), c);
    const fixes = [...slips(notes), ...wrong(notes, music, chordOf, Q)];
    const taken = new Set();
    const list = fixes.sort((a, b) => b.sure - a.sure).filter(f => !taken.has(f.id) && taken.add(f.id)).sort((a, b) => a.at - b.at);
    return {fixes: list, anchors: even(music, Q), levels: levels(notes, chordOf, new Set(list.filter(f => !f.to).map(f => f.id))),
      flats: music.keys.map(k => k < 0), bars: music.keys.length};
  }

  /** Brushed keys: much quieter and shorter than the note next to them struck at the same moment. And bounces. */
  function slips(notes) {
    const out = [];
    for (const n of notes) {
      const length = n.end - n.start;
      for (let j = Math.max(0, n.id - 12); j < Math.min(notes.length, n.id + 13); j++) {
        const o = notes[j], apart = Math.abs(o.start - n.start), step = Math.abs(o.pitch - n.pitch);
        if (o === n) continue;
        if (step >= 1 && step <= 2 && apart < .07 && length < .16 && o.end - o.start > 1.4 * length
            && n.velocity < (step === 1 ? .72 : .5) * o.velocity) {
          out.push({kind: 'brush', id: n.id, at: n.start, pitch: n.pitch, near: o.pitch, sure: .9});
          break;
        }
        if (step === 0 && length < .2 && n.start > o.start && n.start - o.start < .13 && n.start - o.end < .06 && n.velocity < .75 * o.velocity) {
          out.push({kind: 'bounce', id: n.id, at: n.start, pitch: n.pitch, near: o.pitch, sure: .85});
          break;
        }
      }
    }
    return out;
  }

  /** Notes that are probably wrong, and what was probably meant. */
  function wrong(notes, music, chordOf, Q) {
    const out = [], spots = new Map();  // time in the music -> pitches there
    for (const n of notes) {
      const at = chordOf.get(n.id).at;
      if (!spots.has(at)) spots.set(at, new Map());
      spots.get(at).set(n.pitch, n);
    }
    const times = [...spots.keys()].sort((a, b) => a - b), last = times.at(-1);
    // How alike the music is `lag` ticks away, around each spot, leaving the spot itself out.
    const REACH = 8 * Q, same = new Map();
    for (let lag = 4 * Q; lag <= last; lag += Q) {
      const hits = times.map(t => {
        const here = spots.get(t), there = spots.get(t + lag);
        let both = 0;
        if (there) for (const p of here.keys()) if (there.has(p)) both++;
        return [both, here.size + (there?.size || 0)];
      });
      if (hits.reduce((s, [b]) => s + b, 0) < 12) continue;
      times.forEach((t, i) => {
        let both = 0, all = 0, seen = 0;
        for (let j = i - 1; j >= 0 && times[j] >= t - REACH; j--) { both += hits[j][0]; all += hits[j][1]; seen += spots.get(times[j]).size; }
        for (let j = i + 1; j < times.length && times[j] <= t + REACH; j++) { both += hits[j][0]; all += hits[j][1]; seen += spots.get(times[j]).size; }
        if (seen < 12 || 2 * both / all < .55) return;
        for (const [a, b] of [[t, t + lag], [t + lag, t]]) { if (!same.has(a)) same.set(a, new Set()); same.get(a).add(b); }
      });
    }
    const inKey = (p, key) => mod(p * 7 - key + 1, 12) < 7;  // on the circle of fifths, the seven from F# side to Bb side
    const heard = (t0, t1, not) => { const h = Array(12).fill(0); for (const n of notes) if (n.id !== not && n.start > t0 && n.start < t1) h[n.pitch % 12]++; return h; };
    const all = heard(-1, Infinity);
    for (const n of notes) {
      const c = chordOf.get(n.id), at = c.at, here = spots.get(at), key = music.keys[Math.max(0, music.barOf[music.cs.indexOf(c)])] ?? 0;
      const others = [...(same.get(at) || [])].map(t => spots.get(t)).filter(Boolean);
      if (others.length) {
        const agree = others.filter(o => o.has(n.pitch)).length;
        const meant = [-1, 1, -2, 2].map(d => [others.filter(o => o.has(n.pitch + d) && !here.has(n.pitch + d)).length, n.pitch + d])
          .reduce((a, b) => b[0] > a[0] ? b : a);
        const odd = !inKey(n.pitch, key) && inKey(meant[1], key);
        if (!agree && (meant[0] >= 2 && meant[0] >= .6 * others.length || meant[0] >= 1 && others.length === 1 && odd)) {
          out.push({kind: 'repeat', id: n.id, at: n.start, pitch: n.pitch, to: meant[1], times: meant[0], 
            sure: meant[0] >= 2 && (odd || Math.abs(meant[1] - n.pitch) === 1 && inKey(meant[1], key)) ? .8 : .5});  // a whole step may well be a variation
          continue;
        }
        if (agree) continue;  // played the same way elsewhere: meant
      }
      // A stray: out of the key and not heard anywhere near (or barely, if it's a half step from something else sounding).
      if (inKey(n.pitch, key)) continue;
      const near = heard(n.start - 8, n.start + 8, n.id);
      
      const rubs = notes.filter(o => o !== n && o.start < n.start + .06 && o.end > n.start + .05 && [1, 11, 13].includes(Math.abs(o.pitch - n.pitch)));
      if (all[n.pitch % 12] > 4) continue;  // it keeps coming back: meant
      if (near[n.pitch % 12] > (rubs.length ? 1 : 0)) continue;
      const step = [-1, 1].map(d => [here.has(n.pitch + d) || !inKey(n.pitch + d, key) ? -1 : near[mod(n.pitch + d, 12)], n.pitch + d]).reduce((a, b) => b[0] > a[0] ? b : a);
      if (step[0] >= 3) out.push({kind: 'clash', id: n.id, at: n.start, pitch: n.pitch, to: step[1], sure: .4});
    }
    return out;
  }

  /** Where chords would fall if the beat were even: pairs of [time played, time on the beat]. The tempo may still drift. */
  function even({cs, beats}, Q) {
    const gaps = beats.slice(1).map((b, i) => b - beats[i]), smooth = beats.map((b, i) => {
      const at = [[0, b]];  // the beats around, up to a pause or a sudden change of speed
      for (const way of [-1, 1]) {
        for (let k = 1; k <= 4; k++) {
          const g = gaps[way < 0 ? i - k : i + k - 1], usual = median(gaps.slice(Math.max(0, i - 6), i + 6));
          if (g === undefined || g > 1.35 * usual || g < .7 * usual) break;
          at.push([way * k, beats[i + way * k]]);
        }
      }
      if (at.length < 4) return b;
      const w = at.map(([x]) => 1 - Math.abs(x) / 5.5), W = w.reduce((a, x) => a + x, 0);  // a line through them
      const mx = at.reduce((s, [x], k) => s + w[k] * x, 0) / W, my = at.reduce((s, [, y], k) => s + w[k] * y, 0) / W;
      const slope = at.reduce((s, [x, y], k) => s + w[k] * (x - mx) * (y - my), 0) / at.reduce((s, [x], k) => s + w[k] * (x - mx) ** 2, 0);
      return my - slope * mx;
    });
    const out = [];
    let before = -1;
    for (const c of cs) {
      if (c.at <= before) continue;  // an ornament squeezed onto the same spot: it moves along with its neighbors
      const x = c.at / Q, i = Math.max(0, Math.min(beats.length - 2, Math.floor(x)));
      const to = smooth[i] + (x - i) * (smooth[i + 1] - smooth[i]);
      if (Math.abs(to - c.time) > .13 || (out.length && to < out.at(-1)[1] + .03)) continue;  // so far off that the beat is probably misread
      before = c.at;
      out.push([c.time, to]);
    }
    return out;
  }

  /** How loud each note would be if it matched the notes around it in the same part (top, middle or bass). */
  function levels(notes, chordOf, skip) {
    const part = notes.map(n => {
      const all = chordOf.get(n.id).notes.map(o => o.pitch);
      return n.pitch < chordOf.get(n.id).split ? 0 : n.pitch === Math.max(...all) ? 2 : 1;
    });
    return notes.map((n, i) => {
      const near = [];
      for (let j = i; j >= 0 && notes[j].start > n.start - 3; j--) if (j !== i && part[j] === part[i] && !skip.has(j)) near.push(notes[j].velocity);
      for (let j = i + 1; j < notes.length && notes[j].start < n.start + 3; j++) if (part[j] === part[i] && !skip.has(j)) near.push(notes[j].velocity);
      return near.length < 4 ? n.velocity : median(near);
    });
  }

  /** The cleaned-up recording. `accept` is the ids of the fixes to make; timing and loudness go from 0 (as played) to 1. */
  function apply(bytes, plan, {accept = [], timing = 0, loudness = 0}, name = '') {
    const {notes, others} = parse(bytes), chosen = new Map(plan.fixes.filter(f => accept.includes(f.id)).map(f => [f.id, f]));
    const anchors = plan.anchors.map(([from, to]) => [from, from + (to - from) * timing]);
    const move = t => {  // everything between two chords, like the pedal, moves along with them
      if (!anchors.length || !timing) return t;
      let lo = 0, hi = anchors.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (anchors[m][0] <= t) lo = m + 1; else hi = m; }
      const a = anchors[lo - 1], b = anchors[lo];
      if (!a || !b) { const [from, to] = a || b; return Math.max(0, t + to - from); }
      return a[1] + (t - a[0]) * (b[1] - a[1]) / (b[0] - a[0]);
    };
    const out = [];
    for (const n of notes) {
      const f = chosen.get(n.id);
      if (f && f.to === undefined) continue;
      const off = n.velocity - plan.levels[n.id], extra = Math.sign(off) * Math.max(0, Math.abs(off) - 6);  // small differences are the playing
      const start = move(n.start);
      out.push({...n, pitch: f ? f.to : n.pitch, start, end: Math.max(start + .02, move(n.end)),
        velocity: Math.max(1, Math.min(127, Math.round(n.velocity - extra * loudness)))});
    }
    const lastOf = new Map(), {PER_SEC} = midi(), events = others.map(({t, data}) => [Math.round(move(t) * PER_SEC), 1, data]);
    for (const n of [...out].sort((a, b) => a.start - b.start)) {  // the same key again: let go of it first
      const key = n.channel * 128 + n.pitch, o = lastOf.get(key);
      if (o && o.end > n.start - .005) o.end = Math.max(o.start + .005, n.start - .005);
      lastOf.set(key, n);
    }
    for (const n of out) {
      events.push([Math.round(n.start * PER_SEC), 2, [0x90 | n.channel, n.pitch, n.velocity]]);
      events.push([Math.max(Math.round(n.start * PER_SEC) + 1, Math.round(n.end * PER_SEC)), 0, [0x80 | n.channel, n.pitch, 0]]);
    }
    events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return midi().write(events.map(([tick, , data]) => [tick, data]), name);
  }

  return {find, apply, parse};
})();
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  onmessage = e => {
    let got;
    try { got = Fix.find(new Uint8Array(e.data.midi)); } catch { got = {error: 'Couldn’t check this one.'}; }
    postMessage({id: e.data.id, ...got});
  };
} else if (typeof module !== 'undefined') module.exports = Fix;
