import { Player, lowerBound } from './player.js';
import * as T from './theory.js';
import { buildMidi } from './midi.js';
import { Recorder, listDevices } from './recorder.js';
import { PianoRoll } from './roll.js';

const api = window.chordgrid;
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ settings

const DEFAULTS = { output: 'default', input: 'default', barsPerRow: 4, spelling: 'auto', follow: true, volume: 0.9, soloBass: true, layout: 'grid' };
const settings = (() => {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('chordgrid.settings') || '{}') }; }
  catch { return { ...DEFAULTS }; }
})();
// Solo per view: what you hear in Chords, Bass and Drums view. Older settings only had
// soloBass.
if (!settings.solo || typeof settings.solo !== 'object') {
  settings.solo = { chords: false, bass: settings.soloBass !== false, drums: true };
}
function saveSettings() {
  try { localStorage.setItem('chordgrid.settings', JSON.stringify(settings)); } catch {}
}

// ------------------------------------------------------------ state

const player = new Player();
const recorder = new Recorder();
const state = {
  analysis: null,
  name: '',
  recBuffer: null,
  view: 'chords',        // chords | bass | drums | both
  detail: 'extended',    // simple | extended
  voicings: false,
  beatScale: 1,          // 0.5 | 1 | 2
  meter: null,           // override beats per bar
  dbShift: 0,            // bar-line shift in beats
  model: null,
  sel: null,             // {a, b} beat indices, b exclusive
  loopOn: false,
  cur: -1,
  layout: 'grid',        // grid | roll
  bassLine: null,        // transcribed bass notes [{t0,t1,midi,vel}]
  drumHits: null,        // transcribed drum hits [{t, drum, vel}]
  bassJob: 0,            // token for the background separation
  sessionId: null,       // History entry of the open song
};
state.layout = settings.layout === 'roll' ? 'roll' : 'grid';
let cells = [];          // beat index -> cell element
let laneNotes = [];      // bass-view note elements [{el, t0, t1}], sorted by t0
let laneCur = -1;
let lastUserScroll = 0;

player.setVolume(settings.volume);
$('vol').value = settings.volume;

// ------------------------------------------------------------ helpers

const fmtTime = (t) => {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};
// Circle-of-fifths hue so related chords get related colours.
const hue = (pc) => `oklch(0.76 0.14 ${((pc * 7) % 12) * 30 + 25})`;

let toastTimer;
function toast(msg, err = false, ms = 3500) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('err', err);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function chordHTML(ch, detail) {
  const p = T.chordParts(ch, detail);
  if (ch.root < 0) return 'N.C.';
  const suf = p.suffix === 'm' ? 'm' : p.suffix ? `<sup>${p.suffix.replace('(', '<wbr>(')}</sup>` : '';
  return `${p.root}${suf}${p.bass ? `<wbr><span class="sl">/${p.bass}</span>` : ''}`;
}

function findAt(list, t) {
  // list sorted by t0, non-overlapping. Returns index or -1.
  let lo = 0, hi = list.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].t0 <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 && t < list[ans].t1 ? ans : -1;
}

// The bass line as notes: the transcribed stem when we have it, else one note per beat-run.
function bassLine() {
  if (state.bassLine) return state.bassLine;
  return (state.analysis?.bass || []).map((b) => ({ t0: b.t0, t1: b.t1, midi: b.midi, vel: 90 }));
}
function bassNoteAt(t) {
  const bl = bassLine();
  const k = findAt(bl, t);
  return k >= 0 ? bl[k] : null;
}
// Drum kinds, top to bottom as on a drum machine. gm = General MIDI note for export.
const DRUMS = [
  { id: 'crash', name: 'Crash', short: 'CR', gm: 49, color: '#ff7ac6' },
  { id: 'ride', name: 'Ride', short: 'RD', gm: 51, color: '#d38cff' },
  { id: 'hho', name: 'Open hat', short: 'OH', gm: 46, color: '#9b8cff' },
  { id: 'hhc', name: 'Hi-hat', short: 'HH', gm: 42, color: '#7aa2ff' },
  { id: 'tomh', name: 'High tom', short: 'T1', gm: 50, color: '#4fd8c4' },
  { id: 'tomm', name: 'Mid tom', short: 'T2', gm: 47, color: '#45c2a6' },
  { id: 'toml', name: 'Floor tom', short: 'T3', gm: 43, color: '#3aa98c' },
  { id: 'snare', name: 'Snare', short: 'SN', gm: 38, color: '#ffd166' },
  { id: 'kick', name: 'Kick', short: 'KK', gm: 36, color: '#ff6b3d' },
];
const DRUM = Object.fromEntries(DRUMS.map((d) => [d.id, d]));
const drumHits = () => state.drumHits || [];
// rows worth showing: the ones this song uses, plus kick / snare / hi-hat
function drumRows() {
  const used = new Set(drumHits().map((h) => h.drum));
  return DRUMS.filter((d) => used.has(d.id) || ['kick', 'snare', 'hhc'].includes(d.id));
}
const HIT_GLOW = 0.13;          // seconds a hit stays lit

// beat time for any index, extrapolating before the first and after the last beat
function beatTime(i) {
  const M = state.model;
  const per = M.n > 1 ? M.beats[M.n - 1] - M.beats[M.n - 2] : 0.5;
  if (i < 0) return M.beats[0] + i * per;
  if (i >= M.n) return M.ends[M.n - 1] + (i - M.n) * per;
  return M.beats[i];
}
// fractional beat position of a time (for MIDI export of real-timed notes)
function beatPos(t) {
  const M = state.model;
  const i = Math.max(0, Math.min(M.n - 1, lowerBound(M.beats, t + 1e-6) - 1));
  const len = M.ends[i] - M.beats[i] || 0.5;
  return i + (t - M.beats[i]) / len;
}

// ------------------------------------------------------------ model (beats -> chords)

function buildModel() {
  const a = state.analysis;
  let beats = a.beats.slice();
  let fd = a.firstDownbeat;
  if (state.beatScale === 2) {
    const nb = [];
    for (let i = 0; i < beats.length; i++) {
      nb.push(beats[i]);
      if (i + 1 < beats.length) nb.push((beats[i] + beats[i + 1]) / 2);
    }
    beats = nb;
    fd *= 2;
  } else if (state.beatScale === 0.5) {
    const start = fd % 2;
    beats = beats.filter((_, i) => i >= start && (i - start) % 2 === 0);
    fd = (fd - start) / 2;
  }
  beats = beats.filter((b) => b < a.duration - 0.05);
  const n = beats.length;
  const period = n > 1 ? beats[n - 1] - beats[n - 2] : 0.5;
  const ends = beats.map((b, i) => (i + 1 < n ? beats[i + 1] : Math.min(b + period, a.duration)));
  const m = state.meter || a.beatsPerBar;
  const p = (((fd + state.dbShift) % m) + m) % m;
  const chordIdx = new Int32Array(n);
  const bassIdx = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const mid = (Math.max(beats[i], 0) + ends[i]) / 2;
    chordIdx[i] = findAt(a.chords, mid);
    bassIdx[i] = findAt(a.bass, mid);
  }
  state.model = { beats, ends, n, m, p, pad: p ? m - p : 0, bpm: a.bpm * state.beatScale, chordIdx, bassIdx };
  player.setGrid(beats, m, p);
}

const chordAt = (i) => {
  const k = state.model.chordIdx[i];
  return k >= 0 ? state.analysis.chords[k] : { root: -1 };
};
const bassAt = (i) => {
  const k = state.model.bassIdx[i];
  return k >= 0 ? state.analysis.bass[k] : null;
};
const sameChord = (i, j) => state.model.chordIdx[i] === state.model.chordIdx[j]
  || (chordAt(i).root < 0 && chordAt(j).root < 0)
  || T.chordSymbol(chordAt(i), state.detail) === T.chordSymbol(chordAt(j), state.detail);
const sameBass = (i, j) => (bassAt(i)?.pc ?? -1) === (bassAt(j)?.pc ?? -1);

// ------------------------------------------------------------ grid rendering

