// FL-Studio-style piano roll: keys on the left, time running right, playhead
// that the view follows while playing. Pure canvas, redrawn every frame by app.js.

const KEYS_W = 58;
const RULER_H = 24;
const LANE_H = 26;
const BLACK = new Set([1, 3, 6, 8, 10]);

export class PianoRoll {
  constructor(root, { onSeek, onSelect, onKey, noteName }) {
    this.root = root;
    this.cv = document.createElement('canvas');
    this.cv.className = 'roll-canvas';
    root.appendChild(this.cv);
    this.g = this.cv.getContext('2d');
    this.onSeek = onSeek;
    this.onSelect = onSelect;
    this.onKey = onKey;
    this.noteName = noteName;
    this.notes = [];
    this.chords = [];
    this.beats = [];
    this.ends = [];
    this.m = 4;
    this.pad = 0;
    this.sel = null;          // {t0, t1}
    this.pxPerBeat = 64;
    this.viewStart = 0;
    this.lastUser = 0;
    this.follow = true;
    this.lo = 36;
    this.hi = 84;
    this.colors = {};
    this._bind();
    new ResizeObserver(() => this.resize()).observe(root);
  }

  // rows: optional [{midi, name, color}] top to bottom (drum lanes instead of piano keys)
  setData({ notes, chords, beats, ends, m, pad, duration, focusBass, rows }) {
    this.rows = rows || null;
    this.rowOf = rows ? new Map(rows.map((r, k) => [r.midi, k])) : null;
    this.notes = notes.slice().sort((a, b) => a.t0 - b.t0);
    this.maxDur = this.notes.reduce((x, n) => Math.max(x, n.t1 - n.t0), 0);
    this.chords = chords;
    this.beats = beats;
    this.ends = ends;
    this.m = m;
    this.pad = pad;
    this.duration = duration;
    const n = beats.length;
    this.beatDur = n > 2 ? (beats[n - 1] - beats[1]) / (n - 2) : 0.5;
    let lo = 127, hi = 0;
    for (const x of this.notes) { lo = Math.min(lo, x.midi); hi = Math.max(hi, x.midi); }
    if (lo > hi) { lo = focusBass ? 28 : 48; hi = focusBass ? 52 : 72; }
    lo -= 2; hi += 2;
    const minSpan = focusBass ? 18 : 30;
    while (hi - lo < minSpan) { lo--; if (hi - lo < minSpan) hi++; }
    this.lo = Math.max(0, lo);
    this.hi = Math.min(127, hi);
  }

  get pps() { return this.pxPerBeat / this.beatDur; }

  resize() {
    const dpr = devicePixelRatio || 1;
    const w = this.root.clientWidth, h = this.root.clientHeight;
    if (!w || !h) return;
    this.cv.width = Math.round(w * dpr);
    this.cv.height = Math.round(h * dpr);
    this.cv.style.width = w + 'px';
    this.cv.style.height = h + 'px';
    this.W = w;
    this.H = h;
    this.dpr = dpr;
  }

  xOf(t) { return KEYS_W + (t - this.viewStart) * this.pps; }
  tOf(x) { return this.viewStart + (x - KEYS_W) / this.pps; }

