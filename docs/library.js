// The recordings page, in one of three places:
// - mac: served by Jamcorder on the Mac that records. It checks for news every second and adds it without disturbing
//   what's playing.
// - github (/USERNAME or library?USERNAME): plays that user's public jamcorder-recordings repo on GitHub.
// - browser (the website, without a name; any host but this computer): records a keyboard plugged into this computer and keeps it in this browser.
const user = location.search.match(/^\?([\w-]+)$/)?.[1]
  || location.pathname.match(/^\/(?!library$|index$)([\w-]+)$/)?.[1];  // the website's short address
const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);  // Jamcorder on the Mac serves the page here
const mode = user && user !== 'here' ? 'github' : !local || user === 'here' ? 'browser' : 'mac';
const onMac = mode === 'mac';
const repo = `${user}/jamcorder-recordings`;
const PLAYER = onMac ? 'https://jamcorder.harrisonku.com/' : new URL('./', location.href).href;  // plays shared clips
const $ = id => document.getElementById(id);
const rows = new Map();  // file -> {el, day, seconds, search, star, mark}
let version = null, web = null, moving = false, busy = false, again = false;

function span(seconds) {
  if (seconds < 60) return `${Math.round(seconds)} sec`;
  const m = Math.round(seconds / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr ${m % 60} min`;
}

function dayName(iso) {
  const day = new Date(iso.slice(0, 10) + 'T12:00'), today = new Date();
  const ago = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12) - day) / 864e5);
  if (ago === 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  return day.toLocaleDateString([], {weekday: 'long', month: 'long', day: 'numeric', ...(day.getFullYear() !== today.getFullYear() && {year: 'numeric'})});
}

const seen = new IntersectionObserver(entries => {
  for (const e of entries) if (e.isIntersecting) { seen.unobserve(e.target); e.target.clip.load().catch(() => {}); }
}, {rootMargin: '400px'});

function makeRow(r) {
  const el = document.createElement('section'), start = new Date(r.start);
  const path = r.file.split('/').map(encodeURIComponent).join('/');
  const url = {mac: '/files/' + path, github: `https://raw.githubusercontent.com/${repo}/HEAD/${path}`, browser: r.midi && URL.createObjectURL(r.midi)}[mode];
  el.className = 'clip';
  el.innerHTML = `<div class="row">${Clip.html}<button class="star" aria-label="Star" aria-pressed="false"><svg viewBox="0 0 20 20"><path d="M10 1.9l2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8z"/></svg></button><span class="title"></span><span class="about"><span></span><span class="extra"></span></span>
    <span class="time"></span><span class="actions"><button class="score">Sheet music</button><button class="clean" title="Find and fix likely mistakes">Clean up</button><button class="noting" title="Say what this is">Note</button><button class="open">Share</button><a class="button" download>Download</a><button class="remove">Delete</button></span></div><div class="memo" hidden></div><input class="memo" maxlength="300" aria-label="Note" hidden><canvas></canvas>
    <div class="share" hidden><span class="range"></span><button class="primary copy">Copy link</button>
    <input class="url" readonly aria-label="Link" hidden><button class="del" hidden>Delete link</button><span class="note"></span></div>
    <div class="fixes" hidden></div>
    <div class="sheet" hidden></div>`;
  el.querySelector('.title').textContent = start.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'});
  el.querySelector('.about span').textContent = span(r.duration_s);
  el.querySelector('.extra').textContent = ` · ${r.notes.toLocaleString()} notes`;
  if (r.from) el.querySelector('.about span').textContent += ' · cleaned up';
  el.clip = new Clip(el, url);
  downloading(el, r, url);
  sharing(el, r);
  writing(el, r);
  if (mode === 'github') el.querySelectorAll('.remove, .clean').forEach(b => b.remove());  // someone else's: only to listen to
  else { deleting(el, r); cleaning(el, r); }
  seen.observe(el);
  const words = start.toLocaleDateString([], {weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'});
  const row = {el, day: r.start.slice(0, 10), seconds: r.from ? 0 : r.duration_s};  // a cleaned-up copy isn't more playing
  marking(row, r, `${words} ${start.toLocaleDateString()} ${r.start.slice(0, 10)}`);
  return row;
}

/** The star and the note. They're kept with the recording, so they show wherever it does. */
function marking(row, r, words) {
  const q = s => row.el.querySelector(s), star = q('.star'), add = q('.noting'), memo = q('div.memo'), input = q('input.memo');
  const theirs = mode === 'github';  // only to look at
  let now = {};
  row.mark = ({star: starred = false, note = ''}) => {
    now = {star: starred, note};
    row.star = starred;
    row.search = `${words} ${note}`.toLowerCase();
    star.setAttribute('aria-pressed', starred);
    star.title = starred ? 'Starred' : 'Star';
    star.hidden = theirs && !starred;
    memo.textContent = note;
    memo.hidden = !note || !input.hidden;
    add.hidden = theirs || !!note;
  };
  const save = async change => {
    const before = now;
    row.mark({...now, ...change});
    showList();
    try {
      if (!onMac) return await Recorder.Saved.mark(r.file, change);
      const res = await fetch('/recordings', {method: 'POST', headers: {'X-Jamcorder': '1'}, body: JSON.stringify({file: r.file, ...change})});
      if (!res.ok) throw new Error();
    } catch {
      row.mark(before);
      showList();
      q('.time').textContent = 'Couldn’t save that. Try again.';
    }
  };
  const edit = () => {
    input.value = now.note;
    input.placeholder = web ? 'What is this? Anyone who opens your page can see it' : 'What is this?';
    input.hidden = false;
    memo.hidden = add.hidden = true;
    input.focus();
  };
  const done = keep => {
    if (input.hidden) return;
    input.hidden = true;
    const note = input.value.trim().replace(/\s+/g, ' ');
    if (keep && note !== now.note) save({note});
    else row.mark(now);
  };
  row.mark(r);
  if (theirs) { star.disabled = true; return; }
  star.onclick = () => save({star: !now.star});
  add.onclick = memo.onclick = edit;
  memo.title = 'Change the note';
  memo.tabIndex = 0;
  memo.setAttribute('role', 'button');
  memo.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); edit(); } };
  input.onkeydown = e => {
    if (e.key === 'Escape') done(false);
    else if (e.key === 'Enter' && !e.isComposing) done(true);
  };
  input.onblur = () => { if (!moving) done(true); };  // not when the list is only being put in order again
}