function renderGrid() {
  const M = state.model;
  const grid = $('grid');
  grid.innerHTML = '';
  grid.classList.toggle('mode-bass', state.view === 'bass');
  grid.classList.toggle('mode-drums', state.view === 'drums');
  const dRows = state.view === 'drums' ? drumRows() : null;
  cells = new Array(M.n);
  laneNotes = [];
  bassRange = null;
  const per = Math.max(1, +settings.barsPerRow);
  const nBars = Math.ceil((M.pad + M.n) / M.m);
  const keySegs = state.analysis.keySegments || [];
  let keySegShown = 0;
  const frag = document.createDocumentFragment();

  for (let b0 = 0; b0 < nBars; b0 += per) {
    // Key change marker before the row where a new key starts.
    const rowStartBeat = Math.max(0, b0 * M.m - M.pad);
    const rowT = M.beats[Math.min(rowStartBeat, M.n - 1)];
    while (keySegShown + 1 < keySegs.length && keySegs[keySegShown + 1].t0 <= M.ends[Math.min(rowStartBeat + per * M.m - 1, M.n - 1)]) {
      keySegShown++;
      if (keySegs[keySegShown].t0 >= rowT - 0.01 || b0 > 0) {
        const kc = document.createElement('div');
        kc.className = 'keychange';
        kc.textContent = `Key change → ${T.keyName(keySegs[keySegShown])}`;
        frag.appendChild(kc);
      }
    }
    const head = document.createElement('div');
    head.className = 'row-head';
    const firstBar = M.pad ? b0 : b0 + 1;
    const lastBar = Math.min(b0 + per, nBars) - 1 + (M.pad ? 0 : 1);
    head.innerHTML = `<span class="t">${fmtTime(Math.max(0, rowT))}</span><span>Bars ${firstBar}–${lastBar}</span>`;
    frag.appendChild(head);
    const row = document.createElement('div');
    row.className = 'row';
    row.style.gridTemplateColumns = `repeat(${per}, minmax(0, 1fr))`;
    for (let bar = b0; bar < Math.min(b0 + per, nBars); bar++) {
      const barEl = document.createElement('div');
      barEl.className = 'bar';
      barEl.style.gridTemplateColumns = `repeat(${M.m}, minmax(0, 1fr))`;
      const no = document.createElement('span');
      no.className = 'bar-no';
      no.textContent = M.pad ? bar : bar + 1;
      barEl.appendChild(no);
      if (state.view === 'bass') addBassLane(barEl, bar);
      if (dRows) addDrumLane(barEl, bar, dRows, bar === b0);
      for (let k = 0; k < M.m; k++) {
        const i = bar * M.m + k - M.pad;
        const cell = document.createElement('div');
        cell.className = 'cell';
        if (i < 0 || i >= M.n) {
          cell.classList.add('pad');
        } else {
          cell.dataset.i = i;
          fillCell(cell, i, bar === b0 && k === 0);
          // let a label spill over the empty beats that follow it in the same bar
          let span = 1;
          while (k + span < M.m && i + span < M.n && !labelAt(i + span)) span++;
          cell.style.setProperty('--span', span);
          const sym = cell.querySelector('.sym');
          if (sym && sym.textContent.length > 2 * span + 1) cell.classList.add(sym.textContent.length > 3 * span + 2 ? 'tighter' : 'tight');
          cells[i] = cell;
        }
        barEl.appendChild(cell);
      }
      row.appendChild(barEl);
    }
    frag.appendChild(row);
  }
  grid.appendChild(frag);
  laneNotes.sort((a, b) => a.t0 - b.t0);
  laneCur = -1;
  state.cur = -1;
  paintSelection();
  updatePlayhead(true);
}

let bassRange = null;
function addBassLane(barEl, bar) {
  const M = state.model;
  const first = bar * M.m - M.pad;
  const bt0 = beatTime(first), bt1 = beatTime(first + M.m);
  const bl = bassLine();
  if (!bassRange) {
    let lo = 127, hi = 0;
    for (const n of bl) { lo = Math.min(lo, n.midi); hi = Math.max(hi, n.midi); }
    if (lo > hi) { lo = 36; hi = 48; }
    bassRange = { lo: lo - 1, hi: Math.max(hi + 1, lo + 11) };
  }
  const { lo, hi } = bassRange;
  // chord of the bar, as a small reference label
  const ci = Math.max(0, first);
  if (ci < M.n && chordAt(ci).root >= 0) {
    const lab = document.createElement('span');
    lab.className = 'bar-chord';
    lab.innerHTML = chordHTML(chordAt(ci), 'simple');
    barEl.appendChild(lab);
  }
  const lane = document.createElement('div');
  lane.className = 'lane';
  const dur = bt1 - bt0;
  let k = Math.max(0, lowerBoundT0(bl, bt0) - 1);
  for (; k < bl.length && bl[k].t0 < bt1; k++) {
    const n = bl[k];
    if (n.t1 <= bt0) continue;
    const a = Math.max(n.t0, bt0), b = Math.min(n.t1, bt1);
    const el = document.createElement('div');
    el.className = 'bn';
    if (n.t0 < bt0) el.classList.add('cont-l');
    if (n.t1 > bt1) el.classList.add('cont-r');
    el.style.left = `${((a - bt0) / dur) * 100}%`;
    el.style.width = `calc(${((b - a) / dur) * 100}% - 1px)`;
    el.style.top = `${((hi - n.midi) / (hi - lo)) * 100}%`;
    if (n.t0 >= bt0) el.textContent = T.noteName(n.midi);
    lane.appendChild(el);
    laneNotes.push({ el, t0: n.t0, t1: n.t1, midi: n.midi });
  }
  barEl.appendChild(lane);
}
function addDrumLane(barEl, bar, rows, labels) {
  const M = state.model;
  const first = bar * M.m - M.pad;
  const bt0 = beatTime(first), bt1 = beatTime(first + M.m);
  const ci = Math.max(0, first);
  if (ci < M.n && chordAt(ci).root >= 0) {
    const lab = document.createElement('span');
    lab.className = 'bar-chord';
    lab.innerHTML = chordHTML(chordAt(ci), 'simple');
    barEl.appendChild(lab);
  }
  const lane = document.createElement('div');
  lane.className = 'dlane';
  lane.style.gridTemplateRows = `repeat(${rows.length}, 1fr)`;
  lane.style.setProperty('--beats', M.m);
  const rowEls = {};
  for (const d of rows) {
    const r = document.createElement('div');
    r.className = 'drow';
    if (labels) r.innerHTML = `<span class="dname">${d.short}</span>`;
    lane.appendChild(r);
    rowEls[d.id] = r;
  }
  const hits = drumHits();
  const dur = bt1 - bt0;
  for (let k = lowerBoundBy(hits, bt0, 't'); k < hits.length && hits[k].t < bt1; k++) {
    const h = hits[k];
    const r = rowEls[h.drum];
    if (!r) continue;
    const el = document.createElement('div');
    el.className = 'dh';
    el.style.left = `${((h.t - bt0) / dur) * 100}%`;
    el.style.setProperty('--dc', DRUM[h.drum].color);
    el.style.setProperty('--v', (h.vel / 127).toFixed(2));
    r.appendChild(el);
    laneNotes.push({ el, t0: h.t, t1: h.t + HIT_GLOW });
  }
  barEl.appendChild(lane);
}
function lowerBoundBy(list, t, key) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m][key] < t) lo = m + 1; else hi = m; }
  return lo;
}

function lowerBoundT0(list, t) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].t0 < t) lo = m + 1; else hi = m; }
  return lo;
}

// light the bass-lane notes that are sounding
function updateLane(t) {
  if (!laneNotes.length) return;
  for (const ln of laneNotes) {
    if (ln.on && !(t >= ln.t0 && t < ln.t1)) { ln.el.classList.remove('on'); ln.on = false; }
  }
  let k = Math.max(0, lowerBoundT0(laneNotes, t) - 1);
  while (k >= 0 && k < laneNotes.length && laneNotes[k].t0 <= t) {
    const ln = laneNotes[k];
    if (t < ln.t1 && !ln.on) { ln.el.classList.add('on'); ln.on = true; }
    k--;
    if (k >= 0 && t - laneNotes[k].t0 > 8) break;
  }
  const idx = lowerBoundT0(laneNotes, t);
  if (idx !== laneCur) {
    const lo = Math.min(idx, laneCur < 0 ? 0 : laneCur), hi = Math.max(idx, laneCur < 0 ? laneNotes.length : laneCur);
    for (let j = lo; j < hi && j < laneNotes.length; j++) laneNotes[j].el.classList.toggle('past', laneNotes[j].t1 <= t);
    if (laneCur < 0) laneNotes.forEach((ln) => ln.el.classList.toggle('past', ln.t1 <= t));
    laneCur = idx;
  }
}

function labelAt(i) {
  if (state.view === 'drums') return false;
  return state.view === 'bass' ? !sameBass(i, i - 1)
    : !sameChord(i, i - 1) || (state.view === 'both' && !sameBass(i, i - 1));
}

function fillCell(cell, i, rowStart) {
  const ch = chordAt(i);
  const bs = bassAt(i);
  const chordStart = i === 0 || !sameChord(i, i - 1);
  const bassStart = i === 0 || !sameBass(i, i - 1);
  let html = '';

  if (state.view === 'drums') {
    cell.innerHTML = '';
    return;
  }
  if (state.view === 'bass') {
    if (bs) {
      cell.classList.add('run');
      cell.style.setProperty('--hue', 'var(--bass)');
    }
    if (bs && (bassStart || rowStart)) {
      html = `<div class="sym${bassStart ? '' : ' repeat'}">${T.pcName(bs.pc)}</div>`;
      if (bassStart) cell.classList.add('start');
    } else if (!bs && (bassStart || rowStart)) {
      html = '<div class="sym">–</div>';
      cell.classList.add('nc');
    } else {
      html = '<div class="cont"></div>';
    }
  } else {
    if (ch.root >= 0) {
      cell.classList.add('run');
      cell.style.setProperty('--hue', hue(ch.root));
    }
    if (chordStart || rowStart) {
      html = `<div class="sym${chordStart ? '' : ' repeat'}">${chordHTML(ch, state.detail)}</div>`;
      if (ch.root < 0) cell.classList.add('nc');
      if (chordStart && ch.root >= 0) {
        cell.classList.add('start');
        if (ch.conf !== undefined && ch.conf < 0.3) cell.classList.add('lowconf');
      }
      if (chordStart && state.voicings && ch.root >= 0) {
        const v = T.voicing(ch, state.detail, true, state.view === 'both');
        html += `<div class="voi">${v.map(T.noteName).join(' ')}</div>`;
      }
    } else {
      html = '<div class="cont"></div>';
    }
    if (state.view === 'both' && bs && (bassStart || chordStart)) {
      html += `<div class="sub">♩ ${T.noteName(bs.midi)}</div>`;
    }
  }
  cell.innerHTML = html;
}

// ------------------------------------------------------------ layout: grid or piano roll

const roll = new PianoRoll($('roll'), {
  onSeek: (t) => { player.seek(Math.max(0, t)); },
  onSelect: (t0, t1) => {
    const a = beatIndexAt(t0), b = beatIndexAt(t1) + 1;
    setSelection(b > a ? { a, b } : null);
  },
  onKey: (m) => player.previewNotes([m], 0.8),
  noteName: (m) => T.noteName(m),
});

