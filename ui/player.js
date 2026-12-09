// Audio playback on a single AudioContext: song, optional loop, a beat-locked
// metronome and a chord preview synth. Output device follows setSinkId().

export class Player {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
    this.songGain = this.ctx.createGain();
    this.songGain.connect(this.master);
    this.clickGain = this.ctx.createGain();
    this.clickGain.gain.value = 0.5;
    this.clickGain.connect(this.master);
    this.mix = null;       // full song
    this.stems = {};       // separated stems: bass, drums, chords (when ready)
    this.stem = 'mix';     // what is heard: 'mix' or a stem name
    this.source = null;
    this.playing = false;
    this.offset = 0;        // song position when (re)started
    this.startedAt = 0;     // ctx time when (re)started
    this.loop = null;       // {a, b} seconds
    this.beats = [];
    this.beatsPerBar = 4;
    this.firstDownbeat = 0;
    this.clickOn = false;
    this._clickTimer = null;
    this._nextClick = 0;
    this.onEnded = null;
  }

  async setSink(deviceId) {
    if (typeof this.ctx.setSinkId !== 'function') return false;
    await this.ctx.setSinkId(deviceId === 'default' ? '' : deviceId);
    return true;
  }

  load(buffer) {
    this.stop();
    this.mix = buffer;
    this.stems = {};
    this.stem = 'mix';
    this.offset = 0;
    this.loop = null;
  }

  // The buffer being heard: the soloed stem when it's available, else the mix.
  get buffer() { return this.stems[this.stem] || this.mix; }
  get bass() { return this.stems.bass || null; }

  setStemBuffer(name, buffer) {
    this.stems[name] = buffer;
    if (this.stem === name) this._restart();
  }
  setBassStem(buffer) { this.setStemBuffer('bass', buffer); }

  setStem(stem) {
    if (stem === this.stem) return;
    this.stem = stem;
    this._restart();
  }

  async _restart() {
    if (!this.playing) return;
    const t = this.time;
    this.stop();
    this.offset = t;
    await this.play();
  }

  get duration() { return this.mix ? this.mix.duration : 0; }

  get time() {
    if (!this.playing) return this.offset;
    let t = this.offset + (this.ctx.currentTime - this.startedAt);
    if (this.loop && t >= this.loop.b) {
      const len = this.loop.b - this.loop.a;
      t = this.loop.a + ((t - this.loop.a) % len);
    }
    return Math.min(t, this.duration);
  }

  async play() {
    if (!this.buffer || this.playing) return;
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (this.offset >= this.duration - 0.01) this.offset = 0;
    if (this.loop && (this.offset < this.loop.a || this.offset >= this.loop.b)) this.offset = this.loop.a;
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.connect(this.songGain);
    if (this.loop) {
      src.loop = true;
      src.loopStart = this.loop.a;
      src.loopEnd = this.loop.b;
    }
    src.onended = () => {
      if (this.source !== src) return;
      this.playing = false;
      this.offset = this.duration;
      this._stopClicks();
      this.onEnded?.();
    };
    this.startedAt = this.ctx.currentTime + 0.02;
    src.start(this.startedAt, this.offset);
    this.source = src;
    this.playing = true;
    this._startClicks();
  }

  pause() {
    if (!this.playing) return;
    this.offset = this.time;
    this.stop();
  }

  stop() {
    if (this.source) {
      const s = this.source;
      this.source = null;
      try { s.stop(); } catch {}
      s.disconnect();
    }
    this.playing = false;
    this._stopClicks();
  }

  async toggle() { this.playing ? this.pause() : await this.play(); }

  async seek(t) {
    const was = this.playing;
    this.stop();
    this.offset = Math.max(0, Math.min(t, this.duration));
    if (was) await this.play();
  }

  async setLoop(loop) {
    const t = this.time;
    const was = this.playing;
    this.stop();
    this.loop = loop && loop.b - loop.a > 0.05 ? loop : null;
    this.offset = t;
    if (was) await this.play();
  }

  setVolume(v) { this.songGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }

  // ------------------------------------------------------------ metronome

  setGrid(beats, beatsPerBar, firstDownbeat) {
    this.beats = beats;
    this.beatsPerBar = beatsPerBar;
    this.firstDownbeat = firstDownbeat;
  }

  setClick(on) {
    this.clickOn = on;
    if (on && this.playing) this._startClicks();
    if (!on) this._stopClicks();
  }

  _startClicks() {
    this._stopClicks();
    if (!this.clickOn || !this.beats.length) return;
    const t = this.time;
    this._nextClick = lowerBound(this.beats, t - 0.001);
    this._clickTimer = setInterval(() => this._scheduleClicks(), 25);
    this._scheduleClicks();
  }

  _stopClicks() {
    clearInterval(this._clickTimer);
    this._clickTimer = null;
  }

  _scheduleClicks() {
    if (!this.playing) return;
    const now = this.time;
    const horizon = now + 0.12;
    if (this._nextClick > 0 && this.beats[this._nextClick - 1] > now + 0.2) {
      this._nextClick = lowerBound(this.beats, now);   // looped back
    }
    while (this._nextClick < this.beats.length && this.beats[this._nextClick] < horizon) {
      const bt = this.beats[this._nextClick];
      if (bt >= now - 0.005) {
        const when = this.ctx.currentTime + (bt - now);
        const down = (this._nextClick - this.firstDownbeat) % this.beatsPerBar === 0;
        this._click(when, down);
      }
      this._nextClick++;
    }
  }

  _click(when, accent) {
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.frequency.value = accent ? 1760 : 1175;
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(accent ? 0.9 : 0.55, when + 0.001);
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
    o.connect(g).connect(this.clickGain);
    o.start(when);
    o.stop(when + 0.06);
  }

  // ------------------------------------------------------------ chord preview

  async previewNotes(midis, dur = 1.2) {
    if (this.ctx.state !== 'running') await this.ctx.resume();
    const t = this.ctx.currentTime + 0.01;
    const out = this.ctx.createGain();
    out.gain.value = 0.18 / Math.max(1, Math.sqrt(midis.length));
    out.connect(this.master);
    for (const m of midis) {
      const f = 440 * 2 ** ((m - 69) / 12);
      for (const [h, a] of [[1, 1], [2, 0.35], [3, 0.15]]) {
        const o = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        o.type = 'sine';
        o.frequency.value = f * h;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(a, t + 0.008);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
        o.connect(g).connect(out);
        o.start(t);
        o.stop(t + dur + 0.05);
      }
    }
  }
}

export function lowerBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}
