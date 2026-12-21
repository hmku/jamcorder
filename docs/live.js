// The recording being made right now: notes scroll by as they're played. On the Mac they come from the recorder; on the
// website, straight from the keyboard (recorder.js).
const Live = (() => {
  const WINDOW = 20;  // seconds in view
  const el = document.getElementById('now'), canvas = el.querySelector('canvas');
  const color = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  let on = false, id, next, notes, held, pedal, count, offset, lo, hi;

  function reset() { id = null; next = count = 0; notes = []; held = new Map(); pedal = false; lo = 48; hi = 72; }

  function hear([t, what, value]) {
    if (what === 'pedal') {
      pedal = value >= 64;
      if (!pedal) for (const n of notes) if (n.up !== null) n.end ??= t;
      return;
    }
    const before = held.get(what);
    if (before) { before.up ??= t; held.delete(what); }
    if (value) {
      for (const n of notes) if (n.pitch === what) n.end ??= t;  // struck again
      const n = {pitch: what, start: t, velocity: value, up: null, end: null};  // up: key released; end: stops sounding
      notes.push(n);
      held.set(what, n);
      count++;
      lo = Math.min(lo, what); hi = Math.max(hi, what);
    } else if (before && !pedal) before.end = t;
  }

  async function listen() {
    while (on) {
      if (!document.hidden) {
        try {
          let d = await (await fetch('/live?from=' + next)).json();
          if (d.id && id && d.id !== id) { reset(); d = await (await fetch('/live?from=0')).json(); }
          if (!d.id) { on = false; break; }
          id = d.id;
          next = d.next;
          d.events.forEach(hear);
          const at = performance.now() / 1000 - d.now;
          offset = offset === null ? at : Math.min(at, offset + .002);  // the quickest answer is the most accurate
          const old = d.now - WINDOW - 1;
          notes = notes.filter(n => n.end === null || n.end > old);
        } catch (e) { /* Jamcorder is restarting */ }
      }
      await new Promise(done => setTimeout(done, 80));
    }
    el.hidden = true;
  }

  function draw() {
    if (!on) return;
    requestAnimationFrame(draw);
    if (offset === null) return;
    const now = performance.now() / 1000 - offset, ratio = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    document.getElementById('clock').textContent = Clip.clock(Math.max(0, now));
    document.getElementById('count').textContent = `${count.toLocaleString()} note${count === 1 ? '' : 's'}`;
    if (canvas.width !== Math.round(w * ratio)) { canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio); }
    const g = canvas.getContext('2d'), pad = 10, step = (h - 2 * pad) / (hi - lo + 1), thick = Math.max(2.5, Math.min(step * .85, 7));
    const from = Math.max(0, now - WINDOW), x = t => (t - from) / WINDOW * w;  // fills from the left, then scrolls
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, h);
    const bar = (n, end, alpha) => {
      g.globalAlpha = alpha;
      g.beginPath();
      g.roundRect(x(n.start), pad + (hi - n.pitch) * step + (step - thick) / 2, Math.max(2, x(end) - x(n.start) - .5), thick, Math.min(2, thick / 2));
      g.fill();
    };
    const soft = color('--note'), accent = color('--accent');
    for (const n of notes) {
      g.fillStyle = n.end === null ? accent : soft;  // still sounding
      bar(n, n.end ?? now, .3);
      bar(n, n.up ?? now, .5 + .5 * Math.min(1, n.velocity / 100));
    }
    g.globalAlpha = 1;
    g.fillStyle = accent;
    g.fillRect(Math.min(w - 1.5, x(now)), 0, 1.5, h);
  }

  reset();
  return {
    show(recording) {
      if (!recording || on) return;  // listen() notices when it ends
      on = true;
      offset = null;
      reset();
      el.hidden = false;
      listen();
      draw();
    },
    /** For recording in this browser: `zero` is when it started, on the clock of performance.now(), in seconds. */
    begin(zero) {
      on = true;
      offset = zero;
      reset();
      el.hidden = false;
      draw();
    },
    hear(t, what, value) {
      hear([t, what, value]);
      if (count % 50 === 0) notes = notes.filter(n => n.end === null || n.end > t - WINDOW - 1);
    },
    end() { on = false; el.hidden = true; },
  };
})();