/** Copies text that isn't ready yet. Browsers only allow copying right after a click, so hand them the promise. */
async function copy(promise) {
  const native = window.webkit?.messageHandlers?.copy;  // in the Mac app
  if (native) { native.postMessage(await promise); return true; }
  try {
    await navigator.clipboard.write([new ClipboardItem({'text/plain': promise.then(t => new Blob([t], {type: 'text/plain'}))})]);
    return true;
  } catch (e) {
    await promise;  // if making the link failed, say that instead
    return false;
  }
}

/** Saves the recording as a MIDI file. Browsers only do that for files from the page's own site, so others are fetched first. */
function downloading(el, r, url) {
  const a = el.querySelector('a');
  a.href = url;
  a.download = r.file.split('/').pop();
  if (mode !== 'github') return;
  a.onclick = async e => {
    if (a.dataset.ready) return;
    e.preventDefault();
    await el.clip.load();
    a.href = URL.createObjectURL(el.clip.file);
    a.dataset.ready = 1;
    a.click();
  };
}

function deleting(el, r) {
  const button = el.querySelector('.remove'), start = new Date(r.start);
  button.onclick = async () => {
    const when = `${start.toLocaleDateString([], {month: 'long', day: 'numeric'})}, ${start.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})}`;
    const links = onMac ? ' Links to it will stop working.' : '';
    if (!confirm(`Delete the recording from ${when} (${span(r.duration_s)})?${links} You can’t undo this.`)) return;
    el.clip.pause();
    button.disabled = true;
    if (!onMac) return Recorder.Saved.remove(r.file).catch(() => { button.disabled = false; });
    const res = await fetch('/recordings', {method: 'DELETE', headers: {'X-Jamcorder': '1'}, body: JSON.stringify({file: r.file})})
      .catch(() => null);
    if (res?.ok) return update();
    button.disabled = false;
    el.querySelector('.time').textContent = res ? await res.text() : 'Couldn’t delete it. Try again.';
  };
}