  draw(time, playing) {
    if (!this.W) this.resize();
    if (!this.W) return;
    const { g, W, H } = this;
    const viewW = W - KEYS_W;
    // follow the playhead (sits 25% in) unless the user just scrolled
    if (playing && this.follow && performance.now() - this.lastUser > 2500) {
      const target = time - (viewW * 0.25) / this.pps;
      this.viewStart += (target - this.viewStart) * 0.18;
    }
    this.viewStart = Math.max(-0.5, Math.min(this.viewStart, (this.duration || 0) - viewW / this.pps * 0.5));
    const t0 = this.viewStart, t1 = this.tOf(W);
    const top = RULER_H + LANE_H;
    const drum = !!this.rows;
    const rows = drum ? this.rows.length : this.hi - this.lo + 1;
    const rowH = drum ? Math.min(64, (H - top) / rows) : (H - top) / rows;
    const yOf = drum ? (midi) => top + (this.rowOf.get(midi) ?? -10) * rowH
      : (midi) => top + (this.hi - midi) * rowH;

    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.fillStyle = '#0c0d11';
    g.fillRect(0, 0, W, H);

    // pitch rows (or drum lanes)
    if (drum) {
      this.rows.forEach((r, k) => {
        const y = top + k * rowH;
        g.fillStyle = k % 2 ? '#111419' : '#14171d';
        g.fillRect(KEYS_W, y, viewW, rowH);
        g.fillStyle = '#1d2129';
        g.fillRect(KEYS_W, y + rowH - 1, viewW, 1);
      });
    }
    for (let p = this.lo; p <= this.hi && !drum; p++) {
      const y = yOf(p);
      g.fillStyle = BLACK.has(p % 12) ? '#0d0f13' : '#13161c';
      g.fillRect(KEYS_W, y, viewW, rowH);
      if (p % 12 === 0) {
        g.fillStyle = '#262b35';
        g.fillRect(KEYS_W, y + rowH - 1, viewW, 1);
      }
    }

    // selection
    if (this.sel) {
      const a = Math.max(KEYS_W, this.xOf(this.sel.t0)), b = Math.min(W, this.xOf(this.sel.t1));
      if (b > a) {
        g.fillStyle = 'rgba(122,162,255,0.13)';
        g.fillRect(a, 0, b - a, H);
        g.fillStyle = '#7aa2ff';
        g.fillRect(a, 0, 1.5, H);
        g.fillRect(b - 1.5, 0, 1.5, H);
      }
    }

    // beat & bar lines + ruler
    g.fillStyle = '#111318';
    g.fillRect(KEYS_W, 0, viewW, RULER_H);
    g.fillStyle = '#0f1115';
    g.fillRect(KEYS_W, RULER_H, viewW, LANE_H);
    let i = Math.max(0, lowerBound(this.beats, t0) - 1);
    g.font = '700 10px Archivo, sans-serif';
    g.textBaseline = 'middle';
    // Subdivision lines between beats: 16ths when there's room (at least 9 px apart),
    // else 8ths, else none. 8ths are drawn a little stronger than 16ths.
    const div = this.pxPerBeat >= 36 ? 4 : this.pxPerBeat >= 18 ? 2 : 1;
    if (div > 1) {
      for (let j = i; j < this.beats.length - 1 && this.beats[j] <= t1; j++) {
        const a = this.beats[j], step = (this.beats[j + 1] - a) / div;
        for (let k = 1; k < div; k++) {
          const x = Math.round(this.xOf(a + k * step)) + 0.5;
          if (x < KEYS_W) continue;
          g.fillStyle = div === 4 && k % 2 ? '#1a1e26' : '#222731';
          g.fillRect(x, RULER_H + LANE_H, 1, H - RULER_H - LANE_H);
        }
      }
    }
    for (; i < this.beats.length && this.beats[i] <= t1; i++) {
      const x = Math.round(this.xOf(this.beats[i])) + 0.5;
      if (x < KEYS_W) continue;
      const isBar = (i + this.pad) % this.m === 0;
      g.fillStyle = isBar ? '#3a4150' : '#2b303b';
      g.fillRect(x, RULER_H, 1, H - RULER_H);
      if (isBar) {
        const bar = Math.floor((i + this.pad) / this.m) + (this.pad ? 0 : 1);
        g.fillStyle = '#7c8494';
        g.fillText(String(bar), x + 5, RULER_H / 2);
        g.fillStyle = '#3a404c';
        g.fillRect(x, 0, 1, RULER_H);
      } else if (this.pxPerBeat > 24) {
        g.fillStyle = '#262b35';
        g.fillRect(x, RULER_H - 6, 1, 6);
      }
    }
    g.fillStyle = '#20242c';
    g.fillRect(KEYS_W, RULER_H - 1, viewW, 1);
    g.fillRect(KEYS_W, top - 1, viewW, 1);

    // chord lane
    g.font = '750 12px Archivo, sans-serif';
    for (const c of this.chords) {
      if (c.t1 < t0 || c.t0 > t1 || !c.label) continue;
      const x0 = Math.max(KEYS_W, this.xOf(c.t0)), x1 = this.xOf(c.t1);
      const w = x1 - x0 - 2;
      if (w < 4) continue;
      const active = time >= c.t0 && time < c.t1;
      g.fillStyle = c.color;
      g.globalAlpha = active ? 0.32 : 0.14;
      roundRect(g, x0 + 1, RULER_H + 3, w, LANE_H - 6, 4);
      g.fill();
      g.globalAlpha = 1;
      g.fillStyle = c.color;
      g.fillRect(x0 + 1, RULER_H + 3, 2, LANE_H - 6);
      if (w > 18) {
        g.save();
        g.beginPath();
        g.rect(x0 + 1, RULER_H, w, LANE_H);
        g.clip();
        g.fillStyle = active ? '#ffffff' : '#d5d9e1';
        g.fillText(c.label, x0 + 8, RULER_H + LANE_H / 2);
        g.restore();
      }
    }

    // notes
    const sounding = new Map();
    g.save();
    g.beginPath();
    g.rect(KEYS_W, top, viewW, H - top);
    g.clip();
    g.font = `700 ${Math.max(8, Math.min(11, rowH - 3))}px Archivo, sans-serif`;
    let k = Math.max(0, lowerBoundBy(this.notes, t0 - this.maxDur - 0.01));
    for (; k < this.notes.length; k++) {
      const n = this.notes[k];
      if (n.t0 > t1) break;
      if (n.t1 < t0) continue;
      if (drum ? !this.rowOf.has(n.midi) : (n.midi < this.lo || n.midi > this.hi)) continue;
      const x = this.xOf(n.t0);
      const w = Math.max(3, (n.t1 - n.t0) * this.pps - 1);
      const y = yOf(n.midi) + (drum ? rowH * 0.18 : 1);
      const h = drum ? Math.max(4, rowH * 0.64) : Math.max(2, rowH - 2);
      const on = time >= n.t0 && time < n.t1;
      if (on) sounding.set(n.midi, n.color);
      if (on) { g.shadowColor = n.color; g.shadowBlur = 12; }
      g.fillStyle = n.color;
      g.globalAlpha = on ? 1 : drum ? 0.3 + 0.5 * ((n.vel ?? 100) / 127) : 0.6;
      roundRect(g, x, y, w, h, Math.min(3, h / 2));
      g.fill();
      g.globalAlpha = 1;
      g.shadowBlur = 0;
      g.fillStyle = 'rgba(255,255,255,0.22)';
      g.fillRect(x + 1, y, Math.max(0, w - 2), 1);
      if (!drum && w > 30 && h >= 9) {
        g.fillStyle = on ? '#0a0b0e' : 'rgba(10,11,14,0.85)';
        g.fillText(this.noteName(n.midi), x + 4, y + h / 2 + 0.5);
      }
    }
    g.restore();

    // playhead
    const px = this.xOf(time);
    if (px >= KEYS_W && px <= W) {
      g.fillStyle = '#ff5a24';
      g.shadowColor = '#ff5a24';
      g.shadowBlur = 10;
      g.fillRect(Math.round(px) - 1, RULER_H, 2, H - RULER_H);
      g.shadowBlur = 0;
      g.beginPath();
      g.moveTo(px - 6, 0); g.lineTo(px + 6, 0); g.lineTo(px, 9); g.closePath();
      g.fill();
    }

    // keyboard (or drum names)
    g.fillStyle = '#111318';
    g.fillRect(0, 0, KEYS_W, H);
    if (drum) {
      g.font = '700 10px Archivo, sans-serif';
      this.rows.forEach((r, k) => {
        const y = top + k * rowH;
        const hit = sounding.get(r.midi);
        g.fillStyle = hit ? r.color : '#171a21';
        g.fillRect(0, y, KEYS_W - 1, rowH - 1);
        g.fillStyle = hit ? '#0a0b0e' : r.color;
        g.fillRect(0, y, 3, rowH - 1);
        g.fillStyle = hit ? '#0a0b0e' : '#aab0bc';
        g.save();
        g.beginPath();
        g.rect(0, y, KEYS_W - 2, rowH);
        g.clip();
        g.fillText(r.name, 8, y + rowH / 2);
        g.restore();
      });
    }
    for (let p = this.lo; p <= this.hi && !drum; p++) {
      const y = yOf(p);
      const black = BLACK.has(p % 12);
      const hit = sounding.get(p);
      g.fillStyle = hit || (black ? '#1b1e25' : '#e3e6ec');
      g.fillRect(black ? 0 : 0, y, black ? KEYS_W * 0.62 : KEYS_W - 1, Math.max(1, rowH - (black ? 0 : 1)));
      if (!black && !hit) {
        g.fillStyle = '#c4c9d3';
        g.fillRect(KEYS_W * 0.62, y, KEYS_W * 0.38 - 1, Math.max(1, rowH - 1));
      }
      if (p % 12 === 0 && rowH >= 7) {
        g.fillStyle = hit ? '#0a0b0e' : '#5b6170';
        g.font = '700 9px Archivo, sans-serif';
        g.fillText(this.noteName(p), KEYS_W - 24, y + rowH / 2);
      }
    }
    g.fillStyle = '#20242c';
    g.fillRect(KEYS_W - 1, 0, 1, H);
    g.fillStyle = '#111318';
    g.fillRect(0, 0, KEYS_W, top);
    g.fillStyle = '#4f5664';
    g.font = '700 9px Archivo, sans-serif';
    g.fillText('BAR', 10, RULER_H / 2);
    g.fillText('CHORD', 10, RULER_H + LANE_H / 2);
    this._geom = { top, rowH };
  }

