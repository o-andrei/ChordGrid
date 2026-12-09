// Note spelling, chord symbols and chord tones. Mirrors engine/theory.py.

const SHARPS = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLATS = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];

export const CHORD_TYPES = {
  maj: [0, 4, 7], min: [0, 3, 7], dim: [0, 3, 6], aug: [0, 4, 8], sus4: [0, 5, 7], sus2: [0, 2, 7],
  7: [0, 4, 7, 10], maj7: [0, 4, 7, 11], m7: [0, 3, 7, 10], mmaj7: [0, 3, 7, 11], 6: [0, 4, 7, 9],
  m6: [0, 3, 7, 9], m7b5: [0, 3, 6, 10], dim7: [0, 3, 6, 9], aug7: [0, 4, 8, 10], '7sus4': [0, 5, 7, 10],
  add9: [0, 2, 4, 7], madd9: [0, 2, 3, 7], 9: [0, 2, 4, 7, 10], maj9: [0, 2, 4, 7, 11], m9: [0, 2, 3, 7, 10],
};

const SUFFIX = {
  maj: '', min: 'm', dim: 'dim', aug: 'aug', sus4: 'sus4', sus2: 'sus2', 7: '7', maj7: 'maj7', m7: 'm7',
  mmaj7: 'm(maj7)', 6: '6', m6: 'm6', m7b5: 'm7♭5', dim7: 'dim7', aug7: 'aug7', '7sus4': '7sus4',
  add9: 'add9', madd9: 'm(add9)', 9: '9', maj9: 'maj9', m9: 'm9',
};

const QUALITY_NAME = {
  maj: 'major', min: 'minor', dim: 'diminished', aug: 'augmented', sus4: 'suspended 4th', sus2: 'suspended 2nd',
  7: 'dominant 7th', maj7: 'major 7th', m7: 'minor 7th', mmaj7: 'minor-major 7th', 6: 'major 6th',
  m6: 'minor 6th', m7b5: 'half-diminished', dim7: 'diminished 7th', aug7: 'augmented 7th',
  '7sus4': '7th suspended 4th', add9: 'add 9', madd9: 'minor add 9', 9: 'dominant 9th', maj9: 'major 9th',
  m9: 'minor 9th',
};

// Major keys written with flats, and the minor keys that share their signature.
const FLAT_MAJOR = new Set([5, 10, 3, 8, 1, 6]);   // F Bb Eb Ab Db Gb
const FLAT_MINOR = new Set([2, 7, 0, 5, 10, 3]);   // D G C F Bb Eb

let useFlats = false;

export function setKeyContext(key) {
  if (!key) { useFlats = false; return; }
  useFlats = key.mode === 'major' ? FLAT_MAJOR.has(key.tonic) : FLAT_MINOR.has(key.tonic);
}

export function setSpelling(mode, key) {
  if (mode === 'sharps') useFlats = false;
  else if (mode === 'flats') useFlats = true;
  else setKeyContext(key);
}

export const pcName = (pc) => (useFlats ? FLATS : SHARPS)[((pc % 12) + 12) % 12];
export const noteName = (midi) => pcName(midi) + (Math.floor(midi / 12) - 1);

export function chordSymbol(ch, detail = 'extended') {
  if (!ch || ch.root < 0) return 'N.C.';
  const q = detail === 'simple' ? ch.simple : ch.quality;
  let s = pcName(ch.root) + (SUFFIX[q] ?? q);
  if (ch.bass !== null && ch.bass !== undefined && ch.bass !== ch.root) s += '/' + pcName(ch.bass);
  return s;
}

export function chordParts(ch, detail = 'extended') {
  // Split into root / suffix / bass so the grid can style them separately.
  if (!ch || ch.root < 0) return { root: 'N.C.', suffix: '', bass: '' };
  const q = detail === 'simple' ? ch.simple : ch.quality;
  return {
    root: pcName(ch.root),
    suffix: SUFFIX[q] ?? q,
    bass: ch.bass !== null && ch.bass !== undefined && ch.bass !== ch.root ? pcName(ch.bass) : '',
  };
}

export const qualityName = (q) => QUALITY_NAME[q] || q;

export function chordTones(ch, detail = 'extended') {
  if (!ch || ch.root < 0) return [];
  const q = detail === 'simple' ? ch.simple : ch.quality;
  return (CHORD_TYPES[q] || [0, 4, 7]).map((iv) => (ch.root + iv) % 12);
}

// A playable voicing: detected notes if we have them, else close position near middle C.
// The first (lowest) note is always the bass note. withBass=false drops it, for
// views that show the chord only.
export function voicing(ch, detail = 'extended', precise = true, withBass = true) {
  const v = fullVoicing(ch, detail, precise);
  if (withBass) return v;
  // Too few detected notes above the bass: fall back to the close-position chord.
  return v.length >= 3 ? v.slice(1) : fullVoicing(ch, detail, false).slice(1);
}

function fullVoicing(ch, detail, precise) {
  if (!ch || ch.root < 0) return [];
  if (precise && ch.notes && ch.notes.length >= 2 && detail === 'extended') {
    return ch.notes.filter((m) => m <= 84);
  }
  const q = detail === 'simple' ? ch.simple : ch.quality;
  const ivs = CHORD_TYPES[q] || [0, 4, 7];
  const root = 48 + ch.root + (ch.root > 6 ? -12 : 0);
  const upper = ivs.map((iv) => root + 12 + iv);
  const bass = ch.bass !== null && ch.bass !== undefined ? 36 + ch.bass : root - 12 + (ch.root > 6 ? 12 : 0);
  return [bass, ...upper];
}

export function keyName(k) {
  if (!k) return '—';
  return `${pcName(k.tonic)} ${k.mode}`;
}

export function scaleNotes(s) {
  return s.intervals.map((iv) => pcName(s.tonic + iv));
}

// Roman numeral for a chord within a key (for the harmony readout).
const ROMAN = ['I', '♭II', 'II', '♭III', 'III', 'IV', '♯IV', 'V', '♭VI', 'VI', '♭VII', 'VII'];
export function romanNumeral(ch, key) {
  if (!ch || ch.root < 0 || !key) return '';
  const deg = (ch.root - key.tonic + 12) % 12;
  let r = ROMAN[deg];
  if (key.mode === 'minor') {
    r = ['i', '♭II', 'ii', 'III', 'iii', 'iv', '♯iv', 'v', 'VI', 'vi', 'VII', 'vii'][deg];
    r = r.toUpperCase();
  }
  const minorish = ['min', 'm7', 'm6', 'm9', 'madd9', 'mmaj7', 'dim', 'm7b5', 'dim7'].includes(ch.quality);
  r = minorish ? r.toLowerCase() : r.toUpperCase();
  if (['dim', 'dim7'].includes(ch.quality)) r += '°';
  if (ch.quality === 'm7b5') r += 'ø';
  if (ch.quality === 'aug' || ch.quality === 'aug7') r += '+';
  if (['7', '9', '7sus4', 'm7', 'maj7', 'm9', 'maj9'].includes(ch.quality)) r += ch.quality.includes('9') ? '9' : '7';
  return r;
}