function sharing(el, r) {
  const clip = el.clip, q = s => el.querySelector(s), panel = q('.share'), button = q('.copy'), input = q('.url'), del = q('.del'), note = q('.note');
  const hint = 'Drag the red ends to share just a part.';
  let shared = null;  // gist id
  const reset = text => { shared = null; input.hidden = del.hidden = true; button.textContent = 'Copy link'; note.textContent = text; };
  const label = () => { const [a, b] = clip.trim; q('.range').textContent = `${Clip.clock(a)} – ${Clip.clock(b)}`; };
  const call = (method, body) => fetch('/share', {method, headers: {'X-Jamcorder': '1'}, body: JSON.stringify(body)});
  clip.onTrim = () => { label(); reset(hint); };
  q('.open').onclick = async () => {
    if (!panel.hidden) { panel.hidden = true; clip.setTrim(null); return; }
    el.closeFixes?.();  // links are to the recording itself
    await clip.load();
    clip.setTrim([0, clip.length]);
    label();
    reset(hint);
    panel.hidden = false;
  };
  button.onclick = async () => {
    const [a, b] = clip.trim, whole = a === 0 && b === clip.length;
    const from = +a.toFixed(2), to = whole ? Math.ceil(r.duration_s) : +b.toFixed(2);
    const make = (async () => {
      if (!onMac) {  // the whole clip goes in the link: no account needed, but it's long
        const link = PLAYER + '#' + await Midi.pack(new Uint8Array(await clip.file.arrayBuffer()), from, to);
        return {link, note: link.length > 2000 ? 'The whole clip is in this link, so it’s long. Some apps cut long links off: if it doesn’t open, share a shorter part.' : ''};
      }
      const res = await call('POST', {file: r.file, from, to});
      if (!res.ok) throw new Error(await res.text());
      return res.json();
    })();
    button.disabled = true;
    button.textContent = 'Making link…';
    try {
      const copied = await copy(make.then(d => d.link)), d = await make;
      input.value = d.link;
      input.hidden = false;
      del.hidden = !d.id;
      shared = d.id;
      button.textContent = copied ? 'Copied' : 'Copy link';
      note.textContent = d.note || (copied ? '' : 'Your link is ready. Press and hold it to copy.');
      if (copied) setTimeout(() => { button.textContent = 'Copy link'; }, 2000);
    } catch (e) { reset(e.message); }
    button.disabled = false;
  };
  input.onfocus = () => input.select();
  del.onclick = async () => {
    if (!confirm('Delete this link? Anyone who has it will no longer be able to play the clip.')) return;
    const res = await call('DELETE', {id: shared});
    if (res.ok) reset('Link deleted. It can take a few minutes to stop working everywhere.');
    else note.textContent = await res.text();
  };
}

/** Writes the sheet music in the background (sheet.js), so playing doesn't stutter while it thinks. */
let writer = null, jobs = 0;
const waiting = new Map();
function writeDown(midi, title, fix) {
  if (!writer) {
    writer = new Worker('sheet.js?15');
    writer.onmessage = e => { waiting.get(e.data.id)?.(e.data); waiting.delete(e.data.id); };
    writer.onerror = () => {  // it ran out of memory, or couldn't load
      for (const done of waiting.values()) done({error: 'Couldn’t write this one down.'});
      waiting.clear();
      writer.terminate();
      writer = null;
    };
  }
  const id = ++jobs;
  return new Promise(done => { waiting.set(id, done); writer.postMessage({id, midi, title, ...fix}, [midi]); });
}

/** Loads the program that draws sheet music, the first time it's needed. */
let engraver = null;
function loadEngraver() {
  return engraver ??= new Promise((done, fail) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/verovio@6.5.0/dist/verovio-toolkit-wasm.js';
    s.onerror = () => { engraver = null; fail(new Error('Couldn’t load the sheet music drawing tool. Are you online?')); };
    s.onload = () => {
      const ready = () => done(new verovio.toolkit());
      verovio.module.calledRun ? ready() : verovio.module.onRuntimeInitialized = ready;
    };
    document.head.append(s);
  });
}

