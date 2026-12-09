#!/usr/bin/env python3
"""ChordGrid analysis engine.

Usage:
    analyze.py audio <file>                 -> JSON analysis on stdout
    analyze.py midi  <file.mid> <out.wav>   -> JSON analysis on stdout, rendered audio in out.wav

Progress is reported on stderr as JSON lines: {"progress": 0.4, "stage": "Chords"}.

Everything in the output is time based (seconds) plus a beat grid. The front end
maps chords and bass notes onto beats, so re-gridding (x2 / /2, downbeat shifts)
never needs a re-analysis.
"""
import json
import os
import sys
import warnings

import numpy as np

warnings.filterwarnings("ignore")

from theory import (  # noqa: E402
    CHORD_TYPES, SIMPLE_TYPES, TYPE_PRIOR, chord_template, detect_key, detect_scales, key_segments,
)

SR = 44100            # essentia rhythm extractor expects 44.1k
FEAT_SR = 22050       # features are computed at half rate
HOP = 512
MIDI_LO = 24          # C1, lowest pitch of the note spectrum
N_PITCH = 84          # C1..B7


def progress(p, stage):
    sys.stderr.write(json.dumps({"progress": round(float(p), 3), "stage": stage}) + "\n")
    sys.stderr.flush()


# --------------------------------------------------------------------------- loading

def load_audio(path):
    import soundfile as sf
    try:
        y, sr = sf.read(path, dtype="float32", always_2d=True)
        y = y.mean(axis=1)
    except Exception:
        import librosa
        y, sr = librosa.load(path, sr=None, mono=True)
    if sr != SR:
        import librosa
        y = librosa.resample(y, orig_sr=sr, target_sr=SR)
    peak = np.max(np.abs(y)) if len(y) else 0
    if peak > 0:
        y = y / peak * 0.9
    return y.astype(np.float32)


# --------------------------------------------------------------------------- tempo / beats

def track_beats(y):
    """Returns (beat_times, bpm, stable). Beat times cover the whole file."""
    import essentia.standard as es
    duration = len(y) / SR
    bpm, ticks, _conf, _est, _iv = es.RhythmExtractor2013(method="multifeature")(y)
    ticks = np.asarray(ticks, dtype=float)
    if len(ticks) < 8:
        import librosa
        tempo, frames = librosa.beat.beat_track(y=y, sr=SR, hop_length=HOP)
        ticks = librosa.frames_to_time(frames, sr=SR, hop_length=HOP)
        bpm = float(np.atleast_1d(tempo)[0])
    if len(ticks) < 4:
        # Nothing rhythmic: fall back to a 120 BPM grid so the UI still has a grid.
        period = 0.5
        return np.arange(0, duration, period), 120.0, True

    ibi = np.diff(ticks)
    med = float(np.median(ibi))
    rel = np.abs(ibi / med - 1)
    stable = np.mean(rel < 0.06) > 0.85

    if stable:
        # Fit a constant grid t = t0 + k*T through the tracked beats (robust LSQ).
        # Beat indices come from cumulative IBIs so small period errors never accumulate.
        T0 = 60.0 / bpm if abs(60.0 / bpm / med - 1) < 0.1 else med
        k = np.concatenate([[0], np.cumsum(np.maximum(1, np.round(ibi / T0)))])
        for _ in range(3):
            A = np.vstack([k, np.ones_like(k)]).T
            T, t0 = np.linalg.lstsq(A, ticks, rcond=None)[0]
            resid = np.abs(ticks - (t0 + k * T))
            keep = resid < 0.07
            if keep.sum() > 8:
                A = np.vstack([k[keep], np.ones(keep.sum())]).T
                T, t0 = np.linalg.lstsq(A, ticks[keep], rcond=None)[0]
        bpm = 60.0 / T
        if abs(bpm - round(bpm)) < 0.12:          # produced music is almost always integer BPM
            bpm = float(round(bpm))
            T = 60.0 / bpm
            t0 = float(np.median(ticks - k * T))
        t0 = _refine_phase(y, t0 % T, T, duration)
        beats = np.arange(t0, duration, T)
        if t0 > 0.05:
            beats = np.concatenate([[t0 - T], beats])   # pickup beat (may be negative)
        return beats, float(bpm), True

    # Variable tempo (live playing): keep tracked beats, fill gaps, extend to both ends.
    beats = [ticks[0]]
    for t in ticks[1:]:
        gap = t - beats[-1]
        n = int(round(gap / med))
        if n > 1:                      # tracker skipped beats: fill evenly
            step = gap / n
            for j in range(1, n):
                beats.append(t - (n - j) * step)
        beats.append(t)
    beats = np.array(beats)
    head = np.arange(beats[0] - med, -med, -med)[::-1]
    tail = np.arange(beats[-1] + med, duration, med)
    beats = np.concatenate([head, beats, tail])
    return beats, float(60.0 / med), False