function rollData() {
  const M = state.model;
  const a = state.analysis;
  const notes = [];
  const bassColor = '#4fd8c4';
  const bl = bassLine();
  if (state.view === 'drums') {
    const rows = drumRows();
    const step = (M.ends[0] - M.beats[0] || 0.5) / 4;              // a 16th note long
    const drumNotes = drumHits().filter((h) => DRUM[h.drum]).map((h) => ({
      t0: h.t, t1: h.t + step * 0.9, midi: DRUM[h.drum].gm, color: DRUM[h.drum].color, vel: h.vel,
    }));
    const chords = a.chords.filter((c) => c.root >= 0).map((c) => ({
      t0: c.t0, t1: c.t1, label: T.chordSymbol(c, state.detail), color: hue(c.root),
    }));
    return { notes: drumNotes, chords, beats: M.beats, ends: M.ends, m: M.m, pad: M.pad, duration: a.duration,
      rows: rows.map((d) => ({ midi: d.gm, name: d.name, color: d.color })) };
  }
  if (state.view !== 'bass') {
    if (a.midiNotes) {
      for (const n of a.midiNotes) {
        if (n.bass) continue;
        const ci = findAt(a.chords, n.t0 + 0.01);
        notes.push({ t0: n.t0, t1: n.t1, midi: n.midi, color: ci >= 0 && a.chords[ci].root >= 0 ? hue(a.chords[ci].root) : '#b4bac6' });
      }
    } else {
      for (const c of a.chords) {
        if (c.root < 0) continue;
        // the bass is drawn as its own line (both/bass views) or left out (chords view)
        const v = T.voicing(c, state.detail, state.voicings, state.view === 'both' && !bl.length);
        for (const m of v) notes.push({ t0: c.t0, t1: c.t1, midi: m, color: hue(c.root) });
      }
    }
  }
  if (state.view !== 'chords') for (const n of bl) notes.push({ t0: n.t0, t1: n.t1, midi: n.midi, color: bassColor });
  const chords = a.chords.filter((c) => c.root >= 0).map((c) => ({
    t0: c.t0, t1: c.t1, label: T.chordSymbol(c, state.detail), color: hue(c.root),
  }));
  return { notes, chords, beats: M.beats, ends: M.ends, m: M.m, pad: M.pad, duration: a.duration, focusBass: state.view === 'bass' };
}

function renderView() {
  updateExpName();
  const isRoll = state.layout === 'roll';
  $('roll').hidden = !isRoll;
  $('gridWrap').hidden = isRoll;
  setSegValue('segLayout', state.layout);
  syncSolo();
  $('voicingsWrap').hidden = state.view === 'bass' || state.view === 'drums';
  $('piano').hidden = state.view === 'drums';
  $('pads').hidden = state.view !== 'drums';
  if (isRoll) {
    roll.setData(rollData());
    roll.sel = selTimes();
    roll.resize();
    roll.reveal(player.time);
    laneNotes = [];
    updatePlayhead(true);
  } else {
    renderGrid();
  }
  applyStem();
}

function selTimes() {
  const M = state.model;
  return state.sel ? { t0: Math.max(0, M.beats[state.sel.a]), t1: M.ends[state.sel.b - 1] } : null;
}

// Solo: in Chords, Bass or Drums view the player can switch to that separated stem
// (Chords = the harmony instruments: guitars, keys, pads). Both view plays the mix.
const SOLO_NAME = { chords: 'Solo chords', bass: 'Solo bass', drums: 'Solo drums' };
function applyStem() {
  const v = state.view;
  player.setStem(SOLO_NAME[v] && settings.solo[v] ? v : 'mix');
}
function syncSolo() {
  const v = state.view;
  $('soloWrap').hidden = !SOLO_NAME[v];
  if (!SOLO_NAME[v]) return;
  $('soloLabel').textContent = SOLO_NAME[v];
  $('chkSolo').checked = !!settings.solo[v];
}

// ------------------------------------------------------------ playhead

function beatIndexAt(t) {
  const M = state.model;
  return Math.max(0, Math.min(M.n - 1, lowerBound(M.beats, t + 1e-4) - 1));
}

function updatePlayhead(force = false) {
  if (!state.model) return;
  const t = player.time;
  $('tNow').textContent = fmtTime(t);
  const i = beatIndexAt(t);
  if (i === state.cur && !force) return;
  const old = state.cur;
  if (old >= 0 && cells[old]) cells[old].classList.remove('cur');
  // update "past" shading only across the changed span
  const lo = Math.min(old < 0 ? 0 : old, i);
  const hi = Math.max(old < 0 ? cells.length - 1 : old, i);
  for (let k = lo; k <= hi; k++) cells[k]?.classList.toggle('past', k < i);
  if (force) cells.forEach((c, k) => c?.classList.toggle('past', k < i));
  cells[i]?.classList.add('cur');
  state.cur = i;
  updateNow(i);
}

function followScroll() {
  if (!settings.follow || !player.playing || state.cur < 0) return;
  if (performance.now() - lastUserScroll < 2500) return;
  const cell = cells[state.cur];
  if (!cell) return;
  const wrap = $('gridWrap');
  const row = cell.closest('.row');
  const target = Math.max(0, row.offsetTop - wrap.clientHeight * 0.28);
  const d = target - wrap.scrollTop;
  if (Math.abs(d) > 1) wrap.scrollTop += d * 0.14;
}