/** A bar that moves over the sheet music as the recording plays, and clicking the music to play from there. */
function following(paper, clip, timing) {
  const {beats, start, bars, per_beat: Q} = timing;
  const NS = 'http://www.w3.org/2000/svg', systems = [];
  // Where in the music each moment is: ticks from the first bar, then across to where that is on the page.
  const tickAt = t => {
    let i = beats.findIndex((b, k) => k === beats.length - 2 || beats[k + 1] > t);
    i = Math.max(0, i);
    return (i + (t - beats[i]) / (beats[i + 1] - beats[i])) * Q - start;
  };
  const timeAt = tick => {
    const x = (tick + start) / Q, i = Math.max(0, Math.min(beats.length - 2, Math.floor(x)));
    return beats[i] + (x - i) * (beats[i + 1] - beats[i]);
  };
  let n = -1;  // which bar
  for (const sys of paper.querySelectorAll('g.system')) {
    const box = sys.getBBox(), spots = new Map();
    for (const m of sys.querySelectorAll('g.measure')) {
      const mb = m.getBBox();
      if (bars[++n + 1] === undefined) continue;
      let first = Infinity;
      for (const e of m.querySelectorAll('g.note, g.rest')) {
        const tick = +e.id.match(/^j(-?\d+)-/)?.[1];
        if (Number.isNaN(tick)) continue;
        const b = e.getBBox(), x = b.x + b.width / 2;
        spots.set(tick, Math.min(spots.get(tick) ?? Infinity, x));
        first = Math.min(first, b.x);
      }
      if (!spots.has(bars[n])) spots.set(bars[n], first < Infinity ? first : mb.x + mb.width * .1);
      spots.set(bars[n + 1] - .001, mb.x + mb.width);
    }
    const points = [...spots].sort((a, b) => a[0] - b[0]);
    if (points.length) systems.push({points, top: box.y, height: box.height, g: sys});
  }
  if (!systems.length) return () => {};
  const page = systems[0].g.closest('g.page-margin') || systems[0].g.parentNode;
  const bar = document.createElementNS(NS, 'rect');
  bar.setAttribute('class', 'now');
  bar.setAttribute('width', 110);
  page.append(bar);
  let shown = null;
  const move = (position, state) => {
    if (!(position > 0 || state === 'playing') || !paper.isConnected) { bar.style.display = 'none'; shown = null; return; }
    const tick = tickAt(position);
    const s = systems.findLast(s => s.points[0][0] <= tick) || systems[0], p = s.points;
    const k = Math.max(0, p.findLastIndex(([t]) => t <= tick));
    const [t0, x0] = p[k], [t1, x1] = p[Math.min(k + 1, p.length - 1)];
    const x = t1 > t0 ? x0 + (x1 - x0) * Math.min(1, Math.max(0, (tick - t0) / (t1 - t0))) : x0;
    bar.style.display = '';
    bar.setAttribute('x', x - 55);
    bar.setAttribute('y', s.top - 60);
    bar.setAttribute('height', s.height + 120);
    if (s !== shown && state === 'playing') {  // a new line: keep it on screen
      const r = bar.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) bar.scrollIntoView({block: 'center', behavior: 'smooth'});
    }
    shown = s;
  };
  paper.onclick = e => {
    const m = page.getScreenCTM();
    if (!m) return;
    const at = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    const s = systems.find(s => at.y < s.top + s.height + 150) || systems.at(-1), p = s.points;
    const k = Math.max(0, p.findLastIndex(([, x]) => x <= at.x));
    const [t0, x0] = p[k], [t1, x1] = p[Math.min(k + 1, p.length - 1)];
    const tick = x1 > x0 ? t0 + (t1 - t0) * Math.min(1, Math.max(0, (at.x - x0) / (x1 - x0))) : t0;
    clip.seek(Math.max(0, timeAt(tick)));
    clip.draw();
  };
  return move;
}

