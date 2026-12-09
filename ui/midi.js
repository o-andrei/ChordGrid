// Standard MIDI File writer for exporting a range of the grid.

const PPQ = 480;

function vlq(n) {
  const bytes = [n & 0x7f];
  while ((n >>= 7)) bytes.unshift((n & 0x7f) | 0x80);
  return bytes;
}

function track(events, name) {
  // events: [{tick, data:[...]}]; returns MTrk chunk bytes
  const sorted = events.slice().sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body = [];
  const txt = [...new TextEncoder().encode(name)];
  body.push(0, 0xff, 0x03, ...vlq(txt.length), ...txt);
  let last = 0;
  for (const e of sorted) {
    body.push(...vlq(e.tick - last), ...e.data);
    last = e.tick;
  }
  body.push(0, 0xff, 0x2f, 0);
  const len = body.length;
  return [0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, ...body];
}

function note(events, ch, pitch, t0, t1, vel) {
  if (t1 <= t0) return;
  events.push({ tick: t0, order: 1, data: [0x90 | ch, pitch, vel] });
  events.push({ tick: t1, order: 0, data: [0x80 | ch, pitch, 0] });
}

/**
 * @param {object} o
 *   segments: [{beat0, beat1, chordNotes:[midi], bassNote: midi|null}] in beat units relative to export start
 *   bassSegments: [{beat0, beat1, midi}]
 *   drumHits: [{beat, gm, vel}] (General MIDI drum notes, written to channel 10)
 *   bpm, beatsPerBar, includeChords, includeBass, includeDrums, name, leadIn (beats of silence so bars line up)
 */
export function buildMidi(o) {
  const tempo = Math.round(60000000 / o.bpm);
  const meta = [
    { tick: 0, order: 0, data: [0xff, 0x51, 0x03, (tempo >> 16) & 255, (tempo >> 8) & 255, tempo & 255] },
    { tick: 0, order: 0, data: [0xff, 0x58, 0x04, o.beatsPerBar, 2, 24, 8] },
  ];
  const tracks = [track(meta, o.name || 'ChordGrid')];
  const lead = (o.leadIn || 0) * PPQ;
  const tk = (b) => Math.round(lead + b * PPQ);

  if (o.includeChords) {
    const ev = [{ tick: 0, order: 0, data: [0xc0, 0] }];      // Acoustic Grand Piano
    for (const s of o.segments) {
      for (const m of s.chordNotes) note(ev, 0, m, tk(s.beat0), tk(s.beat1) - 10, 84);
    }
    tracks.push(track(ev, 'Chords'));
  }
  if (o.includeBass) {
    const ev = [{ tick: 0, order: 0, data: [0xc1, 33] }];     // Electric Bass (finger)
    for (const s of o.bassSegments) note(ev, 1, s.midi, tk(s.beat0), tk(s.beat1) - 10, 96);
    tracks.push(track(ev, 'Bass'));
  }
  if (o.includeDrums) {
    // General MIDI drums: channel 10 (index 9), one short note per hit, real velocity
    const ev = [];
    for (const h of o.drumHits || []) {
      const t0 = tk(h.beat);
      note(ev, 9, h.gm, t0, t0 + Math.round(PPQ / 8), Math.max(1, Math.min(127, h.vel)));
    }
    tracks.push(track(ev, 'Drums'));
  }

  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, (PPQ >> 8) & 255, PPQ & 255];
  return new Uint8Array([...header, ...tracks.flat()]);
}
