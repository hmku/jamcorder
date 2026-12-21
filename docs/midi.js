// Reading, writing and cutting MIDI files in the page, in the same shape as the recorder on the Mac makes them:
// one track, 480 ticks a beat at 120 beats a minute, so 960 ticks a second.
const Midi = (() => {
  const PER_BEAT = 480, TEMPO = 500000, PER_SEC = PER_BEAT * 1e6 / TEMPO;
  const round = x => { const f = Math.floor(x), d = x - f; return d > .5 ? f + 1 : d < .5 ? f : f % 2 === 0 ? f : f + 1; };
  const varlen = n => { const out = [n & 127]; while ((n = Math.floor(n / 128))) out.unshift((n & 127) | 128); return out; };
  const text = s => [...new TextEncoder().encode(s)];

  /** A MIDI file from [tick, [status, data…]] pairs in order, with an optional track name. */
  function write(events, name = '') {
    const track = [];
    if (name) track.push(0, 0xff, 0x03, ...varlen(text(name).length), ...text(name));
    track.push(0, 0xff, 0x51, 3, TEMPO >> 16, (TEMPO >> 8) & 255, TEMPO & 255);
    let before = 0;
    for (const [tick, data] of events) {
      track.push(...varlen(Math.max(0, tick - before)), ...data);
      before = Math.max(before, tick);
    }
    track.push(0, 0xff, 0x2f, 0);
    const size = track.length;
    return new Uint8Array([...text('MThd'), 0, 0, 0, 6, 0, 0, 0, 1, PER_BEAT >> 8, PER_BEAT & 255,
      ...text('MTrk'), size >>> 24, (size >> 16) & 255, (size >> 8) & 255, size & 255, ...track]);
  }

  /** The channel messages of a file as [tick, [status, data…]], all tracks merged, and the tick where it ends. */
  function read(bytes) {
    let p = 0;
    const byte = () => { if (p >= bytes.length) throw new Error('cut short'); return bytes[p++]; };
    const word = n => { let x = 0; for (let i = 0; i < n; i++) x = x * 256 + byte(); return x; };
    const tag = () => String.fromCharCode(byte(), byte(), byte(), byte());
    const number = () => { let x = 0, b; do { b = byte(); x = x * 128 + (b & 127); } while (b & 128); return x; };
    if (tag() !== 'MThd') throw new Error('not MIDI');
    const size = word(4), start = p;
    word(2);
    const tracks = word(2), perBeat = word(2);
    p = start + size;
    const all = [];
    let end = 0;
    for (let t = 0; t < tracks && p < bytes.length; t++) {
      const name = tag(), length = word(4), stop = p + length;
      if (name !== 'MTrk') { p = stop; t--; continue; }
      let tick = 0, status = null;
      while (p < stop) {
        tick += number();
        let first = byte(), data = null;
        if (first < 0x80) { data = first; first = status; } else if (first !== 0xff) status = first;
        if (first === 0xff) { byte(); const n = number(); p += n; } else if (first === 0xf0 || first === 0xf7) { const n = number(); p += n; }
        else if (first !== null) {
          const kind = first & 0xf0, a = data ?? byte();
          all.push([tick, kind === 0xc0 || kind === 0xd0 ? [first, a] : [first, a, byte()]]);
        }
        end = Math.max(end, tick);
      }
      p = stop;
    }
    all.sort((a, b) => a[0] - b[0]);
    return {perBeat, events: all, end};
  }

  /** The part of one of our recordings between two times (seconds), without its title (which has the date). */
  function cut(bytes, from, to) {
    const {events, end} = read(bytes), lo = round(from * PER_SEC), hi = round(to * PER_SEC);
    const state = new Map(), out = [], held = [];  // held: a list, since a key can be struck again before its release arrives
    for (const [t, data] of events) {
      if (t >= hi) continue;
      const kind = data[0] & 0xf0, channel = data[0] & 15, isNote = kind === 0x80 || kind === 0x90;
      if (t < lo) {  // pedal, instrument and so on already set when the clip starts
        if (!isNote && kind !== 0xa0) state.set(`${kind}.${channel}.${kind === 0xb0 ? data[1] : ''}`, data);
        continue;
      }
      if (isNote) {
        const key = channel * 128 + data[1];
        if (kind === 0x90 && data[2] > 0) held.push(key);
        else if (held.includes(key)) held.splice(held.indexOf(key), 1);
        else continue;  // its note started before the clip
      }
      out.push([t - lo, data]);
    }
    const last = Math.min(hi, end) - lo;
    held.sort((a, b) => a - b);
    return write([...[...state.values()].map(d => [0, d]), ...out, ...held.map(k => [last, [0x80 | (k >> 7), k & 127, 0]])]);
  }

  /** A clip as text that fits in a link. index.html unpacks it; "1" is the format version. */
  async function pack(bytes, from, to) {
    const squeezed = await new Response(new Blob([cut(bytes, from, to)]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer();
    let s = '';
    for (const b of new Uint8Array(squeezed)) s += String.fromCharCode(b);
    return '1.' + btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  return {PER_SEC, round, write, read, cut, pack};
})();
if (typeof module !== 'undefined') module.exports = Midi;