/** Sheet music, guessed from the playing, with ways to correct the guess. */
function writing(el, r) {
  const panel = el.querySelector('.sheet'), q = s => panel.querySelector(s);
  let fix = {meter: 0, shift: 0, speed: 1}, score = null, turn = 0;
  const start = new Date(r.start);
  const title = `${start.toLocaleDateString([], {month: 'long', day: 'numeric', year: 'numeric'})}, ${start.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})}`;
  const draw = async () => {
    const mine = ++turn, info = q('.info'), save = q('.save');
    info.textContent = 'Writing it down…';
    save.hidden = true;
    try {
      const engraving = loadEngraver();
      engraving.catch(() => {});  // reported below
      await el.clip.load();
      const got = await writeDown(await el.clip.file.arrayBuffer(), title, fix);
      if (got.error) throw new Error(got.error);
      const tool = await engraving;
      if (mine !== turn) return;
      score = got;
      URL.revokeObjectURL(save.href);
      save.href = URL.createObjectURL(new Blob([got.xml], {type: 'application/vnd.recordare.musicxml+xml'}));
      save.download = r.file.split('/').pop().replace(/\.mid$/, '.musicxml');
      save.hidden = false;
      tool.setOptions({scale: 40, pageWidth: Math.max(1000, panel.clientWidth * 2.5), adjustPageHeight: true, pageHeight: 60000, breaks: 'auto',
        header: 'none', footer: 'none', pageMarginLeft: 60, pageMarginRight: 60, pageMarginTop: 60, pageMarginBottom: 60, svgViewBox: true});
      if (!tool.loadData(got.xml)) throw new Error('Couldn’t draw this one.');
      q('.paper').innerHTML = Array.from({length: tool.getPageCount()}, (_, i) => tool.renderToSVG(i + 1)).join('');
      const move = following(q('.paper'), el.clip, got.timing);
      el.clip.onMove = (at, state) => { if (!panel.hidden) move(at, state); };
      el.clip.draw();
      q('select').value = got.meter;
      q('.half').disabled = fix.speed === .5;
      q('.double').disabled = fix.speed === 2;
      const changes = got.keys.flatMap((k, i) => i && k !== got.keys[i - 1] ? [i + 1] : []);
      const moves = changes.length ? `, changing key at bar ${changes.join(', ').replace(/, (\d+)$/, ' and $1')}` : '';
      info.textContent = `A rough guess: ${got.meter}, about ${got.bpm} beats a minute${moves}. Click the music to play from there.`;
    } catch (e) { if (mine === turn) info.textContent = e.message; }
  };
  el.querySelector('.score').onclick = () => {
    panel.hidden = !panel.hidden;
    if (panel.hidden || score) return;
    panel.innerHTML = `<div class="tools"><span class="soft info" role="status"></span>
      <select aria-label="Time signature">${['2/4', '3/4', '4/4', '6/8', '9/8', '12/8'].map(m => `<option>${m}</option>`).join('')}</select>
      <button class="shift" title="Start each bar one beat later">Move bar lines</button>
      <button class="half" title="Half as many beats">Fewer beats</button><button class="double" title="Twice as many beats">More beats</button>
      <a class="button save" download title="Opens in MuseScore and other notation apps">Download score</a></div><div class="paper"></div>`;
    q('select').onchange = e => { fix = {...fix, meter: e.target.value, shift: 0}; draw(); };
    q('.shift').onclick = () => { if (!score) return; fix = {...fix, meter: score.meter, shift: (fix.shift + 1) % score.beats_in_bar}; draw(); };
    q('.half').onclick = () => { fix = {...fix, shift: 0, speed: fix.speed / 2}; draw(); };
    q('.double').onclick = () => { fix = {...fix, shift: 0, speed: fix.speed * 2}; draw(); };
    draw();
  };
}

const NOTE_NAMES = {false: ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'], true: ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B']};

/** Finds likely mistakes in the background (fix.js). */
function findMistakes(midi) {
  return new Promise(done => {
    const worker = new Worker('fix.js?15');
    const end = got => { worker.terminate(); done(got); };
    worker.onmessage = e => end(e.data);
    worker.onerror = () => end({error: 'Couldn’t check this one.'});
    worker.postMessage({midi}, [midi]);
  });
}

