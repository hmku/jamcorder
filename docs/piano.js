// The piano you hear on the web: recorded samples, scheduled ahead of time so that a busy phone doesn't crackle.
const Piano = (() => {
  const SAMPLES = 'https://storage.googleapis.com/magentadata/js/soundfonts/sgm_plus/acoustic_grand_piano/';
  const VELOCITIES = [15, 31, 47, 63, 79, 95, 111, 127], AHEAD = 2 /* seconds */, LOUD = 1.8;
  const samples = new Map();
  let ctx, master, volume = 1, failed = false, now = null;  // now: what's playing

  /** Call straight from a tap: phones don't allow sound otherwise. */
  function unlock() {
    if (ctx && ctx.state !== 'running' && failed) { ctx.close().catch(() => {}); ctx = null; }  // stuck: start over
    failed = false;
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)({latencyHint: 'playback'});  // a big buffer: smooth, not instant
      master = output(ctx);
      setVolume(volume);
    }
    ctx.resume().catch(() => {});
    const tick = new AudioBufferSourceNode(ctx, {buffer: new AudioBuffer({length: 1, sampleRate: ctx.sampleRate})});
    tick.connect(ctx.destination);
    tick.start();  // some iPhones only switch the sound on once something plays
  }

  /** Whether the phone has switched the sound on. */
  async function ready() {
    for (let i = 0; i < 50 && ctx.state !== 'running'; i++) {
      if (i % 5 === 4) ctx.resume().catch(() => {});
      await new Promise(r => setTimeout(r, 100));
    }
    failed = ctx.state !== 'running';
    return !failed;
  }

  /** Louder than the samples alone, with a limiter so that big chords don't distort. */
  function output(ctx) {
    const gain = new GainNode(ctx, {gain: LOUD});
    gain.connect(new DynamicsCompressorNode(ctx, {threshold: -8, knee: 6, ratio: 12, attack: .003, release: .2})).connect(ctx.destination);
    return gain;
  }

  /** 0 to 1, set by the slider in the Mac app. */
  function setVolume(v) {
    volume = v;
    master?.gain.setTargetAtTime(LOUD * v * v, ctx.currentTime, .02);
  }

  const name = n => {
    const pitch = Math.min(108, Math.max(21, n.pitch)), v = n.velocity || 64;
    return `p${pitch}_v${VELOCITIES.reduce((a, b) => Math.abs(b - v) < Math.abs(a - v) ? b : a)}`;
  };

  /** Safari cuts the start off these files, so every note would click. Without their "Info" tag, nobody trims them. */
  async function decode(bytes) {
    const head = new Uint8Array(bytes, 0, Math.min(200, bytes.byteLength));
    const tag = String.fromCharCode(...head).search(/Info|Xing/);
    if (tag >= 0) head.fill(0, tag, tag + 4);
    const buffer = await ctx.decodeAudioData(bytes), d = buffer.getChannelData(0);
    const peak = d.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const first = d.findIndex(v => Math.abs(v) > peak * .04);
    return {buffer, lead: Math.max(0, first / buffer.sampleRate - .003)};  // lead: the silence before the note
  }

  function load(notes) {
    return Promise.all([...new Set(notes.map(name))].map(async key => {
      if (samples.has(key)) return;
      const r = await fetch(`${SAMPLES}${key}.mp3`);
      if (!r.ok) throw new Error(r.status);
      samples.set(key, await decode(await r.arrayBuffer()));
    }));
  }

  /** One note, from `skip` seconds into it. Every start and end that isn't the sample's own is faded, or it would click. */
  function strike(ctx, out, n, when, skip = 0, length = n.endTime - (n.startTime || 0) - skip, fade = .08) {
    const {buffer, lead} = samples.get(name(n));
    if (lead + skip >= buffer.duration || length <= 0) return;
    const source = new AudioBufferSourceNode(ctx, {buffer}), gain = new GainNode(ctx, {gain: 0});
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(1, when + (skip ? .02 : .002));
    gain.gain.setTargetAtTime(0, when + Math.max(length, .03), fade);
    source.connect(gain).connect(out);
    source.start(when, lead + skip);
    source.stop(when + length + 10 * fade);
  }

  /** Play from `at` to `until`, in seconds. */
  function play(notes, at, until) {
    stop();
    const out = new GainNode(ctx), zero = ctx.currentTime + .1 - at;
    out.connect(master);
    const queue = notes.filter(n => n.endTime > at && (n.startTime || 0) < until).sort((a, b) => (a.startTime || 0) - (b.startTime || 0));
    const last = Math.min(until, Math.max(...queue.map(n => n.endTime)));  // whatever sounds at the end fades slowly
    let next = 0;
    const schedule = () => {
      for (; next < queue.length && zero + (queue[next].startTime || 0) < ctx.currentTime + AHEAD; next++) {
        const n = queue[next], from = Math.max(at, n.startTime || 0);
        strike(ctx, out, n, Math.max(ctx.currentTime, zero + from), from - (n.startTime || 0), Math.min(n.endTime, until) - from,
          n.endTime > last - .5 ? .5 : .08);
      }
      if (next === queue.length) clearInterval(timer);
    };
    const timer = setInterval(schedule, 250);
    now = {out, timer, zero, at};
    schedule();
  }

  function stop() {
    if (!now) return;
    const {out, timer} = now;
    now = null;
    clearInterval(timer);
    out.gain.setTargetAtTime(0, ctx.currentTime, .02);
    setTimeout(() => out.disconnect(), 250);
  }

  /** Where the sound is, or null if nothing is playing. */
  const position = () => now && Math.max(now.at, ctx.currentTime - now.zero);

  return {unlock, ready, setVolume, state: () => ctx?.state, load, play, stop, position, strike, output};
})();
