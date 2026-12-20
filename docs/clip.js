// One recording: a play button, the time, and a piano roll you can click to jump around in or drag to trim.
// All clips share one hidden <midi-player>, so a page with hundreds of recordings stays quick.
const Clip = (() => {
  let player, active = null;

  function engine() {
    if (player) return player;
    player = document.createElement('midi-player');
    player.setAttribute('sound-font', '');
    player.hidden = true;
    document.body.append(player);
    player.addEventListener('note', e => active?.sync(e.detail.note.startTime || 0));
    player.addEventListener('stop', e => active?.stopped(e.detail?.finished));
    return player;
  }

  // iPhones mute web pages in silent mode unless they say they play music. Older ones only believe an <audio> element.
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  let silence;
  function unlockSound() {  // call this straight from a tap: phones don't allow it later
    if (!navigator.audioSession && navigator.maxTouchPoints && !silence) {
      const wav = 'RIFF\x64\x1f\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x40\x1f\0\0\x01\0\x08\0data\x40\x1f\0\0' + '\x80'.repeat(8000);
      silence = new Audio('data:audio/wav;base64,' + btoa(wav));
      silence.loop = true;
    }
    silence?.play().catch(() => {});
    Tone.start();
    Tone.context.resume();
  }
  async function soundIsOn() {
    for (let i = 0; i < 20 && Tone.context.state !== 'running'; i++) await new Promise(r => setTimeout(r, 100));
    return Tone.context.state === 'running';
  }

  // In the Mac app, recordings play through the chosen piano plug-in. Answers false if there isn't one.
  const plugin = window.webkit?.messageHandlers?.plugin;
  async function askPlugin(message) {
    try { return await plugin?.postMessage(message) === true; } catch (e) { return false; }
  }

  const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const color = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

  class Clip {
    static clock = clock;
    static pauseAll() { active?.pause(); }
    static html = `<button class="play" aria-label="Play"><svg class="go" viewBox="0 0 14 14"><path d="M3 1.2v11.6L12.6 7z"/></svg>` +
      `<svg class="stop" viewBox="0 0 14 14"><path d="M2.5 1.5h3v11h-3zM8.5 1.5h3v11h-3z"/></svg></button>`;

    constructor(el, url) {
      Object.assign(this, {el, url, position: 0, length: 0, state: '', trim: null, onTrim: () => {}});
      this.canvas = el.querySelector('canvas');
      this.button = el.querySelector('.play');
      this.timeLabel = el.querySelector('.time');
      this.button.onclick = () => this.toggle();
      this.canvas.tabIndex = 0;
      this.canvas.setAttribute('role', 'slider');
      this.canvas.setAttribute('aria-label', 'Position');
      this.canvas.onkeydown = e => {
        const step = {ArrowLeft: -5, ArrowRight: 5}[e.key];
        if (step && this.length) { this.seek(this.position + step); e.preventDefault(); }
        if (e.key === ' ') { this.toggle(); e.preventDefault(); }
      };
      this.canvas.onpointerdown = e => this.pointer(e);
      new ResizeObserver(() => this.render()).observe(this.canvas);
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.render());
    }

    load() {
      return this.loading ??= fetch(this.url).then(async r => {
        if (!r.ok) throw new Error(r.status);
        this.file = await r.blob();
        return core.blobToNoteSequence(this.file);
      }).then(raw => {
        this.raw = raw;
        this.sequence = core.sequences.applySustainControlChanges(raw);  // the player itself ignores the pedal
        this.length = this.sequence.totalTime;
        this.render();
      }).catch(e => { this.loading = null; throw e; });
    }

    setState(state) {
      this.state = state;
      this.el.classList.toggle('playing', state === 'playing');
      this.el.classList.toggle('loading', state === 'loading');
      this.button.setAttribute('aria-label', state ? 'Pause' : 'Play');
    }

    async toggle() {
      if (this.state) return this.pause();
      unlockSound();
      active?.pause();
      active = this;
      this.setState('loading');
      try {
        await this.load();
        if (this.trim && (this.position < this.trim[0] || this.position >= this.trim[1] - .05)) this.position = this.trim[0];
        if (this.position >= this.length - .05) this.position = 0;
        this.onPlugin = await this.startPlugin();
        if (active !== this || this.state !== 'loading') return this.onPlugin && askPlugin({do: 'stop'});
        if (this.onPlugin) {
          this.setState('playing');
          this.sync(this.position);
          return this.tick();
        }
        const p = engine();
        if (p.noteSequence !== this.sequence) {
          const ready = new Promise((ok, fail) => {
            p.addEventListener('load', ok, {once: true});
            setTimeout(() => fail(new Error('timed out')), 30000);
          });
          p.noteSequence = this.sequence;
          await ready;
        }
        if (active !== this || this.state !== 'loading') return;
        if (!await soundIsOn()) {
          this.setState('');
          this.timeLabel.textContent = 'Tap play once more for sound';
          return;
        }
        if (active !== this || this.state !== 'loading') return;
        p.currentTime = this.position;
        this.setState('playing');
        this.sync(this.position);
        p.start();
        requestAnimationFrame(() => this.tick());
      } catch (e) {
        if (active === this) { this.setState(''); this.timeLabel.textContent = 'Couldn’t load the sound. Are you online?'; }
      }
    }

    pause() {
      const was = this.state;
      this.setState('');
      silence?.pause();
      if (was === 'playing') this.onPlugin ? askPlugin({do: 'stop'}) : player.stop();
      this.draw();
    }

    /** Ask the app to play from here, with the pedal as it was at this point. */
    async startPlugin() {
      if (!plugin) return false;
      const midi = this.midi ??= btoa(Array.from(new Uint8Array(await this.file.arrayBuffer()), b => String.fromCharCode(b)).join(''));
      const pedal = (this.raw.controlChanges || []).filter(c => c.controlNumber === 64 && (c.time || 0) <= this.position).pop();
      return askPlugin({do: 'play', midi, at: this.position, pedal: pedal?.controlValue || 0});
    }

    stopped(finished) {
      if (this.state !== 'playing' || this.onPlugin) return;
      silence?.pause();
      this.setState('');
      if (finished) this.position = this.trim ? this.trim[0] : 0;
      this.draw();
    }

    sync(at) { this.started = performance.now() - at * 1000; }

    tick() {
      if (this.state !== 'playing') return;
      this.position = Math.min(this.length, (performance.now() - this.started) / 1000);
      if (this.onPlugin && this.position >= this.length) { this.pause(); this.position = this.trim ? this.trim[0] : 0; return this.draw(); }
      if (this.trim && this.position >= this.trim[1]) { this.pause(); this.position = this.trim[0]; return this.draw(); }
      this.draw();
      requestAnimationFrame(() => this.tick());
    }

    seek(t) {
      this.position = clamp(t, 0, this.length);
      if (this.state === 'playing') {
        this.sync(this.position);
        if (!this.onPlugin) player.currentTime = this.position;
        else {  // while dragging, wait until it settles
          clearTimeout(this.seeking);
          this.seeking = setTimeout(async () => {
            if (this.state === 'playing' && await this.startPlugin()) this.sync(this.position);
          }, 120);
        }
      }
      this.draw();
    }

    setTrim(range) {
      this.trim = range;
      this.el.classList.toggle('trimming', !!range);
      this.draw();
    }

    pointer(e) {
      if (!this.length || e.button) return;
      const at = ev => {
        const box = this.canvas.getBoundingClientRect();
        return clamp((ev.clientX - box.left) / box.width, 0, 1) * this.length;
      };
      let move = t => this.seek(t), t = at(e);
      if (this.trim) {
        const end = Math.abs(t - this.trim[0]) < Math.abs(t - this.trim[1]) ? 0 : 1;
        const least = Math.min(1, this.length);
        move = t => {
          this.trim[end] = end ? Math.max(t, this.trim[0] + least) : Math.min(t, this.trim[1] - least);
          this.draw();
          this.onTrim();
        };
      }
      this.canvas.setPointerCapture(e.pointerId);
      move(t);
      this.canvas.onpointermove = ev => move(at(ev));
      this.canvas.onpointerup = this.canvas.onpointercancel = () => { this.canvas.onpointermove = null; };
    }

    /** Draw the notes once per color, so that playing only has to copy pictures. */
    render() {
      const ratio = devicePixelRatio || 1, w = this.canvas.clientWidth, h = this.canvas.clientHeight;
      if (!w || !this.sequence) return;
      this.canvas.width = w * ratio;
      this.canvas.height = h * ratio;
      const pitches = this.raw.notes.map(n => n.pitch);
      let lo = Math.min(...pitches), hi = Math.max(...pitches);
      const spare = Math.max(0, 24 - (hi - lo));  // don't blow up a clip that only uses a few keys
      lo -= spare / 2; hi += spare / 2;
      const pad = 8, step = (h - 2 * pad) / (hi - lo + 1), thick = Math.max(2, Math.min(step * .85, 6));
      const layer = name => {
        const c = document.createElement('canvas'), g = c.getContext('2d');
        c.width = this.canvas.width; c.height = this.canvas.height;
        g.scale(ratio, ratio);
        g.fillStyle = color(name);
        const bars = (notes, alpha) => {
          for (const n of notes) {
            const x = (n.startTime || 0) / this.length * w, x2 = n.endTime / this.length * w;
            g.globalAlpha = alpha(n);
            g.beginPath();
            g.roundRect(x, pad + (hi - n.pitch) * step + (step - thick) / 2, Math.max(1.5, x2 - x - .5), thick, Math.min(2, thick / 2));
            g.fill();
          }
        };
        bars(this.sequence.notes, () => .3);                                   // ringing on the pedal
        bars(this.raw.notes, n => .5 + .5 * Math.min(1, (n.velocity || 64) / 100));  // key held down
        return c;
      };
      this.layers = [layer('--note'), layer('--accent')];
      this.draw();
    }

    draw() {
      this.timeLabel.textContent = this.position > 0 || this.state ? `${clock(this.position)} / ${clock(this.length)}` : '';
      this.canvas.setAttribute('aria-valuemax', Math.round(this.length));
      this.canvas.setAttribute('aria-valuenow', Math.round(this.position));
      this.canvas.setAttribute('aria-valuetext', clock(this.position));
      if (!this.layers) return;
      const g = this.canvas.getContext('2d'), {width: w, height: h} = this.canvas, ratio = devicePixelRatio || 1;
      const x = t => Math.round(t / this.length * w);
      g.clearRect(0, 0, w, h);
      g.drawImage(this.layers[0], 0, 0);
      const [from, to] = this.trim ? [x(this.trim[0]), x(this.trim[1])] : [0, x(this.position)];
      if (to > from) g.drawImage(this.layers[1], from, 0, to - from, h, from, 0, to - from, h);
      g.fillStyle = color('--accent');
      if (this.trim) {
        g.globalAlpha = .1; g.fillRect(from, 0, to - from, h); g.globalAlpha = 1;
        for (const edge of [from, to]) {
          g.beginPath();
          g.roundRect(clamp(edge - 3 * ratio, 0, w - 6 * ratio), 0, 6 * ratio, h, 3 * ratio);
          g.fill();
        }
      }
      if (this.position > 0 || this.state === 'playing') {
        g.fillStyle = color('--text');
        g.fillRect(clamp(x(this.position) - ratio / 2, 0, w - ratio), 0, 1.5 * ratio, h);
      }
    }
  }
  return Clip;
})();