/** Clean up: likely mistakes to accept or skip, evener timing and loudness, and saving the result as a copy. */
function cleaning(el, r) {
  const panel = el.querySelector('.fixes'), clip = el.clip, q = s => panel.querySelector(s);
  let plan = null, bytes = null, after = false, made = null, turn = 0, timer = 0;
  const amounts = {timing: 0, loudness: 0}, accept = new Set();
  const say = text => { q('.result').textContent = text; };
  const name = p => NOTE_NAMES[plan.flats.filter(Boolean).length * 2 > plan.flats.length][p % 12];
  const words = f => ({
    brush: `${name(f.pitch)} brushed by accident next to ${name(f.near)}: remove it`,
    bounce: `${name(f.pitch)} bounced: remove the second one`,
    repeat: `${name(f.pitch)} should maybe be ${name(f.to)}, like ${f.times > 1 ? `the ${f.times} other times` : 'the other time'} you play this`,
    clash: `${name(f.pitch)} doesn’t fit around here: maybe ${name(f.to)}`,
  }[f.kind]);
  const make = () => made ??= Fix.apply(bytes, plan, {accept: [...accept], timing: amounts.timing / 100, loudness: amounts.loudness / 100});
  const blob = () => new Blob([make()], {type: 'audio/midi'});
  const touched = () => accept.size || amounts.timing || amounts.loudness;
  const listen = async () => {  // whichever of before and after is chosen
    const mine = ++turn;
    q('.before').setAttribute('aria-pressed', !after);
    q('.after').setAttribute('aria-pressed', after);
    q('.keep').disabled = !touched();
    if (mine === turn) await clip.show(after ? blob() : null);
  };
  const changed = () => { made = null; after = true; say(''); clearTimeout(timer); timer = setTimeout(() => listen().catch(() => {}), 150); };
  el.closeFixes = () => {
    if (panel.hidden) return;
    panel.hidden = true;
    clearTimeout(timer);
    if (after) { after = false; if (plan) listen().catch(() => {}); }
  };
  const build = () => {
    const n = plan.fixes.length;
    panel.innerHTML = `<p class="soft"></p><ul></ul>
      <div class="amounts">${[['timing', 'Even out the timing'], ['loudness', 'Even out the loudness']].map(([k, label]) =>
        `<label>${label}<input type="range" min="0" max="100" step="5" value="0" data-kind="${k}"><output>Off</output></label>`).join('')}</div>
      <div class="tools"><span class="ab" role="group" aria-label="Which version plays"><button class="before" aria-pressed="true">Before</button><button class="after" aria-pressed="false">After</button></span>
      <button class="primary keep" disabled>Save a copy</button><span class="soft result" role="status"></span></div>`;
    q('p').textContent = n ? `${n === 1 ? 'One possible mistake' : `${n} possible mistakes`}. Tick the ones to fix. These are guesses, so listen first.`
      : 'No likely mistakes found. You can still even out the timing or loudness.';
    for (const f of plan.fixes) {
      const li = document.createElement('li');
      li.innerHTML = '<label><input type="checkbox"><span class="when"></span><span class="what"></span></label><button>Listen</button>';
      const box = li.querySelector('input');
      li.querySelector('.when').textContent = Clip.clock(f.at);
      li.querySelector('.what').textContent = words(f);
      box.checked = f.sure >= .7;
      if (box.checked) accept.add(f.id);
      box.onchange = () => { accept[box.checked ? 'add' : 'delete'](f.id); changed(); };
      li.querySelector('button').onclick = () => {
        clip.seek(Math.max(0, f.at - 2));
        if (!clip.state) clip.toggle();
      };
      q('ul').append(li);
    }
    for (const input of panel.querySelectorAll('[type=range]')) {
      input.oninput = () => {
        amounts[input.dataset.kind] = +input.value;
        input.nextElementSibling.textContent = +input.value ? `${input.value}%` : 'Off';
        changed();
      };
    }
    q('.before').onclick = () => { after = false; listen(); };
    q('.after').onclick = () => { after = true; listen(); };
    q('.keep').onclick = save;
    q('.keep').disabled = !touched();
  };
  const save = async () => {
    const button = q('.keep'), midi = make();
    button.disabled = true;
    say('Saving…');
    try {
      if (!onMac) await Recorder.Saved.copy(r, {bytes: midi, notes: Fix.parse(midi).notes.length});
      else {
        const data = btoa(Array.from(midi, b => String.fromCharCode(b)).join(''));
        const res = await fetch('/copies', {method: 'POST', headers: {'X-Jamcorder': '1'}, body: JSON.stringify({file: r.file, midi: data})});
        if (!res.ok) throw new Error(await res.text());
        update();
      }
      say('Saved right below. Your original is still here.');
    } catch (e) { say(onMac && e.message ? e.message : 'Couldn’t save it. Try again.'); button.disabled = false; }
  };
  el.querySelector('.clean').onclick = async () => {
    if (!panel.hidden) return el.closeFixes();
    if (!el.querySelector('.share').hidden) el.querySelector('.open').click();
    panel.hidden = false;
    if (plan) return;
    panel.innerHTML = '<p class="soft" role="status">Looking for mistakes…</p>';
    try {
      await clip.load();
      bytes = new Uint8Array(await clip.file.arrayBuffer());
      const got = await findMistakes(bytes.slice().buffer);
      if (got.error) throw new Error(got.error);
      plan = got;
      build();
    } catch (e) { q('p').textContent = failed(e); }
  };
  const failed = e => e.message === 'Couldn’t check this one.' ? e.message : 'Couldn’t check this one. Are you online?';
}