function loop() {
  if (state.model) {
    updatePlayhead();
    const t = player.time;
    if (state.layout === 'roll') roll.draw(t, player.playing);
    else {
      followScroll();
      if (state.view === 'bass' || state.view === 'drums') updateLane(t);
    }
    if (state.view === 'bass') updateNowBass(t);
    if (state.view === 'drums') updateNowDrums(t);
    drawOverview();
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

$('gridWrap').addEventListener('wheel', () => (lastUserScroll = performance.now()), { passive: true });

// ------------------------------------------------------------ now-playing panel & piano

const PIANO_LO = 36, PIANO_HI = 84;
const pianoKeys = new Map();
(function buildPiano() {
  const el = $('piano');
  const whites = [];
  for (let m = PIANO_LO; m <= PIANO_HI; m++) if (![1, 3, 6, 8, 10].includes(m % 12)) whites.push(m);
  const w = 100 / whites.length;
  whites.forEach((m, k) => {
    const d = document.createElement('div');
    d.className = 'wk';
    d.style.left = `${k * w}%`;
    d.style.width = `${w}%`;
    if (m % 12 === 0) d.innerHTML = `<span class="lab">C${m / 12 - 1}</span>`;
    el.appendChild(d);
    pianoKeys.set(m, d);
  });
  for (let m = PIANO_LO; m <= PIANO_HI; m++) {
    if (![1, 3, 6, 8, 10].includes(m % 12)) continue;
    const left = whites.indexOf(m - 1);
    const d = document.createElement('div');
    d.className = 'bk';
    d.style.left = `${(left + 1) * w - w * 0.32}%`;
    d.style.width = `${w * 0.64}%`;
    el.appendChild(d);
    pianoKeys.set(m, d);
  }
})();

let nowNotes = [];
function setPiano(notes, bassNote, tones) {
  for (const [m, d] of pianoKeys) {
    d.classList.toggle('on', notes.includes(m) && m !== bassNote);
    d.classList.toggle('on-bass', m === bassNote);
  }
}

function updateNow(i) {
  const M = state.model;
  const ch = chordAt(i);
  const bs = bassAt(i);
  if (state.view === 'drums') {
    nowDrumKey = '';
    updateNowDrums(player.time);
    return;
  }
  if (state.view === 'bass') {
    nowBassNote = undefined;
    updateNowBass(player.time);
  } else {
    $('nowChord').innerHTML = chordHTML(ch, state.detail);
    if (ch.root >= 0) {
      const q = state.detail === 'simple' ? ch.simple : ch.quality;
      const rn = T.romanNumeral({ ...ch, quality: q }, state.analysis.key);
      $('nowSub').innerHTML = `${rn ? `<span class="roman">${rn}</span>` : ''}${T.pcName(ch.root)} ${T.qualityName(q)}`
        + (ch.bass !== null && ch.bass !== undefined ? `, ${T.pcName(ch.bass)} in the bass` : '');
      const withBass = state.view === 'both';
      nowNotes = T.voicing(ch, state.detail, state.voicings, withBass);
      const tones = T.chordTones(ch, state.detail);
      // the keyboard starts at C2: lift a lower bass note into view
      const shown = withBass ? nowNotes.map((m, k) => (k ? m : clampBass(m))) : nowNotes;
      setPiano(shown, withBass ? shown[0] : -1, tones);
      $('nowTones').textContent = (state.voicings ? nowNotes.map(T.noteName) : tones.map(T.pcName)).join('  ');
    } else {
      $('nowSub').textContent = 'No chord';
      nowNotes = [];
      setPiano([], -1, []);
      $('nowTones').textContent = '';
    }
  }
  if (state.view === 'bass') return;
  // next change
  let j = i + 1;
  const same = state.view === 'bass' ? sameBass : sameChord;
  while (j < M.n && same(j, i)) j++;
  if (j < M.n) {
    const label = state.view === 'bass'
      ? (bassAt(j) ? T.pcName(bassAt(j).pc) : '–')
      : chordHTML(chordAt(j), state.detail);
    $('nowNext').innerHTML = `Next: <b>${label}</b> in ${j - i} beat${j - i > 1 ? 's' : ''}`;
  } else $('nowNext').textContent = '';
}

const clampBass = (m) => { while (m < PIANO_LO) m += 12; return m; };

let nowBassNote;
function updateNowBass(t) {
  const n = bassNoteAt(t);
  if (n === nowBassNote) return;
  nowBassNote = n;
  const ch = chordAt(beatIndexAt(t));
  $('nowChord').innerHTML = n ? `${T.pcName(n.midi)}<span class="sl" style="font-size:22px"> ${Math.floor(n.midi / 12) - 1}</span>` : '–';
  $('nowSub').innerHTML = ch.root >= 0 ? `Bass under ${chordHTML(ch, state.detail)}` : '';
  nowNotes = n ? [n.midi] : [];
  setPiano([], n ? clampBass(n.midi) : -1, []);
  const bl = bassLine();
  let k = n ? bl.indexOf(n) + 1 : lowerBoundT0(bl, t);
  while (k < bl.length && n && bl[k].midi === n.midi) k++;
  $('nowTones').textContent = n ? `${T.noteName(n.midi)} · ${((n.t1 - n.t0) / ((state.model.ends[0] - state.model.beats[0]) || 0.5)).toFixed(1)} beats` : '';
  $('nowNext').innerHTML = k < bl.length ? `Next: <b>${T.noteName(bl[k].midi)}</b> at ${fmtTime(bl[k].t0)}` : '';
}

// Drums view: bar.beat counter, the chord underneath, and pads that flash on each hit.
const padEls = {};
(function buildPads() {
  for (const d of DRUMS.filter((x) => x.id !== 'ride')) {
    const el = document.createElement('div');
    el.className = 'pad';
    el.textContent = d.name;
    el.style.setProperty('--dc', d.color);
    $('pads').appendChild(el);
    padEls[d.id] = el;
  }
  padEls.ride = padEls.crash;           // one cymbal pad for both
})();
let nowDrumKey = '';
function updateNowDrums(t) {
  const M = state.model;
  const i = beatIndexAt(t);
  const bar = Math.floor((i + M.pad) / M.m) + (M.pad ? 0 : 1);
  const beat = ((i + M.pad) % M.m) + 1;
  const hits = drumHits();
  const lit = new Set();
  for (let k = lowerBoundBy(hits, t - HIT_GLOW, 't'); k < hits.length && hits[k].t <= t; k++) lit.add(hits[k].drum);
  for (const [id, el] of Object.entries(padEls)) el.classList.toggle('hit', lit.has(id) || (id === 'crash' && lit.has('ride')));
  const key = `${bar}.${beat}`;
  if (key === nowDrumKey) return;
  nowDrumKey = key;
  $('nowChord').innerHTML = `${bar}<span class="sl" style="font-size:26px">.${beat}</span>`;
  const ch = chordAt(i);
  $('nowSub').innerHTML = ch.root >= 0 ? `Bar ${bar}, beat ${beat} · over ${chordHTML(ch, 'simple')}` : `Bar ${bar}, beat ${beat}`;
  const b0 = beatTime(i - beat + 1), b1 = beatTime(i - beat + 1 + M.m);
  const inBar = {};
  for (let k = lowerBoundBy(hits, b0, 't'); k < hits.length && hits[k].t < b1; k++) inBar[hits[k].drum] = (inBar[hits[k].drum] || 0) + 1;
  $('nowTones').textContent = hits.length
    ? DRUMS.filter((d) => inBar[d.id]).map((d) => `${d.short} ×${inBar[d.id]}`).join('  ') || 'No hits in this bar'
    : (state.bassJob && bassStatusText() ? 'Drums appear once the stems are separated…' : 'No drums found');
  $('nowNext').textContent = '';
}

$('piano').addEventListener('click', () => {
  if (nowNotes.length) player.previewNotes(nowNotes.map(clampBass));
});

// ------------------------------------------------------------ key / scale panel

function renderInfo() {
  const a = state.analysis;
  T.setSpelling(settings.spelling, a.key);
  $('keyName').textContent = T.keyName(a.key);
  $('keyConf').textContent = `${Math.round(a.key.confidence * 100)}% sure`;
  $('keyAlt').textContent = 'Or: ' + a.key.alternatives.slice(0, 2).map(T.keyName).join(', ');
  $('scales').innerHTML = a.scales.slice(0, 4).map((s) => `
    <div class="scale"><span class="nm">${T.pcName(s.tonic)} ${s.name}</span><span class="fit">${Math.round(s.fit * 100)}%</span>
    <span class="meterbar"><i style="width:${Math.round(s.fit * 100)}%"></i></span>
    <span class="notes">${T.scaleNotes(s).join(' ')}</span></div>`).join('');
  const ks = a.keySegments || [];
  $('keyChanges').innerHTML = ks.length > 1
    ? '<div class="card-h" style="margin:4px 0 4px">Key changes</div>' + ks.map((k) => `<div><span>${fmtTime(k.t0)}</span><span>${T.keyName(k)}</span></div>`).join('')
    : '';
  const M = state.model;
  const facts = [
    ['Tempo', `${M.bpm.toFixed(M.bpm % 1 ? 1 : 0)} BPM${a.tempoStable ? '' : ' (average, tempo varies)'}`],
    ['Meter', `${M.m}/4`],
    ['Length', `${fmtTime(a.duration)} · ${Math.ceil((M.pad + M.n) / M.m)} bars`],
  ];
  if (a.tuningCents !== undefined && Math.abs(a.tuningCents) >= 5) facts.push(['Tuning', `${a.tuningCents > 0 ? '+' : ''}${a.tuningCents}¢ from A440`]);
  facts.push(['Source', a.source === 'midi' ? 'MIDI file' : 'Audio']);
  $('facts').innerHTML = facts.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('');

  $('bpmVal').textContent = M.bpm.toFixed(M.bpm % 1 ? 1 : 0);
  $('bpmBadge').textContent = a.tempoStable ? '' : 'varies';
  $('docChips').innerHTML = `<span class="chip key">${T.keyName(a.key)}</span>`
    + `<span class="chip">${M.bpm.toFixed(M.bpm % 1 ? 1 : 0)} BPM</span><span class="chip">${M.m}/4</span>`;
  for (const b of $('segMeter').children) b.classList.toggle('on', +b.dataset.v === M.m);
}

// ------------------------------------------------------------ overview (waveform strip)

let peaks = null;
let overviewBg = null;
function computePeaks(buffer) {
  const W = 1600;
  const chs = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) chs.push(buffer.getChannelData(c));
  const len = buffer.length;
  const out = new Float32Array(W);
  const step = Math.max(1, Math.floor(len / W));
  for (let x = 0; x < W; x++) {
    let mx = 0;
    const s0 = Math.floor((x * len) / W);
    for (let i = s0; i < Math.min(len, s0 + step); i += 4) {
      for (const d of chs) mx = Math.max(mx, Math.abs(d[i]));
    }
    out[x] = mx;
  }
  const max = Math.max(...out) || 1;
  return out.map((v) => v / max);
}

function renderOverviewBg() {
  const cv = $('overview');
  const dpr = devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h || !peaks) return;
  cv.width = w * dpr;
  cv.height = h * dpr;
  overviewBg = document.createElement('canvas');
  overviewBg.width = cv.width;
  overviewBg.height = cv.height;
  const g = overviewBg.getContext('2d');
  g.scale(dpr, dpr);
  const dur = state.analysis.duration;
  // chord band: rounded segments along the bottom
  for (const c of state.analysis.chords) {
    if (c.root < 0) continue;
    const x0 = (c.t0 / dur) * w, x1 = (c.t1 / dur) * w;
    g.fillStyle = hue(c.root);
    g.globalAlpha = 0.9;
    g.beginPath();
    g.roundRect(x0, h - 4, Math.max(1, x1 - x0 - 1), 4, 2);
    g.fill();
  }
  g.globalAlpha = 1;
  // mirrored bar waveform
  g.fillStyle = '#353b47';
  const mid = (h - 8) / 2;
  const step = 3;
  for (let x = 0; x < w; x += step) {
    let v = 0;
    const a = Math.floor((x / w) * peaks.length), b = Math.max(a + 1, Math.floor(((x + step) / w) * peaks.length));
    for (let k = a; k < b; k++) v = Math.max(v, peaks[k] || 0);
    const hh = Math.max(1.5, v * mid * 0.95);
    g.beginPath();
    g.roundRect(x, mid - hh, step - 1, hh * 2, 1);
    g.fill();
  }
}

function drawOverview() {
  const cv = $('overview');
  if (!overviewBg || cv.width !== Math.round(cv.clientWidth * (devicePixelRatio || 1))) renderOverviewBg();
  if (!overviewBg) return;
  const g = cv.getContext('2d');
  const dpr = devicePixelRatio || 1;
  const w = cv.width / dpr, h = cv.height / dpr;
  const dur = state.analysis.duration;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, cv.width, cv.height);
  g.drawImage(overviewBg, 0, 0);
  g.scale(dpr, dpr);
  const x = (player.time / dur) * w;
  // played portion tint
  g.globalCompositeOperation = 'source-atop';
  g.fillStyle = '#ff5a24';
  g.fillRect(0, 0, x, h - 6);
  g.globalCompositeOperation = 'source-over';
  if (state.sel) {
    const M = state.model;
    const a = Math.max(0, M.beats[state.sel.a]), b = M.ends[state.sel.b - 1];
    g.fillStyle = 'rgba(122,162,255,0.2)';
    g.fillRect((a / dur) * w, 0, ((b - a) / dur) * w, h);
  }
  g.fillStyle = '#fff';
  g.fillRect(Math.round(x) - 1, 0, 2, h);
}

(function overviewSeek() {
  const cv = $('overview');
  let dragging = false;
  const seekTo = (e) => {
    const r = cv.getBoundingClientRect();
    const t = ((e.clientX - r.left) / r.width) * state.analysis.duration;
    player.seek(t);
    lastUserScroll = 0;
    scrollToBeat(beatIndexAt(t));
  };
  cv.addEventListener('pointerdown', (e) => { if (!state.model) return; dragging = true; cv.setPointerCapture(e.pointerId); seekTo(e); });
  cv.addEventListener('pointermove', (e) => dragging && seekTo(e));
  cv.addEventListener('pointerup', () => (dragging = false));
})();
window.addEventListener('resize', () => { overviewBg = null; });