def _refine_phase(y, t0, T, duration):
    """Nudge the grid (+-70 ms) so grid lines sit on the onsets rather than the tracker's frames."""
    import librosa
    hop = 128
    yl = librosa.resample(y, orig_sr=SR, target_sr=FEAT_SR)
    env = librosa.onset.onset_strength(y=yl, sr=FEAT_SR, hop_length=hop)
    fps = FEAT_SR / hop
    grid = np.arange(t0, duration - 0.1, T)
    best, best_s = 0.0, -1.0
    for d in np.arange(-0.07, 0.0701, 0.002):
        idx = np.round((grid + d) * fps).astype(int)
        idx = idx[(idx >= 0) & (idx < len(env))]
        s = env[idx].sum()
        if s > best_s:
            best, best_s = d, s
    # onset_strength peaks slightly after the true attack; one hop earlier matches by ear
    return (t0 + best - hop / FEAT_SR) % T


# --------------------------------------------------------------------------- spectral features

def note_spectrum(y):
    """Semitone pitch spectrum (84 x frames, C1..B7) of the harmonic part, tuning-corrected."""
    import librosa
    yh = librosa.resample(y, orig_sr=SR, target_sr=FEAT_SR)
    yh = librosa.effects.harmonic(yh, margin=2.0)
    tuning = librosa.estimate_tuning(y=yh, sr=FEAT_SR, bins_per_octave=36)
    C = np.abs(librosa.cqt(yh, sr=FEAT_SR, hop_length=HOP, fmin=librosa.midi_to_hz(MIDI_LO - 1 / 3),
                           n_bins=N_PITCH * 3, bins_per_octave=36, tuning=tuning))
    C = C.reshape(N_PITCH, 3, -1)
    S = C[:, 1, :] + 0.5 * (C[:, 0, :] + C[:, 2, :])
    times = librosa.frames_to_time(np.arange(S.shape[1]), sr=FEAT_SR, hop_length=HOP)
    return S, times, float(tuning)


def low_onset_envelope(y):
    import librosa
    yl = librosa.resample(y, orig_sr=SR, target_sr=FEAT_SR)
    M = librosa.feature.melspectrogram(y=yl, sr=FEAT_SR, hop_length=HOP, n_mels=64, fmax=8000)
    mf = librosa.mel_frequencies(n_mels=64, fmax=8000)
    low = librosa.onset.onset_strength(S=librosa.power_to_db(M[mf < 180]), sr=FEAT_SR, hop_length=HOP)
    full = librosa.onset.onset_strength(S=librosa.power_to_db(M), sr=FEAT_SR, hop_length=HOP)
    times = librosa.frames_to_time(np.arange(len(low)), sr=FEAT_SR, hop_length=HOP)
    return low, full, times


def beat_sync(S, times, beats, duration, agg=np.median):
    """Aggregate frame columns of S into beat intervals."""
    edges = np.concatenate([beats, [beats[-1] + (beats[-1] - beats[-2] if len(beats) > 1 else 0.5)]])
    out = np.zeros((S.shape[0], len(beats)))
    idx = np.searchsorted(times, edges)
    for i in range(len(beats)):
        a, b = idx[i], max(idx[i + 1], idx[i] + 1)
        if a >= S.shape[1] or edges[i + 1] <= 0:
            continue
        a = max(a, 0)
        out[:, i] = agg(S[:, a:b], axis=1)
    return out


def _nnls_dictionary():
    D = np.zeros((N_PITCH, N_PITCH))
    for n in range(N_PITCH):
        for h in range(1, 9):
            b = n + int(round(12 * np.log2(h)))
            if b < N_PITCH:
                D[b, n] += 0.62 ** (h - 1)
    return D


def nnls_notes(B):
    """Approximate note activations from a beat-synchronous pitch spectrum (NNLS-chroma style)."""
    from scipy.ndimage import uniform_filter1d
    from scipy.optimize import nnls
    D = _nnls_dictionary()
    X = np.zeros_like(B)
    for i in range(B.shape[1]):
        v = B[:, i]
        if v.max() <= 1e-9:
            continue
        bg = uniform_filter1d(v, size=19, mode="nearest")
        sd = np.sqrt(np.clip(uniform_filter1d((v - bg) ** 2, size=19, mode="nearest"), 0, None)) + 1e-9
        w = np.clip((v - bg) / sd, 0, None) * np.sqrt(v)
        X[:, i], _ = nnls(D, w, maxiter=500)
    return X


