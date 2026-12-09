# ChordGrid

Desktop app (Electron + Python engine) that finds the chords, bass line, tempo and beat grid,
time signature, key and scales of any audio or MIDI file. It shows them on a scrolling
play-along grid. Part of `Standalone apps/`.

## Run
```
npm install          # Electron
npm run setup        # creates engine/.venv (needs Homebrew python@3.11)
npm start
npm run package     # builds ChordGrid-darwin-arm64/ChordGrid.app
```
The packaged app keeps `engine/` (with its venv) outside `app.asar`, because Python can't run
from inside the archive. It still needs Homebrew python@3.11 on the machine. It is signed ad hoc as
`com.chordgrid.app`, so macOS asks once for Microphone and Screen & System Audio Recording.

## What's where
- `engine/analyze.py`: the analysis pipeline. Stages:
  1. Essentia RhythmExtractor2013 tracks beats. A constant grid is fitted through them (integer
     BPM when it's close) and its phase is nudged onto the onsets.
  2. HPSS harmonic part → tuning-corrected CQT → beat-synchronous semitone spectrum.
  3. NNLS note activations (like Chordino) → treble and bass chroma.
  4. The time signature (3 vs 4, default 4/4) and the first downbeat come from harmonic and bass
     novelty plus low-band onsets.
  5. An HMM with Viterbi decoding finds chords per beat (maj/min/dim/aug/sus). Changes are
     favoured on downbeats. Each segment is then refined to an extended chord (7, maj7, m7, 9,
     6, add9…) only if the extra tones are really present. Inversions come from the bass chroma,
     and voicings from the note activations.
  6. Bass line: a separate HMM over the bass chroma.
  7. Key: Temperley profiles plus chord-function scoring. Scales are ranked by coverage. Key
     changes are found over a 16-bar sliding window.
- MIDI input uses the file's own tempo map and time signature, and renders a simple audio
  version for playback.
- `engine/stems.py`: stem separation with Demucs `htdemucs` into bass, drums and "chords" (Demucs'
  *other* stem: guitars, keys, pads). It takes about 13 s for a 5-minute song on Apple Silicon. The
  model downloads on first use, and without torch it falls back to HPSS plus filters. It runs in the
  background after the main analysis (`analyze.py stems <mix.wav> <out_dir>`). The same file holds:
  - Bass transcription: CQT harmonic-sum pitch, Viterbi, re-pluck detection from level dips.
  - Drum transcription: per-band onsets. Kick is 35–120 Hz, kick vs floor tom is told apart by
    pitch and ring, snare by 1.2–5 kHz noise and body, hats/cymbals by 7–15 kHz. The ring time
    separates closed hat, open hat and crash, and quiet bass bleed is dropped next to louder kicks.
    It scores 100% precision on a synthetic kit; real mixes are noisier, especially dense electronic
    drums.
  - Beat grid check (`check_grid`): once the drums are transcribed, the app tests the beat grid
    against the kicks and snares. If they clearly sit between the beats, or the grid drifts (tempo a
    hair off), the grid is re-fitted to the drums. In 4/4 a clear snare backbeat (2 and 4) also
    settles which beats can be beat 1. Chords, bass and key then re-run on the corrected grid
    (`analyze.py audio <file> <grid.json>`). Syncopated or drum-light songs are left alone, and the
    status pill offers Undo. When kicks, snares and hats agree, the lines are also nudged (a few
    ms to ~70 ms) onto the drum attacks, since the mix's onset curve lands ~20 ms late.
  - For MIDI files, the bass part is the bass-program/lowest channel, and the drums are channel 10
    read exactly, with a small synthesized kit for playback.
- `ui/roll.js`: the piano roll (canvas). Wheel scrolls, ⌘/ctrl+wheel zooms, drag pans, drag in
  the ruler selects, click a key to hear it.
- `engine/theory.py`: chord vocabulary, key/scale detection. Mirrored in `ui/theory.js`.
- `main.js`: window, Python bridge (progress over stderr JSON lines), file dialogs and
  system-audio loopback (`setDisplayMediaRequestHandler` + Chromium Mac loopback flags).
- `ui/`: plain ES modules, no build step. `app.js` (grid, playhead, selection, panels),
  `player.js` (playback, output device, metronome, chord preview), `recorder.js`,
  `midi.js` (SMF writer).

## Sources
Drop or open an audio/MIDI file, record an audio input or the computer's output, or paste a
YouTube link (Record → YouTube). Links are fetched with `yt-dlp` from the engine venv, which uses
Homebrew `node` for YouTube's player challenges; only the audio stream is downloaded.

## Views and solo
Chords / Bass / Drums / Both. Solo (per view) plays only that stem: Solo chords = guitars/keys,
Solo bass, Solo drums. Drums view shows a drum-machine lane per bar in the grid, named drum rows in
the piano roll, and pads in the Now panel that flash on each hit.

## MIDI export
Export follows the view: Chords (detected or simple close-position voicing, bass note left out),
Bass, Drums (General MIDI on channel 10, velocities kept), Both (chords + bass) or All. Use Save .mid, or drag the MIDI chip (in the export
dialog or the Selection panel) straight into a DAW. Dragged files are kept in
`~/Library/Application Support/ChordGrid/Dragged MIDI`.

## Tests
- `engine/tests/make_test_song.py out.wav [bpm] [meter]` synthesises a song with known
  answers. Check the result with
  `engine/.venv/bin/python engine/analyze.py audio out.wav > out.out.json`, then
  `engine/tests/show.py out.out.json out.json`.
  Current result: 100 BPM/4/4 and 132 BPM/3/4 both come out with the exact BPM, meter,
  downbeat and key, and 94% root + maj/min accuracy.
- Whole-app smoke test (screenshots + report):
  `CHORDGRID_DEVSCRIPT=scripts/smoke.js CHORDGRID_SMOKE_FILE=song.mp3 CHORDGRID_SMOKE_OUT=/tmp/cg npx electron .`

## Shortcuts
G grid · P piano roll · Space play/pause · ←/→ bar (⇧ beat) · L loop selection · C click · B chords/bass/drums/both ·
V voicings · Esc clear selection · ⌘O open · ⌘R record · ⌘E export MIDI · ⌘, settings

## Not done yet
- Recording from a MIDI controller (the option is shown but disabled).
- The engine is a signal-processing pipeline, not a trained network like Chordify's. It's
  strong on clear harmony but noisier on dense mixes. Possible upgrades: a CNN chord model
  (madmom, which needs a git install) or Basic Pitch for voicings.
- Packaging into a signed .app (the Python venv would need to be bundled, e.g. with PyInstaller).