function showStats() {
  const played = new Map(), iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  for (const r of rows.values()) played.set(r.day, (played.get(r.day) || 0) + r.seconds);
  const ago = n => { const t = new Date(); return iso(new Date(t.getFullYear(), t.getMonth(), t.getDate() - n, 12)); };
  const days = Array.from({length: 14}, (_, i) => ({date: ago(13 - i), seconds: played.get(ago(13 - i)) || 0}));
  const first = played.has(ago(0)) ? 0 : 1;  // not played yet today: the streak still counts from yesterday
  let streak = 0;
  while (played.has(ago(first + streak))) streak++;
  const week = days.slice(-7).reduce((sum, x) => sum + x.seconds, 0);
  $('stats').innerHTML = [[span(days.at(-1).seconds), 'today'], [span(week), 'last 7 days'], [streak, streak === 1 ? 'day in a row' : 'days in a row']]
    .map(([n, name]) => `<div><b>${n}</b><span class="soft">${name}</span></div>`).join('');
  const top = Math.max(60, ...days.map(x => x.seconds));
  $('days').replaceChildren(...days.map((x, i) => {
    const day = new Date(x.date + 'T12:00'), e = document.createElement('div');
    e.className = (x.seconds ? '' : 'none ') + (i === days.length - 1 ? 'today' : '');
    e.title = `${day.toLocaleDateString([], {weekday: 'long', month: 'long', day: 'numeric'})}: ${x.seconds ? span(x.seconds) : 'nothing'}`;
    e.innerHTML = `<i style="height:${Math.round(56 * x.seconds / top)}px"></i>${day.toLocaleDateString([], {weekday: 'narrow'})}`;
    return e;
  }));
}

let starredOnly = false;

function showList() {
  const find = $('filter').value.trim().toLowerCase(), out = [], button = $('starred');
  button.hidden = !starredOnly && ![...rows.values()].some(r => r.star);
  button.setAttribute('aria-pressed', starredOnly);
  let day = null;
  for (const r of rows.values()) {
    if (!r.search.includes(find) || (starredOnly && !r.star)) continue;
    if (r.day !== day) {
      const h = document.createElement('h2');
      h.textContent = dayName(day = r.day);
      out.push(h);
    }
    out.push(r.el);
  }
  const focus = document.activeElement;
  moving = true;
  $('list').replaceChildren(...out);
  if (focus?.isConnected) focus.focus({preventScroll: true});
  moving = false;
  $('empty').hidden = out.length > 0;
  $('empty').textContent = rows.size ? (starredOnly ? 'No starred recordings match.' : 'No recordings match.')
    : mode === 'browser' ? 'Nothing recorded in this browser yet.'
    : 'Nothing recorded yet. Play something, and it shows up here about 10 seconds after you stop.';
  $('kept').hidden = mode !== 'browser' || !rows.size;
}

/** Latest first, with cleaned-up copies right after their original. */
const newest = (a, b) => a.start !== b.start ? (a.start < b.start ? 1 : -1) : a.file < b.file ? 1 : -1;

async function onWeb() {
  const file = `${repo}/contents/sessions.jsonl`;
  let r = await fetch(`https://api.github.com/repos/${file}`, {headers: {Accept: 'application/vnd.github.raw+json'}});
  if (r.status === 403 || r.status === 429) {  // asked too often: this copy can be 5 minutes old
    r = await fetch(`https://raw.githubusercontent.com/${repo}/HEAD/sessions.jsonl`);
  }
  if (r.status === 404) throw new Error(`${user} has no public recordings.`);
  if (!r.ok) throw new Error('GitHub didn’t respond. Try again in a while.');
  const text = await r.text();
  People.add(user);  // so the home page links back here
  return {version: text, rows: text.split('\n').filter(Boolean).map(l => JSON.parse(l)).sort(newest)};
}

async function inBrowser() {
  const all = await Recorder.Saved.all();
  const today = new Date().toDateString();  // so "Today" moves on at midnight
  return {version: today + JSON.stringify(all.map(r => [r.file, r.star, r.note])), rows: all.sort(newest)};
}