def chromas_from_notes(X):
    midi = np.arange(MIDI_LO, MIDI_LO + N_PITCH)
    # Treble: ramps in from E2 to E3, flat to C6, out by C7. Bass: C1..A3, strongest around E1-C3.
    treble_w = np.interp(midi, [40, 52, 84, 96], [0, 1, 1, 0])
    bass_w = np.interp(midi, [24, 28, 48, 57], [0.6, 1, 1, 0])
    # Global log compression (keeps loudness for voicings) and per-beat compression (for chroma).
    Xc = np.log1p(X * 20.0 / (np.percentile(X[X > 0], 95) if np.any(X > 0) else 1))
    Xb = np.log1p(30.0 * X / (X.max(axis=0, keepdims=True) + 1e-12))
    treble = np.zeros((12, X.shape[1]))
    bass = np.zeros((12, X.shape[1]))
    for k, m in enumerate(midi):
        treble[m % 12] += treble_w[k] * Xb[k]
        bass[m % 12] += bass_w[k] * Xb[k]
    return treble, bass, Xb


# --------------------------------------------------------------------------- downbeats / meter

def _z(x):
    x = np.asarray(x, float)
    s = x.std()
    return (x - x.mean()) / s if s > 1e-9 else x * 0


def find_meter(treble, bass, low_on, valid, force_meter=None, parity=None):
    """Pick beats-per-bar (3 or 4, default 4) and the phase of the first downbeat.
    force_meter keeps a known meter; parity (0/1, from the drums' backbeat in 4/4) limits
    beat 1 to beats of that parity, leaving the harmony to choose between 1 and 3."""
    n = treble.shape[1]
    C = treble / (np.linalg.norm(treble, axis=0, keepdims=True) + 1e-9)
    Bn = bass / (np.linalg.norm(bass, axis=0, keepdims=True) + 1e-9)
    nov = np.zeros(n)
    bnov = np.zeros(n)
    for i in range(2, n - 1):
        a = C[:, i - 2:i].mean(1)
        b = C[:, i:i + 2].mean(1)
        nov[i] = 1 - a @ b / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-9)
        bnov[i] = 1 - Bn[:, i - 1] @ Bn[:, i]
    f = 1.0 * _z(nov) + 0.6 * _z(bnov) + 0.5 * _z(low_on)
    f[~valid] = 0

    def score(m):
        best, phase = -1e9, 0
        for p in range(m):
            if parity is not None and m == 4 and p % 2 != parity:
                continue
            sel = (np.arange(n) - p) % m == 0
            s = f[sel & valid].mean() - f[~sel & valid].mean()
            if s > best:
                best, phase = s, p
        return best, phase

    s4, p4 = score(4)
    if force_meter == 4:
        return 4, p4, float(s4)
    s3, p3 = score(3)
    if force_meter == 3:
        return 3, p3, float(s3)
    # Corroborate a 3 with periodicity of the novelty curve (lag 3/6 vs 4/8).
    ac = np.correlate(f - f.mean(), f - f.mean(), mode="full")[n - 1:]
    ac = ac / (ac[0] + 1e-9)
    per3 = ac[3] + ac[6] if n > 8 else 0
    per4 = ac[4] + ac[8] if n > 8 else 0
    if s3 > s4 * 1.35 and per3 > per4 + 0.08:
        return 3, p3, float(s3)
    return 4, p4, float(s4)


# --------------------------------------------------------------------------- chord recognition

def _templates(types):
    labels, T = [], []
    for q in types:
        for r in range(12):
            labels.append((r, q))
            T.append(chord_template(r, q))
    T = np.array(T)
    T = T / np.linalg.norm(T, axis=1, keepdims=True)
    return labels, T


def _viterbi(logE, switch_bonus, p_stay=0.9):
    """logE: (S, T) emission log-likelihoods; switch_bonus: (T,) extra log-prob for changing at t."""
    S, T = logE.shape
    ls, lsw = np.log(p_stay), np.log((1 - p_stay) / (S - 1))
    delta = logE[:, 0].copy()
    psi = np.zeros((S, T), dtype=np.int32)
    for t in range(1, T):
        best = int(np.argmax(delta))
        stay = delta + ls
        move = delta[best] + lsw + switch_bonus[t]
        take_move = move > stay
        psi[:, t] = np.where(take_move, best, np.arange(S))
        delta = np.where(take_move, move, stay) + logE[:, t]
    path = np.zeros(T, dtype=np.int32)
    path[-1] = int(np.argmax(delta))
    for t in range(T - 1, 0, -1):
        path[t - 1] = psi[path[t], t]
    return path