function scrollToBeat(i) {
  const cell = cells[i];
  if (!cell) return;
  const wrap = $('gridWrap');
  const row = cell.closest('.row');
  wrap.scrollTop = Math.max(0, row.offsetTop - wrap.clientHeight * 0.28);
}

// ------------------------------------------------------------ selection

function paintSelection() {
  const s = state.sel;
  cells.forEach((c, i) => {
    if (!c) return;
    const inSel = s && i >= s.a && i < s.b;
    c.classList.toggle('sel', !!inSel);
    c.classList.toggle('sel-a', !!s && i === s.a);
    c.classList.toggle('sel-b', !!s && i === s.b - 1);
  });
  const M = state.model;
  if (s && M) {
    const t0 = Math.max(0, M.beats[s.a]), t1 = M.ends[s.b - 1];
    const barOf = (i) => Math.floor((i + M.pad) / M.m) + (M.pad ? 0 : 1);
    const b0 = barOf(s.a), b1 = barOf(s.b - 1);
    $('selInfo').textContent = `${b0 === b1 ? `Bar ${b0}` : `Bars ${b0}–${b1}`} · ${s.b - s.a} beats · ${fmtTime(t0)}–${fmtTime(t1)}`;
    $('btnExport').lastChild.textContent = 'Export MIDI…';
  } else {
    $('selInfo').textContent = 'Drag across the grid to select bars (shift-click to extend). Export uses the whole song when nothing is selected.';
    $('btnExport').lastChild.textContent = 'Export song MIDI…';
  }
  $('btnLoop').disabled = !s;
  $('btnClearSel').disabled = !s;
  updateExpName();
  roll.sel = M ? selTimes() : null;
  $('btnLoop').classList.toggle('on', state.loopOn);
}

function setSelection(sel) {
  state.sel = sel;
  if (state.loopOn) {
    if (sel) applyLoop();
    else { state.loopOn = false; player.setLoop(null); }
  }
  paintSelection();
}

function applyLoop() {
  const M = state.model;
  const s = state.sel;
  player.setLoop(state.loopOn && s ? { a: Math.max(0, M.beats[s.a]), b: M.ends[s.b - 1] } : null);
}

(function gridPointer() {
  const grid = $('grid');
  let drag = null;
  const cellAt = (e) => document.elementFromPoint(e.clientX, e.clientY)?.closest('.cell[data-i]');
  grid.addEventListener('pointerdown', (e) => {
    const cell = e.target.closest('.cell[data-i]');
    if (!cell || e.button !== 0) return;
    const i = +cell.dataset.i;
    const anchor = e.shiftKey && state.sel ? state.sel.a : i;
    drag = { anchor, start: i, moved: e.shiftKey && !!state.sel };
    if (drag.moved) setSelection({ a: Math.min(anchor, i), b: Math.max(state.sel.b - 1, i) + 1 });
    grid.setPointerCapture(e.pointerId);
  });
  grid.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const cell = cellAt(e);
    if (!cell) return;
    const j = +cell.dataset.i;
    if (j !== drag.start) drag.moved = true;
    if (drag.moved) setSelection({ a: Math.min(drag.anchor, j), b: Math.max(drag.anchor, j) + 1 });
    // auto-scroll while dragging near the edges
    const r = $('gridWrap').getBoundingClientRect();
    if (e.clientY > r.bottom - 40) $('gridWrap').scrollTop += 12;
    if (e.clientY < r.top + 40) $('gridWrap').scrollTop -= 12;
  });
  grid.addEventListener('pointerup', () => {
    if (drag && !drag.moved) {
      // plain click: jump there
      player.seek(Math.max(0, state.model.beats[drag.start]));
      lastUserScroll = performance.now();
    }
    drag = null;
  });
})();

$('btnClearSel').onclick = () => setSelection(null);
$('btnLoop').onclick = () => {
  state.loopOn = !state.loopOn && !!state.sel;
  applyLoop();
  paintSelection();
};

// ------------------------------------------------------------ toolbar

function segControl(id, onPick) {
  const seg = $(id);
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    for (const x of seg.children) x.classList.toggle('on', x === b);
    onPick(b.dataset.v);
  });
}
const setSegValue = (id, v) => { for (const x of $(id).children) x.classList.toggle('on', x.dataset.v === String(v)); };

function regrid(keepTime = true) {
  const t = player.time;
  const selT = state.sel ? [state.model.beats[state.sel.a], state.model.ends[state.sel.b - 1]] : null;
  buildModel();
  if (selT) {
    const a = beatIndexAt(selT[0] + 0.01);
    const b = beatIndexAt(selT[1] - 0.01) + 1;
    state.sel = b > a ? { a, b } : null;
  }
  renderView();
  renderInfo();
  if (keepTime) scrollToBeat(beatIndexAt(t));
}

segControl('segView', (v) => setView(v));
function setView(v) {
  state.view = v;
  setSegValue('segView', v);
  renderView();
  soloNotReady();
}
function soloNotReady() {
  const v = state.view;
  if (!SOLO_NAME[v] || !settings.solo[v] || player.stems[v] || !state.model) return;
  if (v === 'drums' && state.analysis?.source === 'midi') return;      // no drum part
  toast(bassStatusText() ? `${bassStatusText()}: the ${v} stem isn't ready yet, playing the full mix.`
    : `The ${v} stem isn't ready yet, playing the full mix.`);
}
segControl('segLayout', (v) => { state.layout = v; settings.layout = v; saveSettings(); renderView(); });
$('chkSolo').onchange = (e) => {
  if (!SOLO_NAME[state.view]) return;
  settings.solo[state.view] = e.target.checked;
  saveSettings();
  applyStem();
  soloNotReady();
};
segControl('segDetail', (v) => { state.detail = v; renderView(); });
segControl('segMeter', (v) => { state.meter = +v; state.dbShift = 0; regrid(); });
segControl('segRecSource', (v) => setRecSource(v));
$('chkVoicings').onchange = (e) => { state.voicings = e.target.checked; renderView(); };
$('chkClick').onchange = (e) => player.setClick(e.target.checked);
$('bpmHalf').onclick = () => { if (state.beatScale > 0.5) { state.beatScale /= 2; state.dbShift = 0; regrid(); } };
$('bpmDouble').onclick = () => { if (state.beatScale < 2) { state.beatScale *= 2; state.dbShift = 0; regrid(); } };
$('dbLeft').onclick = () => { state.dbShift -= 1; regrid(); };
$('dbRight').onclick = () => { state.dbShift += 1; regrid(); };
$('vol').oninput = (e) => { settings.volume = +e.target.value; player.setVolume(settings.volume); saveSettings(); };
$('btnPlay').onclick = () => togglePlay();

async function togglePlay() {
  if (!state.model) return;
  await player.toggle();
  document.body.classList.toggle('playing', player.playing);
  if (player.playing) lastUserScroll = 0;
}
player.onEnded = () => document.body.classList.remove('playing');

// ------------------------------------------------------------ loading & analysis

let progressOff = null;
function showProgress(title) {
  $('progTitle').textContent = title;
  $('progStage').textContent = 'Starting…';
  $('progFill').style.width = '2%';
  $('progress').hidden = false;
  progressOff?.();
  progressOff = api.onProgress((m) => {
    $('progStage').textContent = m.stage;
    $('progFill').style.width = `${Math.round(m.progress * 100)}%`;
  });
}
function hideProgress() {
  $('progress').hidden = true;
  progressOff?.();
  progressOff = null;
}
$('progCancel').onclick = () => api.cancelAnalysis();

async function toMono44k(buffer) {
  const sr = 44100;
  const off = new OfflineAudioContext(1, Math.ceil(buffer.duration * sr), sr);
  const src = off.createBufferSource();
  src.buffer = buffer;
  src.connect(off.destination);
  src.start();
  const out = await off.startRendering();
  return out.getChannelData(0);
}

function stopCurrent() {
  state.bassJob++;
  api.cancelBass();
  player.stop();
  document.body.classList.remove('playing');
}

// origin says where the song came from, for History:
//   { kind: 'file', path }  { kind: 'youtube', url, ext }  { kind: 'recording' }
//   { sessionId, ext }      reopening a History entry (nothing new is saved)
async function openBytes(name, bytes, origin = { kind: 'file' }) {
  const ext = (origin.ext || name.split('.').pop()).toLowerCase();
  stopCurrent();
  try {
    if (ext === 'mid' || ext === 'midi') {
      showProgress(`Analysing ${name}`);
      const { analysis, audio, stems } = await api.analyzeMidi(bytes.slice(0));
      const buffer = await player.ctx.decodeAudioData(audio);
      setSong(name, buffer, analysis, null);
      for (const [k, b] of Object.entries(stems || {})) player.setStemBuffer(k, await player.ctx.decodeAudioData(b));
      applyStem();
      remember(origin, name, analysis, bytes, 'mid');
    } else {
      showProgress(`Analysing ${name}`);
      $('progStage').textContent = 'Decoding audio…';
      let buffer;
      try {
        buffer = await player.ctx.decodeAudioData(bytes.slice(0));
      } catch {
        throw new Error(`Can't decode "${name}". Try WAV, MP3, AIFF, FLAC, M4A or OGG.`);
      }
      await analyseBuffer(name, buffer, null, origin, bytes);
    }
  } catch (e) {
    hideProgress();
    if (!String(e.message).includes('cancelled')) toast(cleanErr(e), true, 7000);
  }
}

const cleanErr = (e) => String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function analyseBuffer(name, buffer, recBuffer, origin, bytes = null) {
  showProgress(`Analysing ${name}`);
  const pcm = await toMono44k(buffer);
  const analysis = await api.analyzeAudio(pcm.buffer, 44100);
  setSong(name, buffer, analysis, recBuffer);
  remember(origin, name, analysis, bytes, name.split('.').pop());
  startBassSeparation(buffer, pcm);
}