/** What the keyboard is doing, on the website. */
function keyboard() {
  const box = $('keys'), text = box.querySelector('span'), button = box.querySelector('button');
  box.hidden = false;
  const iPhone = /iPhone|iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  const words = {
    unsupported: iPhone ? 'iPhones and iPads can’t record a keyboard from a web page. You can still play and share what’s here.'
      : 'To record your keyboard, open this page in Chrome or Edge. This browser can still play and share what’s here.',
    ask: 'Plug in a keyboard, then:',
    denied: 'This page isn’t allowed to use your keyboard. Allow MIDI in the site settings (left of the address), then reload.',
    none: 'No keyboard found. Plug one in over USB and it’ll be picked up.',
    busy: 'Recording in another Jamcorder tab.',
    listening: names => `Listening to ${names}. Play anything: it’s saved here 10 seconds after you stop.`,
  };
  Recorder.onStatus((state, names) => {
    const w = words[state];
    text.textContent = typeof w === 'function' ? w(names) : w;
    text.className = state === 'listening' ? 'listening' : 'soft';
    button.hidden = state !== 'ask';
  });
  button.onclick = () => Recorder.connect(true);
  Recorder.Saved.onChange(update);
  Recorder.connect();
}

async function update() {
  if (busy) { again = true; return; }
  busy = true;
  try {
    let d;
    if (onMac) {
      const now = await (await fetch('/status')).json();
      Live.show(now.recording);
      if (now.version !== version) d = await (await fetch('/recordings')).json();
    } else d = mode === 'browser' ? await inBrowser() : await onWeb();
    if (d && d.version !== version) {
      const old = new Map(rows);
      web = d.web;
      rows.clear();
      for (const r of d.rows) {
        const row = old.get(r.file) || makeRow(r);
        if (old.has(r.file)) row.mark(r);
        rows.set(r.file, row);
      }
      showStats();
      showList();
      $('phone').hidden = !d.web;
      $('phone').onclick = async () => {
        const ok = await copy(Promise.resolve(d.web));
        $('phone').textContent = ok ? 'Copied' : d.web;
        if (ok) setTimeout(() => { $('phone').textContent = 'Copy phone link'; }, 2000);
      };
      version = d.version;
    }
  } catch (e) {  // on the Mac, Jamcorder is restarting: try again next time
    if (!onMac && !rows.size) { $('empty').hidden = false; $('empty').textContent = e.message; }
  } finally {
    busy = false;
    if (again) { again = false; update(); }
  }
}

/** Where someone's recordings are: the short address on the website, the long one elsewhere. */
const pageOf = name => !local && !location.hostname.endsWith('github.io') ? new URL(name, location.origin).href : `library?${name}`;

/** People whose pages this browser opened, latest first. */
const People = {
  KEY: 'jamcorder-people',
  seen() { try { return JSON.parse(localStorage.getItem(this.KEY)) || []; } catch { return []; } },
  add(name) {
    const all = [name, ...this.seen().filter(n => n.toLowerCase() !== name.toLowerCase())].slice(0, 12);
    try { localStorage.setItem(this.KEY, JSON.stringify(all)); } catch {}
  },
  /** Everyone with a public jamcorder-recordings repo, as GitHub's search finds them. */
  async everyone() {
    const kept = sessionStorage.getItem(this.KEY);
    if (kept) return JSON.parse(kept);
    const r = await fetch('https://api.github.com/search/repositories?q=jamcorder-recordings+in:name&sort=updated&per_page=100');
    if (!r.ok) return [];
    const names = (await r.json()).items.filter(x => x.name === 'jamcorder-recordings' && !x.fork).map(x => x.owner.login);
    sessionStorage.setItem(this.KEY, JSON.stringify(names));
    return names;
  },
};

/** On the website's home page: the people you've opened, then everyone else, and a box for a name. */
async function people() {
  const box = $('people'), list = box.querySelector('.names');
  const link = (name, yours) => {
    const a = document.createElement('a');
    a.className = 'button' + (yours ? ' yours' : '');
    a.href = pageOf(name);
    a.textContent = name;
    return a;
  };
  const seen = People.seen();
  const show = all => {
    const low = new Set(seen.map(n => n.toLowerCase()));
    list.replaceChildren(...seen.map(n => link(n, true)), ...all.filter(n => !low.has(n.toLowerCase())).map(n => link(n)));
    box.hidden = false;
  };
  show([]);
  box.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const name = e.target.name.value.trim().replace(/^@/, '');
    if (/^[\w-]+$/.test(name)) location.href = pageOf(name);
  };
  show(await People.everyone().catch(() => []));
}

if (mode === 'github') {
  document.title = `${user}’s piano recordings`;
  $('whose').hidden = false;
  $('whose').querySelector('b').textContent = `${user}’s recordings`;
}
if (mode === 'browser') people();
if (mode === 'browser') keyboard();
$('filter').oninput = showList;
$('starred').onclick = () => { starredOnly = !starredOnly; showList(); };
if (onMac) setInterval(update, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) update(); });
update();