  _bind() {
    const cv = this.cv;
    let drag = null;
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const tm = this.tOf(e.offsetX);
        this.pxPerBeat = Math.max(10, Math.min(400, this.pxPerBeat * Math.exp(-e.deltaY * 0.01)));
        this.viewStart = tm - (e.offsetX - KEYS_W) / this.pps;
      } else {
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        this.viewStart += d / this.pps;
      }
      this.lastUser = performance.now();
    }, { passive: false });

    cv.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this._geom) return;
      const x = e.offsetX, y = e.offsetY;
      cv.setPointerCapture(e.pointerId);
      if (x < KEYS_W) {
        if (y >= this._geom.top && !this.rows) this.onKey?.(this.hi - Math.floor((y - this._geom.top) / this._geom.rowH));
        return;
      }
      if (y < RULER_H + LANE_H) {
        const t = this.tOf(x);
        drag = { kind: 'sel', t, moved: false };
      } else {
        drag = { kind: 'pan', x, start: this.viewStart, moved: false };
      }
    });
    cv.addEventListener('pointermove', (e) => {
      if (!drag) {
        cv.style.cursor = e.offsetX < KEYS_W ? 'pointer' : e.offsetY < RULER_H + LANE_H ? 'text' : 'grab';
        return;
      }
      if (drag.kind === 'pan') {
        const dx = e.offsetX - drag.x;
        if (Math.abs(dx) > 3) drag.moved = true;
        if (drag.moved) {
          this.viewStart = drag.start - dx / this.pps;
          this.lastUser = performance.now();
          cv.style.cursor = 'grabbing';
        }
      } else {
        const t = this.tOf(e.offsetX);
        if (Math.abs(t - drag.t) * this.pps > 4) drag.moved = true;
        if (drag.moved) this.onSelect?.(Math.min(t, drag.t), Math.max(t, drag.t));
      }
    });
    cv.addEventListener('pointerup', (e) => {
      if (drag && !drag.moved) this.onSeek?.(this.tOf(e.offsetX));
      drag = null;
    });
  }

  reveal(time) {
    this.viewStart = time - ((this.W - KEYS_W) * 0.25) / this.pps;
    this.lastUser = 0;
  }
}

function lowerBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; }
  return lo;
}
function lowerBoundBy(notes, t) {
  let lo = 0, hi = notes.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (notes[m].t0 < t) lo = m + 1; else hi = m; }
  return lo;
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
}