// ------------------------------------------------------------ history

// Save a freshly analysed song to History. Files on disk are referenced by
// path; recordings and downloads are stored, since they exist nowhere else.
async function remember(origin, name, analysis, bytes, ext) {
  if (!origin || origin.sessionId) { state.sessionId = origin?.sessionId || null; return; }
  const meta = { name, kind: origin.kind, source: analysis.source, duration: analysis.duration, key: analysis.key, bpm: analysis.bpm };
  let audio = null;
  let audioExt = null;
  if (origin.path) meta.sourcePath = origin.path;
  else if (origin.kind === 'recording') { audio = encodeWav(state.recBuffer); audioExt = 'wav'; }
  else if (bytes) { audio = bytes; audioExt = origin.ext || ext; }
  if (origin.url) meta.url = origin.url;
  try {
    const saved = await api.history.add({ meta, analysis, audio, audioExt });
    if (state.analysis === analysis) state.sessionId = saved.id;
  } catch (e) {
    console.warn('could not save to history', e);
  }
}

async function openSession(id) {
  $('histDialog').hidden = true;
  showProgress('Opening from History');
  let res;
  try {
    res = await api.history.load(id);
  } catch (e) {
    hideProgress();
    toast(cleanErr(e), true, 8000);
    return;
  }
  const { meta, analysis, bytes } = res;
  if (analysis.source === 'midi') {          // MIDI has to be re-rendered to audio anyway
    openBytes(meta.name, bytes, { sessionId: id, ext: 'mid' });
    return;
  }
  stopCurrent();
  let buffer;
  try {
    buffer = await player.ctx.decodeAudioData(bytes);
  } catch {
    hideProgress();
    toast(`Couldn’t decode the audio of “${meta.name}”.`, true, 7000);
    return;
  }
  setSong(meta.name, buffer, analysis, meta.kind === 'recording' ? buffer : null);
  state.sessionId = id;
  startBassSeparation(buffer);
}

const KIND_LABEL = { file: 'File', recording: 'Recording', youtube: 'YouTube' };

// How a session's date reads in the list, e.g. "Today 14:05".
// TODO(human)
function fmtWhen(ts) {
  return new Date(ts).toLocaleString();
}

async function openHistory() {
  $('histDialog').hidden = false;
  await renderHistory();
}

async function renderHistory() {
  const list = $('histList');
  let items = [];
  try { items = await api.history.list(); } catch (e) { toast(cleanErr(e), true); }
  list.replaceChildren(...items.map(historyRow));
  $('histEmpty').hidden = items.length > 0;
}

function historyRow(s) {
  const row = document.createElement('div');
  row.className = 'hist-row' + (s.id === state.sessionId ? ' current' : '') + (s.missing ? ' missing' : '');

  const open = document.createElement('button');
  open.className = 'hist-open';
  open.title = s.missing ? `Original file not found: ${s.sourcePath}` : 'Open';
  const kind = document.createElement('span');
  kind.className = `hist-kind k-${s.kind}`;
  kind.textContent = s.source === 'midi' ? 'MIDI' : (KIND_LABEL[s.kind] || 'File');
  const main = document.createElement('span');
  main.className = 'hist-main';
  const name = document.createElement('span');
  name.className = 'hist-name';
  name.textContent = s.name;
  const sub = document.createElement('span');
  sub.className = 'hist-sub';
  const bits = [fmtWhen(s.created), fmtTime(s.duration)];
  if (s.key) bits.push(T.keyName(s.key));
  if (s.bpm) bits.push(`${Math.round(s.bpm)} BPM`);
  if (s.missing) bits.push('file moved or deleted');
  sub.textContent = bits.join(' · ');
  main.append(name, sub);
  open.append(kind, main);
  open.onclick = () => openSession(s.id);

  const rename = document.createElement('button');
  rename.className = 'btn ghost small';
  rename.textContent = 'Rename';
  rename.onclick = () => startRename(row, open, name, s);

  const del = document.createElement('button');
  del.className = 'btn ghost small hist-del';
  del.textContent = 'Delete';
  let armed = 0;
  del.onclick = async () => {
    if (!armed) {                                  // first click arms, second deletes
      del.textContent = 'Really delete?';
      del.classList.add('armed');
      armed = setTimeout(() => { armed = 0; del.textContent = 'Delete'; del.classList.remove('armed'); }, 3000);
      return;
    }
    clearTimeout(armed);
    try {
      await api.history.remove(s.id);
      if (state.sessionId === s.id) state.sessionId = null;
      row.remove();
      $('histEmpty').hidden = $('histList').children.length > 0;
    } catch (e) { toast(cleanErr(e), true); }
  };

  row.append(open, rename, del);
  return row;
}

// The text box goes next to the row's Open button, not inside it: inside a
// <button>, Space and Enter would also "press" the button and open the song.
function startRename(row, open, nameEl, s) {
  if (row.querySelector('input')) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'hist-input';
  input.value = s.name;
  open.hidden = true;
  open.after(input);
  row.classList.add('editing');
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (save && v && v !== s.name) {
      try {
        const meta = await api.history.rename(s.id, v);
        s.name = meta.name;
        if (state.sessionId === s.id) { state.name = s.name; $('docTitle').textContent = s.name; }
      } catch (e) { toast(cleanErr(e), true); }
    }
    nameEl.textContent = s.name;
    input.remove();
    open.hidden = false;
    row.classList.remove('editing');
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();                       // typing is never a shortcut
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

$('btnHistory').onclick = openHistory;
$('emptyHistory').onclick = openHistory;

function bassStatusText() {
  const el = $('bassStatus');
  return el.hidden ? '' : el.textContent;
}
function setBassStatus(text, kind = 'busy') {
  const el = $('bassStatus');
  el.hidden = !text;
  el.textContent = text || '';
  el.className = `status-pill ${kind}`;
  el.title = '';
}

let bassProgOff = null;
// Background job after the main analysis: bass, drums and chords stems, the bass line
// and the drum hits. Each view's Solo uses its stem once it's here.
// pcm (mono 44.1k, audio sources only): lets the drums check the beat grid and, if it's
// clearly off (kicks and snares between the beats, or drifting), re-run the chords on the
// corrected grid.
async function startBassSeparation(buffer, pcm = null) {
  const token = ++state.bassJob;
  let phase = 'stems';
  setBassStatus('Separating stems…');
  bassProgOff?.();
  bassProgOff = api.onBassProgress((m) => {
    if (token !== state.bassJob) return;
    const pct = Math.round(m.progress * 100);
    setBassStatus(phase === 'grid' ? `Fixing beat grid ${pct}%` : `${m.progress > 0.85 ? 'Transcribing' : 'Separating stems'} ${pct}%`);
  });
  const a0 = state.analysis;
  const grid = pcm && a0?.source === 'audio'
    ? { beats: a0.beats, beatsPerBar: a0.beatsPerBar, firstDownbeat: a0.firstDownbeat } : null;
  try {
    const sr = 44100;
    const off = new OfflineAudioContext(2, Math.ceil(buffer.duration * sr), sr);
    const src = off.createBufferSource();
    src.buffer = buffer;
    src.connect(off.destination);
    src.start();
    const st = await off.startRendering();
    const channels = [st.getChannelData(0).slice().buffer, st.getChannelData(1).slice().buffer];
    const res = await api.separateStems(channels, sr, grid);
    if (token !== state.bassJob) return;
    for (const [k, b] of Object.entries(res.stems || {})) {
      const decoded = await player.ctx.decodeAudioData(b);
      if (token !== state.bassJob) return;
      player.setStemBuffer(k, decoded);
    }
    state.bassLine = res.bassLine;
    state.drumHits = res.drumHits || [];
    if (state.model) renderView();
    const gc = res.gridCheck;
    // Only when the user hasn't adjusted the grid by hand in the meantime.
    // A song reopened from History has no pcm: its grid was already checked the first time.
    const untouched = !!pcm && state.analysis === a0 && state.beatScale === 1 && !state.meter && !state.dbShift;
    if (gc?.needsFix && untouched) {
      phase = 'grid';
      setBassStatus('Fixing beat grid…');
      const fixed = await api.reanalyzeAudio(pcm.buffer, 44100, {
        beats: gc.beats || a0.beats, bpm: gc.bpm ?? a0.bpm, tempoStable: a0.tempoStable,
        beatsPerBar: a0.beatsPerBar, downbeatParity: gc.downbeatParity,
      });
      if (token !== state.bassJob || state.analysis !== a0) return;
      applyGridFix(a0, fixed, gc.reason, token);
      return;
    }
    if (gc?.nudge && untouched) {
      const ms = Math.round(gc.nudge * 1000);
      applyGridFix(a0, shiftAnalysis(a0, gc.nudge), `moved ${ms > 0 ? 'later' : 'earlier'} by ${Math.abs(ms)} ms onto the drum hits`, token);
      return;
    }
    setBassStatus(res.stemMethod === 'demucs' ? 'Stems ready' : 'Stems (filtered) ready', 'ok');
    setTimeout(() => { if (token === state.bassJob) setBassStatus(''); }, 2500);
  } catch (e) {
    if (token !== state.bassJob) return;
    if (String(e.message).includes('cancelled')) return;
    if (phase === 'grid') {          // stems are fine; keep the original grid
      console.warn('beat grid fix failed', e);
      setBassStatus('Stems ready', 'ok');
      setTimeout(() => { if (token === state.bassJob) setBassStatus(''); }, 2500);
      return;
    }
    setBassStatus('Stem separation failed', 'err');
    console.warn('stem separation failed', e);
  } finally {
    if (token === state.bassJob) { bassProgOff?.(); bassProgOff = null; }
  }
}

// The same analysis with every time moved by d seconds (beat indices unchanged).
function shiftAnalysis(a, d) {
  const mv = (t) => (t <= 0 ? t : Math.min(a.duration, Math.max(0, +(t + d).toFixed(4))));
  const span = (x) => ({ ...x, t0: mv(x.t0), t1: mv(x.t1) });
  return {
    ...a,
    beats: a.beats.map((t) => +(t + d).toFixed(4)),
    chords: a.chords.map(span),
    bass: a.bass.map(span),
    keySegments: (a.keySegments || []).map(span),
  };
}

// Swap in the re-analysed song (same audio, corrected beats) and offer an Undo.
function applyGridFix(before, fixed, reason, token) {
  const swap = (a) => {
    state.analysis = a;
    state.beatScale = 1; state.meter = null; state.dbShift = 0;
    regrid();
    if (state.sessionId) api.history.update(state.sessionId, a).catch(() => {});
  };
  swap(fixed);
  const el = $('bassStatus');
  setBassStatus('Beat grid aligned to the drums', 'ok');
  el.title = reason || '';
  const undo = document.createElement('button');
  undo.className = 'pill-btn';
  undo.textContent = 'Undo';
  undo.onclick = () => {
    if (state.analysis === fixed) swap(before);
    setBassStatus('Original beat grid restored', 'ok');
    setTimeout(() => { if (token === state.bassJob) setBassStatus(''); }, 2500);
  };
  el.append(' ', undo);
  setTimeout(() => { if (token === state.bassJob && el.contains(undo)) setBassStatus(''); }, 12000);
}

function setSong(name, buffer, analysis, recBuffer) {
  hideProgress();
  state.analysis = analysis;
  state.name = name;
  state.recBuffer = recBuffer;
  state.sessionId = null;
  state.beatScale = 1;
  state.meter = null;
  state.dbShift = 0;
  state.sel = null;
  state.loopOn = false;
  player.load(buffer);
  state.bassLine = analysis.bassLine || null;
  state.drumHits = analysis.drumHits || null;
  setBassStatus('');
  peaks = computePeaks(buffer);
  overviewBg = null;
  $('docTitle').textContent = name;
  $('btnSaveRec').hidden = !recBuffer;
  $('empty').hidden = true;
  $('song').hidden = false;
  $('transport').hidden = false;
  $('tDur').textContent = fmtTime(analysis.duration);
  T.setSpelling(settings.spelling, analysis.key);
  buildModel();
  renderView();
  renderInfo();
  $('gridWrap').scrollTop = 0;
}

async function openDialog() {
  const f = await api.openFile();
  if (f) openBytes(f.name, f.bytes, { kind: 'file', path: f.path });
}
$('btnOpen').onclick = openDialog;
$('emptyOpen').onclick = openDialog;

// drag and drop anywhere
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); $('drop').classList.add('over'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); $('drop').classList.remove('over'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  $('drop').classList.remove('over');
  const file = e.dataTransfer.files[0];
  if (file) openBytes(file.name, await file.arrayBuffer(), { kind: 'file', path: api.pathForFile(file) || null });
});