def recognise_chords(treble, bass, energy, beats_per_bar, phase, beta=22.0):
    n = treble.shape[1]
    Tn = treble / (np.linalg.norm(treble, axis=0, keepdims=True) + 1e-9)
    Bn = bass / (bass.sum(axis=0, keepdims=True) + 1e-9)

    labels, T = _templates(SIMPLE_TYPES)
    score = T @ Tn                                             # cosine, (S, n)
    # Bass support: bass on the root is best, on another chord tone OK.
    bsup = np.zeros_like(score)
    for s, (r, q) in enumerate(labels):
        tones = [(r + iv) % 12 for iv in CHORD_TYPES[q]]
        w = np.full(12, -0.15)
        for tt in tones:
            w[tt] = 0.35
        w[r] = 1.0
        bsup[s] = w @ Bn
    prior = np.array([TYPE_PRIOR[q] for (_, q) in labels])
    logE = beta * (score + 0.4 * bsup + prior[:, None])

    # "No chord" state for silence / unpitched passages.
    silent = energy < 0.08 * np.percentile(energy, 90)
    nlog = np.where(silent, logE.max(axis=0) + 5, logE.max(axis=0) - 6)
    logE = np.vstack([logE, nlog])

    pos = (np.arange(n) - phase) % beats_per_bar
    bonus = np.where(pos == 0, np.log(8.0), np.where(pos == beats_per_bar // 2, np.log(2.0), -np.log(3.0)))
    path = _viterbi(logE, bonus, p_stay=0.96)

    segs = []
    start = 0
    for t in range(1, n + 1):
        if t == n or path[t] != path[start]:
            segs.append((start, t, int(path[start])))
            start = t

    ext_labels, ext_T = _templates(list(CHORD_TYPES.keys()))
    out = []
    for a, b, s in segs:
        if s == len(labels):
            out.append({"a": a, "b": b, "root": -1, "quality": "N", "simple": "N", "conf": 1.0})
            continue
        r, q = labels[s]
        v = Tn[:, a:b].mean(axis=1)
        v = v / (np.linalg.norm(v) + 1e-9)
        base = float(T[s] @ v)
        core = np.mean([v[(r + iv) % 12] for iv in CHORD_TYPES[q]])
        # Refine to an extended chord with the same root, only if clearly better.
        best_q, best = q, base
        for k, (r2, q2) in enumerate(ext_labels):
            if r2 != r or q2 == q or not _compatible(q, q2):
                continue
            extra = [iv for iv in CHORD_TYPES[q2] if iv not in CHORD_TYPES[q]]
            # every added tone must really be there; 9ths need more (the 5th's 3rd harmonic leaks into them)
            if any(v[(r + iv) % 12] < (0.75 if iv == 2 else 0.5) * core for iv in extra):
                continue
            sc = float(ext_T[k] @ v) - 0.05
            if sc > best:
                best_q, best = q2, sc
        conf = float(np.clip((score[s, a:b].mean() - np.sort(score[:, a:b].mean(1))[-2]) * 6 + 0.5, 0, 1))
        out.append({"a": a, "b": b, "root": r, "quality": best_q, "simple": q, "conf": conf})
    return out


def _compatible(simple, ext):
    fam = {
        "maj": {"7", "maj7", "6", "add9", "9", "maj9", "7sus4"},
        "min": {"m7", "m6", "m9", "madd9", "mmaj7"},
        "dim": {"m7b5", "dim7"},
        "aug": {"aug7"},
        "sus4": {"7sus4"},
        "sus2": {"add9"},
    }
    return ext in fam.get(simple, set())


def add_inversions_and_voicings(chords, bass, Xc):
    Bn = bass / (bass.sum(axis=0, keepdims=True) + 1e-9)
    for c in chords:
        c["bass"] = None
        c["notes"] = []
        if c["root"] < 0:
            continue
        a, b = c["a"], c["b"]
        tones = sorted({(c["root"] + iv) % 12 for iv in CHORD_TYPES[c["quality"]]})
        bp = Bn[:, a:b].mean(axis=1)
        top = int(np.argmax(bp))
        if top != c["root"] and top in tones and bp[top] > 1.4 * bp[c["root"]] and bp[top] > 0.2:
            c["bass"] = top
        # Voicing: strongest pitches over the segment that belong to the chord.
        v = Xc[:, a:b].mean(axis=1)
        if v.max() <= 0:
            continue
        hi = v[48 - MIDI_LO:].max()
        cand = [(v[k], MIDI_LO + k) for k in range(48 - MIDI_LO, N_PITCH)
                if (MIDI_LO + k) % 12 in tones and v[k] > 0.4 * hi]
        cand.sort(reverse=True)
        notes = sorted(m for _, m in cand[:7])
        # Guarantee the lowest note matches the detected bass.
        want = c["bass"] if c["bass"] is not None else c["root"]
        low = [MIDI_LO + k for k in range(N_PITCH) if (MIDI_LO + k) % 12 == want and 28 <= MIDI_LO + k <= 55]
        if low:
            bnote = max(low, key=lambda m: v[m - MIDI_LO])
            notes = sorted(set([bnote] + [m for m in notes if m > bnote]))
        c["notes"] = [int(m) for m in notes]


def recognise_bass(bass, Xc, energy):
    """Per-beat bass note (pitch class + MIDI), smoothed with a light HMM."""
    n = bass.shape[1]
    Bn = bass / (np.linalg.norm(bass, axis=0, keepdims=True) + 1e-9)
    tot = bass.sum(axis=0)
    logE = 12.0 * Bn
    quiet = tot < 0.12 * np.percentile(tot, 90)
    nlog = np.where(quiet, logE.max(axis=0) + 4, logE.max(axis=0) - 4)
    logE = np.vstack([logE, nlog])
    path = _viterbi(logE, np.zeros(n), p_stay=0.6)
    out = []
    start = 0
    for t in range(1, n + 1):
        if t == n or path[t] != path[start]:
            pc = int(path[start])
            if pc < 12:
                a, b = start, t
                v = Xc[:, a:b].mean(axis=1)
                cands = [MIDI_LO + k for k in range(N_PITCH) if (MIDI_LO + k) % 12 == pc and MIDI_LO + k <= 57]
                midi = max(cands, key=lambda m: v[m - MIDI_LO]) if cands else 36 + pc
                out.append({"a": a, "b": b, "pc": pc, "midi": int(midi)})
            start = t
    return out


# --------------------------------------------------------------------------- assembling output

def finish(beats, bpm, stable, meter, phase, chords, bass_notes, treble, bass, duration, source, extra=None):
    edges = np.concatenate([beats, [beats[-1] + (beats[-1] - beats[-2])]])

    def tspan(a, b):
        return round(float(max(edges[a], 0.0)), 4), round(float(min(edges[b], duration)), 4)

    chord_out = []
    for c in chords:
        t0, t1 = tspan(c["a"], c["b"])
        if t1 <= 0:
            continue
        chord_out.append({"t0": t0, "t1": t1, "root": c["root"], "quality": c["quality"],
                          "simple": c["simple"], "bass": c["bass"], "notes": c["notes"],
                          "conf": round(c["conf"], 3)})
    bass_out = []
    for b in bass_notes:
        t0, t1 = tspan(b["a"], b["b"])
        if t1 <= 0:
            continue
        bass_out.append({"t0": t0, "t1": t1, "pc": b["pc"], "midi": b["midi"]})

    key = detect_key(treble, bass, chords)
    scales = detect_scales(treble, bass, key)
    ksegs = key_segments(treble, bass, beats_per_bar=meter, phase=phase)
    ksegs = [{"t0": tspan(s["a"], s["b"])[0], "t1": tspan(s["a"], s["b"])[1],
              "tonic": s["tonic"], "mode": s["mode"]} for s in ksegs]

    first_down = phase
    out = {
        "source": source,
        "duration": round(duration, 4),
        "bpm": round(bpm, 2),
        "tempoStable": bool(stable),
        "beatsPerBar": int(meter),
        "timeSignature": [int(meter), 4],
        "beats": [round(float(t), 4) for t in beats],
        "firstDownbeat": int(first_down),
        "chords": chord_out,
        "bass": bass_out,
        "key": key,
        "scales": scales,
        "keySegments": ksegs,
    }
    if extra:
        out.update(extra)
    return out


def analyse_audio(path, grid=None):
    """grid (optional, from the drum check): {"beats", "bpm", "tempoStable", "beatsPerBar",
    "downbeatParity"} - use these beats instead of tracking them again."""
    progress(0.02, "Loading audio")
    y = load_audio(path)
    duration = len(y) / SR
    if grid:
        progress(0.08, "Using the corrected beat grid")
        beats = np.asarray(grid["beats"], dtype=float)
        bpm, stable = float(grid["bpm"]), bool(grid.get("tempoStable", True))
    else:
        progress(0.08, "Tracking tempo")
        beats, bpm, stable = track_beats(y)
    progress(0.35, "Separating harmonics")
    S, times, tuning = note_spectrum(y)
    progress(0.6, "Reading notes")
    low, full, otimes = low_onset_envelope(y)
    B = beat_sync(S, times, beats, duration)
    energy = beat_sync(S.sum(axis=0, keepdims=True), times, beats, duration)[0]
    low_on = beat_sync((low + 0.5 * full)[None, :], otimes, beats, duration, agg=np.max)[0]
    X = nnls_notes(B)
    treble, bass, Xc = chromas_from_notes(X)
    valid = (beats >= 0) & (energy > 0.05 * np.percentile(energy, 90))
    progress(0.8, "Finding downbeats")
    meter, phase, _ = find_meter(treble, bass, low_on, valid,
                                 force_meter=grid.get("beatsPerBar") if grid else None,
                                 parity=grid.get("downbeatParity") if grid else None)
    progress(0.85, "Detecting chords")
    chords = recognise_chords(treble, bass, energy, meter, phase)
    add_inversions_and_voicings(chords, bass, Xc)
    bass_notes = recognise_bass(bass, Xc, energy)
    progress(0.95, "Detecting key")
    return finish(beats, bpm, stable, meter, phase, chords, bass_notes, treble, bass, duration,
                  "audio", {"tuningCents": round(tuning * 100, 1)})


# --------------------------------------------------------------------------- MIDI

def analyse_midi(path, wav_out):
    import mido
    import soundfile as sf
    progress(0.05, "Reading MIDI")
    mid = mido.MidiFile(path)
    tpb = mid.ticks_per_beat
    tempo_events = []       # (tick, tempo)
    ts = None
    notes = []              # (tick_on, tick_off, pitch, vel, channel)
    drum_ticks = []         # (tick, pitch, vel) on channel 10
    programs = {}
    for track in mid.tracks:
        tick = 0
        on = {}
        for msg in track:
            tick += msg.time
            if msg.type == "program_change":
                programs.setdefault(msg.channel, msg.program)
            elif msg.type == "set_tempo":
                tempo_events.append((tick, msg.tempo))
            elif msg.type == "time_signature" and ts is None:
                ts = (msg.numerator, msg.denominator)
            elif msg.type == "note_on" and msg.velocity > 0 and msg.channel == 9:
                drum_ticks.append((tick, msg.note, msg.velocity))
            elif msg.type == "note_on" and msg.velocity > 0 and msg.channel != 9:
                on[(msg.channel, msg.note)] = (tick, msg.velocity)
            elif (msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0)) and msg.channel != 9:
                k = (msg.channel, msg.note)
                if k in on:
                    t0, v = on.pop(k)
                    if tick > t0:
                        notes.append((t0, tick, msg.note, v, msg.channel))
    if not tempo_events or tempo_events[0][0] > 0:
        tempo_events.insert(0, (0, 500000))
    tempo_events.sort()

    def tick2sec(t):
        sec, last_tick, last_tempo = 0.0, 0, tempo_events[0][1]
        for et, tempo in tempo_events:
            if et > t:
                break
            sec += (et - last_tick) * last_tempo / 1e6 / tpb
            last_tick, last_tempo = et, tempo
        return sec + (t - last_tick) * last_tempo / 1e6 / tpb

    if not notes:
        raise ValueError("No pitched notes in this MIDI file")
    end_tick = max(n[1] for n in notes)
    num, den = ts or (4, 4)
    beat_ticks = tpb  # quarter notes are the grid beat
    meter = max(1, int(round(num * 4 / den))) if den in (2, 4, 8, 16) else 4
    nbeats = int(np.ceil(end_tick / beat_ticks)) + 1
    beats = np.array([tick2sec(i * beat_ticks) for i in range(nbeats)])
    duration = tick2sec(end_tick) + 1.0
    durs = np.diff(beats)
    bpm = float(60.0 / np.median(durs)) if len(durs) else 120.0
    # weight the most-used tempo
    stable = len({round(t[1], -2) for t in tempo_events}) <= 1

    progress(0.3, "Building note map")
    X = np.zeros((N_PITCH, nbeats))
    for t0, t1, p, v, _ch in notes:
        if p < MIDI_LO or p >= MIDI_LO + N_PITCH:
            p = MIDI_LO + (p - MIDI_LO) % 12 if p < MIDI_LO else MIDI_LO + N_PITCH - 12 + p % 12
        b0, b1 = t0 / beat_ticks, t1 / beat_ticks
        for b in range(int(b0), min(int(np.ceil(b1)), nbeats)):
            ov = min(b1, b + 1) - max(b0, b)
            if ov > 0:
                X[p - MIDI_LO, b] += ov * (v / 127.0)
    treble, bass, Xc = chromas_from_notes(X)
    # In MIDI the lowest sounding note is the bass, exactly.
    bass = np.zeros((12, nbeats))
    for b in range(nbeats):
        nz = np.nonzero(X[:, b] > 0.05)[0]
        if len(nz):
            bass[(nz[0] + MIDI_LO) % 12, b] = 1.0 + X[nz[0], b]
    energy = X.sum(axis=0)

    progress(0.55, "Detecting chords")
    phase = 0
    chords = recognise_chords(treble, bass + 1e-6, energy + 1e-9, meter, phase)
    add_inversions_and_voicings(chords, bass + 1e-6, Xc)
    bass_notes = recognise_bass(bass + 1e-6, Xc, energy + 1e-9)

    progress(0.7, "Finding the bass part")
    # The bass part: channels with a bass program (32-39), else the lowest channel if it lives low.
    chans = {}
    for _t0, _t1, p, _v, ch in notes:
        chans.setdefault(ch, []).append(p)
    bass_ch = {ch for ch, prog in programs.items() if 32 <= prog <= 39 and ch in chans}
    if not bass_ch and len(chans) > 1:
        low = min(chans, key=lambda c: np.median(chans[c]))
        if np.median(chans[low]) < 50:
            bass_ch = {low}
    sec = [(tick2sec(t0), tick2sec(t1), p, v, ch) for t0, t1, p, v, ch in notes]
    if bass_ch:
        bass_line = [(a, b, p, v) for a, b, p, v, ch in sec if ch in bass_ch]
    else:
        # No separate bass part: take the lowest sounding note at each moment.
        starts = sorted(sec)
        bass_line = []
        for a, b, p, v, _ch in starts:
            if p < 60 and not any(a2 <= a < b2 and p2 < p for a2, b2, p2, _v2, _c2 in starts):
                bass_line.append((a, b, p, v))
    bass_line.sort()

    progress(0.78, "Rendering audio")
    sr = 22050
    n_out = int(duration * sr) + sr

    def render(items):
        audio = np.zeros(n_out)
        for s0, s1, p, v in items:
            n = int((s1 - s0 + 0.25) * sr)
            tt = np.arange(n) / sr
            f = 440.0 * 2 ** ((p - 69) / 12)
            tone = np.zeros(n)
            for h, a in ((1, 1.0), (2, 0.45), (3, 0.22), (4, 0.12), (5, 0.06)):
                if f * h < sr / 2:
                    tone += a * np.sin(2 * np.pi * f * h * tt) * np.exp(-tt * (1.5 + h * 0.8))
            rel = np.clip(1 - (tt - (s1 - s0)) / 0.25, 0, 1)
            atk = np.clip(tt / 0.005, 0, 1)
            i0 = int(s0 * sr)
            seg = tone * rel * atk * (v / 127.0) * 0.25
            audio[i0:i0 + n] += seg[: max(0, len(audio) - i0)]
        peak = np.max(np.abs(audio)) or 1
        return (audio / peak * 0.8).astype(np.float32)

    drum_hits = []
    for tk, p, v in sorted(drum_ticks):
        kind = GM_TO_DRUM.get(p)
        if kind:
            drum_hits.append({"t": round(tick2sec(tk), 4), "drum": kind, "vel": int(v)})
    drums = render_drums(drum_hits, n_out, sr)
    pitched = render([(a, b, p, v) for a, b, p, v, _c in sec])
    mix = pitched + 0.6 * drums
    peak = np.max(np.abs(mix)) or 1
    sf.write(wav_out, (mix / peak * 0.85).astype(np.float32), sr, subtype="PCM_16")
    sf.write(wav_out.replace(".wav", "-bass.wav"), render(bass_line), sr, subtype="PCM_16")
    sf.write(wav_out.replace(".wav", "-chords.wav"),
             render([(a, b, p, v) for a, b, p, v, ch in sec if ch not in bass_ch]), sr, subtype="PCM_16")
    if drum_hits:
        dpk = np.max(np.abs(drums)) or 1
        sf.write(wav_out.replace(".wav", "-drums.wav"), (drums / dpk * 0.85).astype(np.float32), sr, subtype="PCM_16")
    midi_notes = [{"t0": round(a, 4), "t1": round(b, 4), "midi": int(p), "vel": int(v), "bass": ch in bass_ch}
                  for a, b, p, v, ch in sec]
    bass_out = [{"t0": round(a, 4), "t1": round(b, 4), "midi": int(p), "vel": int(v)} for a, b, p, v in bass_line]
    progress(0.95, "Detecting key")
    return finish(beats, bpm, stable, meter, phase, chords, bass_notes, treble, bass, duration, "midi",
                  {"timeSignature": [int(num), int(den)], "midiNotes": midi_notes,
                   "bassLine": bass_out, "bassLineMethod": "midi", "drumHits": drum_hits})


# General MIDI percussion -> the drum kinds the app shows.
GM_TO_DRUM = {35: "kick", 36: "kick", 37: "snare", 38: "snare", 39: "snare", 40: "snare",
              42: "hhc", 44: "hhc", 46: "hho", 49: "crash", 52: "crash", 55: "crash", 57: "crash",
              51: "ride", 53: "ride", 59: "ride", 48: "tomh", 50: "tomh", 45: "tomm", 47: "tomm",
              41: "toml", 43: "toml"}


def render_drums(hits, n_out, sr):
    """A tiny synthesized kit, just enough to hear the drum part of a MIDI file."""
    rng = np.random.default_rng(0)
    from scipy.signal import butter, sosfilt
    hp = lambda x, f: sosfilt(butter(2, f, btype="high", fs=sr, output="sos"), x)
    bp = lambda x, a, b: sosfilt(butter(2, [a, b], btype="band", fs=sr, output="sos"), x)

    def tone(f0, f1, tau, dur):
        t = np.arange(int(dur * sr)) / sr
        f = f1 + (f0 - f1) * np.exp(-t / 0.03)
        return np.sin(2 * np.pi * np.cumsum(f) / sr) * np.exp(-t / tau)

    def noise(tau, dur):
        t = np.arange(int(dur * sr)) / sr
        return rng.standard_normal(len(t)) * np.exp(-t / tau)

    kit = {
        "kick": tone(140, 48, 0.12, 0.4),
        "snare": 0.5 * tone(220, 180, 0.06, 0.25) + 0.7 * bp(noise(0.08, 0.25), 1200, 7000),
        "hhc": 0.35 * hp(noise(0.02, 0.08), 7000),
        "hho": 0.35 * hp(noise(0.15, 0.45), 6500),
        "crash": 0.45 * hp(noise(0.6, 1.8), 3500),
        "ride": 0.3 * hp(noise(0.3, 0.9), 5000) + 0.1 * tone(3200, 3200, 0.3, 0.9),
        "tomh": 0.8 * tone(260, 190, 0.18, 0.5),
        "tomm": 0.8 * tone(200, 140, 0.2, 0.55),
        "toml": 0.8 * tone(150, 95, 0.24, 0.6),
    }
    out = np.zeros(n_out)
    for h in hits:
        smp = kit[h["drum"]] * (h["vel"] / 127.0)
        i0 = int(h["t"] * sr)
        if i0 >= n_out:
            continue
        out[i0:i0 + len(smp)] += smp[: n_out - i0]
    return out


def analyse_stems(path, out_dir, grid_path=None):
    """Separate bass, drums and the harmony ("chords") stems into out_dir as WAVs, then
    transcribe the bass line and the drum hits."""
    import soundfile as sf
    from stems import separate_stems, transcribe_bass, transcribe_drums
    progress(0.02, "Loading audio")
    y, sr = sf.read(path, dtype="float32", always_2d=True)
    y = y.T
    if sr != SR:
        import librosa
        y = librosa.resample(y, orig_sr=sr, target_sr=SR)
    progress(0.05, "Separating stems (the first run downloads the model)")
    stems, method = separate_stems(y, lambda p: progress(0.05 + 0.8 * p, "Separating stems"))
    progress(0.86, "Transcribing the bass line")
    notes = transcribe_bass(stems["bass"].mean(0))
    progress(0.92, "Transcribing the drums")
    hits = transcribe_drums(stems["drums"].mean(0))
    for name in ("bass", "drums", "chords"):
        st = stems[name]
        peak = float(np.max(np.abs(st))) or 1.0
        sf.write(os.path.join(out_dir, name + ".wav"), (st / peak * 0.9).T, SR, subtype="PCM_16")
    result = {"bassLine": notes, "bassLineMethod": method, "drumHits": hits, "stemMethod": method}
    if grid_path:
        from stems import check_grid
        with open(grid_path) as f:
            g = json.load(f)
        result["gridCheck"] = check_grid(g["beats"], g["beatsPerBar"], g["firstDownbeat"], hits)
    return result


def analyse_bass(path, stem_out):
    """Older single-stem entry point: bass stem to stem_out plus the bass line."""
    import soundfile as sf
    from stems import separate_bass, transcribe_bass
    progress(0.05, "Separating the bass")
    y, sr = sf.read(path, dtype="float32", always_2d=True)
    y = y.T
    if sr != SR:
        import librosa
        y = librosa.resample(y, orig_sr=sr, target_sr=SR)
    bass, method = separate_bass(y, lambda p: progress(0.05 + 0.85 * p, "Separating the bass"))
    notes = transcribe_bass(bass)
    peak = float(np.max(np.abs(bass))) or 1.0
    sf.write(stem_out, bass / peak * 0.9, SR, subtype="PCM_16")
    return {"bassLine": notes, "bassLineMethod": method}


def main():
    if len(sys.argv) < 3:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    mode, path = sys.argv[1], sys.argv[2]
    try:
        if mode == "audio":
            grid = None
            if len(sys.argv) > 3:
                with open(sys.argv[3]) as f:
                    grid = json.load(f)
            result = analyse_audio(path, grid)
        elif mode == "midi":
            result = analyse_midi(path, sys.argv[3])
        elif mode == "stems":
            result = analyse_stems(path, sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else None)
        elif mode == "bass":
            result = analyse_bass(path, sys.argv[3])
        else:
            raise ValueError("unknown mode " + mode)
    except Exception as e:  # report cleanly to the app
        import traceback
        traceback.print_exc(file=sys.stderr)
        print(json.dumps({"error": str(e)}))
        sys.exit(1)
    progress(1.0, "Done")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
