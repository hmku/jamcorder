// Recording in the browser, for anyone without the Mac app: listens to keyboards over Web MIDI (Chrome, Edge, Firefox and
// Chrome on Android; not iPhones) and keeps recordings in this browser. The same rules as the recorder on the Mac.
const Recorder = (() => {
  const IDLE = 10, MAX_HOLD = 60;  // seconds of quiet that end a recording, and of quiet with a key still held
  const MIN_NOTES = 3;  // fewer is a key bumped by accident

  /** Pure session logic, as on the Mac: feed it messages with their times in seconds. */
  class Sessions {
    constructor() { this.session = null; this.pedal = new Map(); }  // pedal: last sustain per channel, replayed at the start

    feed(t, data, device = '') {
      const kind = data[0] & 0xf0, channel = data[0] & 15;
      if (data[0] >= 0xf0 || data.length < 2) return;  // clock and the like would keep a recording going forever
      const on = kind === 0x90 && data[2] > 0, off = kind === 0x80 || (kind === 0x90 && !on), pedal = kind === 0xb0 && data[1] === 64;
      if (pedal) this.pedal.set(channel, data[2]);
      if (!this.session) {
        if (!on) return;  // pedal fiddling alone doesn't start a recording
        this.session = {wall: new Date(performance.timeOrigin + t * 1000), start: t, device, events: [], held: new Set(), sustain: false, notes: 0, last: t};
        for (const [ch, v] of this.pedal) if (v >= 64) { this.session.events.push([t, [0xb0 | ch, 64, v]]); this.session.sustain = true; }
      }
      const s = this.session;
      s.events.push([t, [...data]]);
      s.last = t;
      if (on) { s.notes++; s.held.add(channel * 128 + data[1]); }
      else if (off) s.held.delete(channel * 128 + data[1]);
      else if (pedal) s.sustain = data[2] >= 64;
    }

    /** Ends the recording if it has gone quiet: then its index entry and file. */
    tick(now) {
      const s = this.session;
      if (!s) return null;
      const quiet = now - s.last, sounding = s.held.size > 0 || s.sustain;
      // A chord still held or pedalled keeps ringing: leave it time to fade before the file releases it.
      if ((quiet >= IDLE && !sounding) || quiet >= MAX_HOLD) return this.close(s.last + Math.min(quiet, sounding ? 15 : 1));
      return null;
    }

    close(end) {
      const s = this.session;
      this.session = null;
      return s && s.notes >= MIN_NOTES ? Sessions.save(s, end ?? s.last + 1) : null;
    }

    static save(s, end) {
      const pad = n => String(n).padStart(2, '0'), w = s.wall;
      const day = `${w.getFullYear()}-${pad(w.getMonth() + 1)}-${pad(w.getDate())}`, clock = `${pad(w.getHours())}:${pad(w.getMinutes())}`;
      const tick = t => Midi.round((t - s.start) * Midi.PER_SEC);
      const events = s.events.map(([t, d]) => [tick(t), d]), last = Math.max(0, ...events.map(e => e[0]), tick(end));
      for (const k of [...s.held].sort((a, b) => a - b)) events.push([last, [0x80 | (k >> 7), k & 127, 0]]);  // release what's still held
      if (s.sustain) for (const ch of new Set(s.events.map(([, d]) => d[0] & 15))) events.push([last, [0xb0 | ch, 64, 0]]);
      return {
        entry: {file: `${day.slice(0, 4)}/${day.slice(5, 7)}/${day}_${clock.replace(':', '-')}-${pad(w.getSeconds())}.mid`,
          start: `${day}T${clock}:${pad(w.getSeconds())}`, duration_s: Math.round((end - s.start) * 10) / 10, notes: s.notes, device: s.device},
        midi: Midi.write(events, `Jam ${day} ${clock}`),
      };
    }
  }

  // ---------------------------------------------------------------- keeping recordings in this browser

  let db = null;
  const open = () => db ??= new Promise((done, fail) => {
    const r = indexedDB.open('jamcorder', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('recordings', {keyPath: 'file'}); r.result.createObjectStore('unfinished'); };
    r.onsuccess = () => done(r.result);
    r.onerror = () => { db = null; fail(r.error); };
  });
  async function store(name, mode, work) {
    const t = (await open()).transaction(name, mode), s = t.objectStore(name), out = work(s);
    return new Promise((done, fail) => {
      t.oncomplete = () => done(out?.result);
      t.onerror = t.onabort = () => fail(t.error);
    });
  }
  const news = typeof document !== 'undefined' && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('jamcorder') : null;  // tells other tabs
  let changed = () => {};
  if (news) news.onmessage = () => changed();

  const Saved = {
    async all() { return (await store('recordings', 'readonly', s => s.getAll())) || []; },
    /** Keeps a cleaned-up copy next to the recording it came from. */
    async copy(r, midi) {
      const names = new Set((await this.all()).map(x => x.file)), stem = r.file.replace(/\.mid$/, '');
      let n = 1;
      while (names.has(`${stem}-clean${n > 1 ? n : ''}.mid`)) n++;
      const {midi: _, star, ...entry} = r;
      await this.add({entry: {...entry, file: `${stem}-clean${n > 1 ? n : ''}.mid`, notes: midi.notes, from: r.file}, midi: midi.bytes});
    },
    async add({entry, midi}) {
      await store('recordings', 'readwrite', s => s.put({...entry, midi: new Blob([midi], {type: 'audio/midi'})}));
      news?.postMessage('changed');
      changed();
      navigator.storage?.persist?.().catch(() => {});  // ask the browser not to clear them to make space
    },
    /** Stars it or sets its note: {star} or {note}. */
    async mark(file, marks) {
      await store('recordings', 'readwrite', s => {
        const r = s.get(file);
        r.onsuccess = () => { if (r.result) s.put({...r.result, ...marks}); };
      });
      news?.postMessage('changed');
      changed();
    },
    async remove(file) { await store('recordings', 'readwrite', s => s.delete(file)); news?.postMessage('changed'); changed(); },
    onChange(f) { changed = f; },
  };

  // ---------------------------------------------------------------- listening to keyboards

  const sessions = new Sessions();
  let access = null, say = () => {}, saving = null, mine = false;

  async function keep() {  // the recording so far, so that closing the tab or a crash loses a few seconds at most
    const s = sessions.session;
    if (s) await store('unfinished', 'readwrite', st => st.put({...s, held: [...s.held]}, 'now'));
    else if (saving) await store('unfinished', 'readwrite', st => st.delete('now'));
    saving = s;
  }

  async function finish(result) {
    if (!result) return;
    await Saved.add(result);
    await store('unfinished', 'readwrite', st => st.delete('now'));
    saving = null;
  }

  async function recover() {  // a recording left over from a tab that closed mid-way
    const s = await store('unfinished', 'readonly', st => st.get('now'));
    if (!s) return;
    if (s.notes >= MIN_NOTES) await Saved.add(Sessions.save({...s, held: new Set(s.held)}, s.last + 1));
    await store('unfinished', 'readwrite', st => st.delete('now'));
  }

  function hear(e) {
    const t = (e.timeStamp || performance.now()) / 1000, before = sessions.session;
    sessions.feed(t, e.data, e.target.name);
    const s = sessions.session;
    if (!s) return;
    if (s !== before) Live.begin(s.start);
    const [status, a, b] = e.data, kind = status & 0xf0;
    if (kind === 0x90 || kind === 0x80) Live.hear(t - s.start, a, kind === 0x90 ? b : 0);
    else if (kind === 0xb0 && a === 64) Live.hear(t - s.start, 'pedal', b);
  }

  function inputs() {
    const names = [];
    for (const input of access.inputs.values()) {
      if (input.state === 'disconnected') continue;
      input.onmidimessage = mine ? hear : null;
      names.push(input.name);
    }
    if (!mine) say('busy');
    else if (!names.length) say('none');
    else say('listening', names.join(', '));
  }

  /** Starts listening. Asks for permission if it hasn't been given; `asked`: straight from a click. */
  async function connect(asked = false) {
    if (!navigator.requestMIDIAccess) return say('unsupported');
    if (access) return inputs();
    if (!asked) {
      const p = await navigator.permissions?.query({name: 'midi'}).catch(() => null);
      if (p?.state !== 'granted') return say('ask');
    }
    try {
      access = await navigator.requestMIDIAccess();
    } catch (e) {
      return say('denied');
    }
    access.onstatechange = inputs;
    // Only one tab records, or every note would be saved twice. Another one takes over if this one closes.
    const lead = async () => {
      mine = true;
      await recover();
      inputs();
      setInterval(async () => {
        const done = sessions.tick(performance.now() / 1000);
        if (!sessions.session) Live.end();  // saved, or too short to keep
        await finish(done);
      }, 1000);
      setInterval(keep, 3000);
      addEventListener('pagehide', keep);
      document.addEventListener('visibilitychange', keep);
      await new Promise(() => {});  // hold on to it while the page is open
    };
    if (navigator.locks) {
      navigator.locks.request('jamcorder-recorder', {ifAvailable: true}, lock => lock ? lead() : null).then(() => {
        if (!mine) { inputs(); navigator.locks.request('jamcorder-recorder', lead); }
      });
    } else lead();
  }

  return {Sessions, Saved, connect, onStatus(f) { say = f; }, supported: () => !!navigator.requestMIDIAccess};
})();
if (typeof module !== 'undefined') module.exports = Recorder;