// ------------------------------------------------------------ recording

let recSource = 'input';
let recRaf = 0;
function setRecSource(v) {
  recSource = v;
  $('recInputField').hidden = v !== 'input';
  $('recSystemHint').hidden = v !== 'system';
  $('ytField').hidden = v !== 'youtube';
  $('recLive').hidden = v === 'youtube';
  $('recStart').innerHTML = v === 'youtube' ? 'Analyse link' : '<span class="rec-dot"></span>Start recording';
  $('recStart').classList.toggle('rec', v !== 'youtube');
  $('recError').hidden = true;
  if (v === 'youtube') setTimeout(() => $('ytUrl').focus(), 0);
}

async function fillDeviceSelect(sel, list, current) {
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = 'default';
  def.textContent = 'System default';
  sel.appendChild(def);
  for (const d of list) {
    if (d.deviceId === 'default' || d.deviceId === 'communications') continue;
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || 'Unnamed device';
    sel.appendChild(o);
  }
  sel.value = [...sel.options].some((o) => o.value === current) ? current : 'default';
}

async function openRecord() {
  if (recorder.recording) return;
  player.pause();
  document.body.classList.remove('playing');
  $('recDialog').hidden = false;
  $('recTime').textContent = '0:00.0';
  $('recMeter').style.width = '0';
  $('recStart').hidden = false;
  $('recStop').hidden = true;
  setRecSource(recSource);
  try {
    if (!(await api.micAccess())) throw new Error('denied');
    const { inputs } = await listDevices();
    await fillDeviceSelect($('recInput'), inputs, settings.input);
  } catch (e) {
    showRecError('Microphone access was refused. Allow it in System Settings → Privacy & Security → Microphone.');
  }
}

function showRecError(msg) {
  $('recError').textContent = msg;
  $('recError').hidden = false;
}

async function openYoutube(url) {
  if (!url) { showRecError('Paste a YouTube link first.'); return; }
  $('recDialog').hidden = true;
  showProgress('Getting audio from YouTube');
  let res;
  try {
    res = await api.youtubeAudio(url);
  } catch (e) {
    hideProgress();
    const msg = cleanErr(e);
    if (msg !== 'cancelled') toast(`Couldn’t get that link: ${msg}`, true, 8000);
    return;
  }
  $('ytUrl').value = '';
  await openBytes(res.title, res.bytes, { kind: 'youtube', url, ext: res.ext });
}
$('ytUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('recStart').click(); });

$('recStart').onclick = async () => {
  $('recError').hidden = true;
  if (recSource === 'youtube') return openYoutube($('ytUrl').value.trim());
  try {
    if (recSource !== 'system' && !(await api.micAccess())) {
      showRecError('macOS is blocking the microphone for ChordGrid. Turn it on in System Settings → Privacy & Security → Microphone, then restart ChordGrid.');
      api.openPrivacySettings('Microphone');
      return;
    }
    await recorder.start({ source: recSource, deviceId: $('recInput').value });
  } catch (e) {
    if (e.message === 'SYSTEM_AUDIO_DENIED') {
      showRecError('macOS did not hand over the computer’s audio. Allow Screen & System Audio Recording for ChordGrid (Electron while developing), restart the app, and try again — or use a loopback driver such as BlackHole as the audio input.');
    } else {
      showRecError(`Couldn’t start recording: ${e.message}`);
    }
    return;
  }
  document.body.classList.add('recording');
  $('recStart').hidden = true;
  $('recStop').hidden = false;
  const tickRec = () => {
    const s = recorder.seconds;
    $('recTime').textContent = `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
    $('recMeter').style.width = `${Math.min(100, recorder.level * 100)}%`;
    recorder.level *= 0.9;
    recRaf = requestAnimationFrame(tickRec);
  };
  tickRec();
};

$('recStop').onclick = async () => {
  cancelAnimationFrame(recRaf);
  document.body.classList.remove('recording');
  const buf = await recorder.stop();
  $('recDialog').hidden = true;
  if (!buf || buf.duration < 2) {
    toast('Recording too short to analyse (needs at least 2 seconds).', true);
    return;
  }
  let peak = 0;
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i += 8) peak = Math.max(peak, Math.abs(d[i]));
  if (peak < 1e-4) {
    toast(recSource === 'system'
      ? 'The recording is silent: macOS may not be sharing system audio with ChordGrid yet. Check Screen & System Audio Recording permission.'
      : 'The recording is silent. Check the input device and its level.', true, 8000);
    return;
  }
  const now = new Date();
  const name = `Recording ${now.toLocaleDateString()} ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  try {
    await analyseBuffer(name, buf, buf, { kind: 'recording' });
  } catch (e) {
    hideProgress();
    if (!String(e.message).includes('cancelled')) toast(cleanErr(e), true, 7000);
  }
};

$('recInput').onchange = (e) => { settings.input = e.target.value; saveSettings(); };
$('openPrivacy').onclick = () => api.openPrivacySettings();
$('btnRecord').onclick = openRecord;
$('emptyRecord').onclick = openRecord;

// 16-bit PCM WAV with every channel of the buffer, interleaved (L R L R …).
function encodeWav(buffer) {
  const ch = buffer.numberOfChannels;
  const chans = Array.from({ length: ch }, (_, c) => buffer.getChannelData(c));
  const n = buffer.length;
  const sr = buffer.sampleRate;
  const block = ch * 2;
  const out = new DataView(new ArrayBuffer(44 + n * block));
  const w = (o, s) => [...s].forEach((c, k) => out.setUint8(o + k, c.charCodeAt(0)));
  w(0, 'RIFF'); out.setUint32(4, 36 + n * block, true); w(8, 'WAVE'); w(12, 'fmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true);
  out.setUint32(24, sr, true); out.setUint32(28, sr * block, true); out.setUint16(32, block, true); out.setUint16(34, 16, true);
  w(36, 'data'); out.setUint32(40, n * block, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < ch; c++, o += 2) out.setInt16(o, Math.max(-1, Math.min(1, chans[c][i])) * 32767, true);
  }
  return out.buffer;
}

$('btnSaveRec').onclick = async () => {
  if (!state.recBuffer) return;
  const p = await api.saveFile(encodeWav(state.recBuffer), `${state.name.replace(/[/:]/g, '-')}.wav`, [{ name: 'WAV audio', extensions: ['wav'] }]);
  if (p) toast(`Saved ${p.split('/').pop()}`);
};

// ------------------------------------------------------------ settings

async function openSettings() {
  $('setDialog').hidden = false;
  $('setBars').value = String(settings.barsPerRow);
  $('setSpelling').value = settings.spelling;
  $('setFollow').checked = settings.follow;
  try {
    const { inputs, outputs } = await listDevices();
    await fillDeviceSelect($('setOutput'), outputs, settings.output);
    await fillDeviceSelect($('setInput'), inputs, settings.input);
  } catch {}
}
$('btnSettings').onclick = openSettings;
$('setOutput').onchange = async (e) => {
  settings.output = e.target.value;
  saveSettings();
  try { await player.setSink(settings.output); toast('Output device changed'); }
  catch (err) { toast(`Couldn’t switch output: ${err.message}`, true); }
};
$('setInput').onchange = (e) => { settings.input = e.target.value; saveSettings(); };
$('setBars').onchange = (e) => { settings.barsPerRow = +e.target.value; saveSettings(); if (state.model) renderView(); };
$('setSpelling').onchange = (e) => {
  settings.spelling = e.target.value;
  saveSettings();
  if (state.model) { T.setSpelling(settings.spelling, state.analysis.key); renderView(); renderInfo(); }
};
$('setFollow').onchange = (e) => { settings.follow = e.target.checked; saveSettings(); };

(async () => {
  if (settings.output !== 'default') {
    try { await player.setSink(settings.output); } catch { settings.output = 'default'; }
  }
})();

// ------------------------------------------------------------ MIDI export
// What goes into the file follows the view: chords only, bass only, or both
// (chords without their bass note + a separate bass track).

let expWhat = 'chords';
const EXP_LABEL = { chords: 'chords', bass: 'bass', drums: 'drums', both: 'chords+bass', all: 'chords+bass+drums' };

// Restore the export options and keep them in sync with the settings.
for (const id of ['expVoicing', 'expBassTiming', 'expAlign']) {
  const saved = settings[id];
  if (saved !== undefined && [...$(id).options].some((o) => o.value === saved)) $(id).value = saved;
  $(id).addEventListener('change', () => { settings[id] = $(id).value; saveSettings(); updateExpName(); });
}

function buildExport(what = expWhat) {
  const M = state.model;
  const s = state.sel || { a: 0, b: M.n };
  const includeChords = ['chords', 'both', 'all'].includes(what);
  const includeBass = ['bass', 'both', 'all'].includes(what);
  const includeDrums = ['drums', 'all'].includes(what);
  const precise = $('expVoicing').value === 'precise';
  const segments = [];
  const bassSegments = [];
  const drumOut = [];
  const q = +$('expBassTiming').value;            // 16, 8 or 0 (as played)
  const grid = q ? 4 / q : 0;                      // in beats
  const snap = (b) => (grid ? Math.round(b / grid) * grid : b);
  if (includeChords) {
    let i = s.a;
    while (i < s.b) {
      let j = i + 1;
      while (j < s.b && sameChord(j, i)) j++;
      const ch = chordAt(i);
      if (ch.root >= 0) segments.push({ beat0: i - s.a, beat1: j - s.a, chordNotes: T.voicing(ch, state.detail, precise, false) });
      i = j;
    }
  }
  if (includeDrums) {
    for (const h of drumHits()) {
      const b = snap(beatPos(h.t)) - s.a;
      if (b < 0 || b >= s.b - s.a || !DRUM[h.drum]) continue;
      drumOut.push({ beat: b, gm: DRUM[h.drum].gm, vel: h.vel });
    }
  }
  if (includeBass) {
    for (const n of bassLine()) {
      let b0 = snap(beatPos(n.t0)) - s.a;
      let b1 = snap(beatPos(n.t1)) - s.a;
      if (grid && b1 - b0 < grid) b1 = b0 + grid;
      if (b1 <= 0 || b0 >= s.b - s.a) continue;
      b0 = Math.max(0, b0);
      b1 = Math.min(s.b - s.a, b1);
      let m = n.midi;
      while (m > 60) m -= 12;
      while (m < 24) m += 12;
      bassSegments.push({ beat0: b0, beat1: b1, midi: m, vel: n.vel });
    }
  }
  const leadIn = $('expAlign').value === 'bar' ? (s.a + M.pad) % M.m : 0;
  const bytes = buildMidi({
    segments, bassSegments, drumHits: drumOut, includeChords, includeBass, includeDrums, leadIn,
    bpm: M.bpm, beatsPerBar: M.m, name: state.name,
  });
  return { bytes, name: exportName(what), empty: !segments.length && !bassSegments.length && !drumOut.length };
}

function emptyExportMsg() {
  if (!state.drumHits && bassStatusText()) return 'The drums are still being separated. Try again in a few seconds.';
  return 'Nothing to export in this range.';
}

function exportName(what = expWhat) {
  const M = state.model;
  const s = state.sel || { a: 0, b: M.n };
  const base = state.name.replace(/\.[^.]+$/, '').replace(/[/:]/g, '-').trim() || 'ChordGrid';
  const barOf = (k) => Math.floor((k + M.pad) / M.m) + (M.pad ? 0 : 1);
  const bars = state.sel ? ` bars ${barOf(s.a)}-${barOf(s.b - 1)}` : '';
  const voi = ['chords', 'both', 'all'].includes(what) && $('expVoicing').value === 'simple' ? ' simple' : '';
  return `${base} ${EXP_LABEL[what]}${voi}${bars}.mid`;
}

function updateExpName() {
  if (!state.model) return;
  $('expDragName').textContent = exportName(expWhat);
  $('selDragName').textContent = exportName(state.view);
}

function setExpWhat(v) {
  expWhat = v;
  setSegValue('segExpWhat', v);
  $('expVoicingRow').hidden = !['chords', 'both', 'all'].includes(v);
  $('expBassRow').hidden = v === 'chords';
  $('expTimingLabel').textContent = v === 'drums' ? 'Drum timing' : v === 'all' ? 'Bass & drum timing' : 'Bass timing';
  updateExpName();
}
segControl('segExpWhat', setExpWhat);

function openExport() {
  if (!state.model) return;
  const M = state.model;
  $('expRange').textContent = state.sel ? $('selInfo').textContent : `Whole song · ${M.n} beats`;
  setExpWhat(state.view);
  $('expDialog').hidden = false;
}

$('expGo').onclick = async () => {
  const { bytes, name, empty } = buildExport();
  if (empty) { toast(emptyExportMsg(), true); return; }
  $('expDialog').hidden = true;
  const p = await api.saveFile(bytes.buffer, name, [{ name: 'MIDI', extensions: ['mid'] }]);
  if (p) toast(`Saved ${p.split('/').pop()}`);
};

// Drag icon shown under the cursor while dragging a MIDI file out.
let dragIcon = null;
function midiDragIcon() {
  if (dragIcon) return dragIcon;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = '#ff5a24';
  g.beginPath(); g.roundRect(4, 4, 56, 56, 12); g.fill();
  g.fillStyle = '#fff';
  for (const [x, w] of [[14, 6], [24, 6], [34, 6], [44, 6]]) g.fillRect(x, 16, w, 32);
  g.fillStyle = '#ff5a24';
  for (const x of [19, 39]) g.fillRect(x, 16, 6, 20);
  return (dragIcon = c.toDataURL('image/png'));
}

function dragMidi(e, what) {
  e.preventDefault();
  if (!state.model) return;
  const { bytes, name, empty } = buildExport(what);
  if (empty) { toast(emptyExportMsg(), true); return; }
  api.startDrag(bytes.buffer, name, midiDragIcon());
}
$('expDrag').addEventListener('dragstart', (e) => dragMidi(e, expWhat));
$('selDrag').addEventListener('dragstart', (e) => dragMidi(e, state.view));
$('btnExport').onclick = openExport;

// ------------------------------------------------------------ dialogs & keys

document.querySelectorAll('[data-close]').forEach((b) => {
  b.addEventListener('click', async () => {
    const ov = b.closest('.overlay');
    if (ov.id === 'recDialog' && recorder.recording) {
      cancelAnimationFrame(recRaf);
      document.body.classList.remove('recording');
      await recorder.cancel();
    }
    ov.hidden = true;
  });
});

window.addEventListener('keydown', (e) => {
  if (e.target.matches?.('input, select, textarea')) return;
  const meta = e.metaKey || e.ctrlKey;
  if (meta && e.key === 'o') { e.preventDefault(); openDialog(); return; }
  if (meta && e.key === 'r') { e.preventDefault(); openRecord(); return; }
  if (meta && e.key === ',') { e.preventDefault(); openSettings(); return; }
  if (meta && e.key === 'y') { e.preventDefault(); openHistory(); return; }
  if (meta && e.key === 'e') { e.preventDefault(); openExport(); return; }
  if (!state.model || [...document.querySelectorAll('.overlay')].some((o) => !o.hidden)) {
    if (e.key === 'Escape') document.querySelectorAll('.overlay').forEach((o) => { if (o.id !== 'progress' && !recorder.recording) o.hidden = true; });
    return;
  }
  const M = state.model;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'Escape') setSelection(null);
  else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    const step = e.shiftKey ? 1 : M.m;
    const i = Math.max(0, Math.min(M.n - 1, state.cur + (e.key === 'ArrowRight' ? step : -step)));
    player.seek(Math.max(0, M.beats[i]));
    lastUserScroll = 0;
    scrollToBeat(i);
  } else if (e.key === 'l') $('btnLoop').click();
  else if (e.key === 'c') { $('chkClick').checked = !$('chkClick').checked; player.setClick($('chkClick').checked); }
  else if (e.key === 'g' || e.key === 'p') {
    state.layout = e.key === 'g' ? 'grid' : 'roll';
    settings.layout = state.layout;
    saveSettings();
    renderView();
  } else if (e.key === 'b') {
    const order = ['chords', 'bass', 'drums', 'both'];
    setView(order[(order.indexOf(state.view) + 1) % order.length]);
  } else if (e.key === 'v') { $('chkVoicings').click(); }
  else if (e.key === 'Home') { player.seek(0); scrollToBeat(0); }
});

// Dev hook (used by scripts/smoke.js): open a file by bytes.
window.__chordgrid = { openBytes, openSession, state, player, roll, buildExport };
