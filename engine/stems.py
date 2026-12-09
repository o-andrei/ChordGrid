"""Stem separation (Demucs, with a filter fallback), bass-line and drum transcription."""
import numpy as np

SR = 44100


def separate_stems(y, progress=None):
    """y: (channels, samples) float32 at 44.1 kHz.
    Returns ({"bass", "drums", "chords", "vocals"} -> (2, samples) float32, method).
    "chords" is Demucs' "other" stem: guitars, keys, pads - the harmony without bass,
    drums or vocals."""
    if y.shape[0] == 1:
        y = np.repeat(y, 2, axis=0)
    y = np.ascontiguousarray(y[:2], dtype=np.float32)
    try:
        import torch
        from demucs.apply import apply_model
        from demucs.pretrained import get_model
    except Exception:
        return _filter_stems(y), "filter"

    model = get_model("htdemucs")
    model.eval()
    wav = torch.from_numpy(y)
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    wav = (wav - mean) / std
    device = "mps" if torch.backends.mps.is_available() else "cpu"

    total = {"n": 0}

    def cb(info):
        if progress and info.get("state") == "end":
            total["n"] += 1
            # one callback per chunk; there are ~duration/7.8 s * 1.33 chunks
            est = max(1.0, y.shape[1] / SR / 5.85)
            progress(min(0.95, total["n"] / est))

    try:
        with torch.no_grad():
            out = apply_model(model, wav[None], device=device, split=True, overlap=0.25,
                              progress=False, callback=cb)[0]
    except Exception:
        with torch.no_grad():
            out = apply_model(model, wav[None], device="cpu", split=True, overlap=0.25,
                              progress=False, callback=cb)[0]
    out = (out * std + mean).cpu().numpy().astype(np.float32)
    names = {"bass": "bass", "drums": "drums", "other": "chords", "vocals": "vocals"}
    return {names[src]: out[i] for i, src in enumerate(model.sources) if src in names}, "demucs"


def separate_bass(y, progress=None):
    """Kept for callers that only want the bass: mono float32."""
    stems, method = separate_stems(y, progress)
    return stems["bass"].mean(0), method


def _filter_stems(y):
    """Fallback without torch: HPSS for drums vs harmony, a low-pass for the bass."""
    import librosa
    from scipy.signal import butter, sosfiltfilt
    harm = np.stack([librosa.effects.harmonic(c, margin=3.0) for c in y])
    perc = np.stack([librosa.effects.percussive(c, margin=3.0) for c in y])
    sos = butter(6, 220, btype="low", fs=SR, output="sos")
    bass = sosfiltfilt(sos, harm, axis=1).astype(np.float32)
    return {"bass": bass, "drums": perc.astype(np.float32),
            "chords": (harm - bass).astype(np.float32), "vocals": np.zeros_like(y)}


def _filter_bass(y):
    """Fallback: harmonic part of the mix, low-passed. Keeps some kick, but follows the bass."""
    import librosa
    from scipy.signal import butter, sosfiltfilt
    mono = y.mean(0)
    harm = librosa.effects.harmonic(mono, margin=3.0)
    sos = butter(6, 220, btype="low", fs=SR, output="sos")
    return sosfiltfilt(sos, harm).astype(np.float32)


def transcribe_bass(bass, beats=None):
    """Monophonic bass transcription. Returns [{t0, t1, midi, vel}] in seconds."""
    import librosa
    sr = 22050
    x = librosa.resample(bass, orig_sr=SR, target_sr=sr)
    hop = 256
    lo, n = 24, 48                                     # C1 .. B4, 3 bins per semitone
    C = np.abs(librosa.cqt(x, sr=sr, hop_length=hop, fmin=librosa.midi_to_hz(lo - 1 / 3),
                           n_bins=n * 3, bins_per_octave=36, filter_scale=0.6))
    S = C.reshape(n, 3, -1)
    S = S[:, 1, :] + 0.5 * (S[:, 0, :] + S[:, 2, :])
    frames = S.shape[1]
    # harmonic summation finds the fundamental rather than its octave
    sal = S.copy()
    for k, w in ((12, 0.6), (19, 0.4), (24, 0.3)):
        sal[:-k] += w * S[k:]
    sal[n - 12:] *= 0.5                                # bass fundamentals rarely sit this high
    # level from the waveform itself: the CQT smears too much in time at these frequencies
    rms = librosa.feature.rms(y=x, frame_length=1024, hop_length=hop, center=True)[0]
    energy = np.pad(rms, (0, max(0, frames - len(rms))))[:frames]
    ref = np.percentile(energy, 95) + 1e-9
    voiced = energy > 0.06 * ref

    # Viterbi over pitch states + silence, favouring staying on a note.
    logp = np.log(sal / (sal.sum(axis=0, keepdims=True) + 1e-9) + 1e-4)
    sil = np.where(voiced, np.log(1e-3), 0.0)
    E = np.vstack([logp, sil])
    P = E.shape[0]
    stay, jump = np.log(0.9), np.log(0.1 / (P - 1))
    delta = E[:, 0].copy()
    psi = np.zeros((P, frames), dtype=np.int32)
    for t in range(1, frames):
        b = int(np.argmax(delta))
        mv = delta[b] + jump
        take = mv > delta + stay
        psi[:, t] = np.where(take, b, np.arange(P))
        delta = np.where(take, mv, delta + stay) + E[:, t]
    path = np.zeros(frames, dtype=np.int32)
    path[-1] = int(np.argmax(delta))
    for t in range(frames - 1, 0, -1):
        path[t - 1] = psi[path[t], t]

    # Re-articulations of the same pitch: a strong stem onset that follows a real dip in level.
    onset = librosa.onset.onset_strength(y=x, sr=sr, hop_length=hop)
    onset = onset[:frames] if len(onset) >= frames else np.pad(onset, (0, frames - len(onset)))
    is_onset = np.zeros(frames, bool)
    for t in range(4, frames - 6):
        before = energy[max(0, t - 6):t + 1].min()
        if energy[t] > before * 1.05 or before > 0.85 * energy[t - 6:t].max():
            continue                      # t must be the bottom of a real dip
        after = energy[t:t + 7].max()
        if after > 1.5 * before and after > 0.08 * ref:
            is_onset[t] = True

    times = librosa.frames_to_time(np.arange(frames + 1), sr=sr, hop_length=hop)
    notes = []
    start = 0
    for t in range(1, frames + 1):
        boundary = t == frames or path[t] != path[start] or (is_onset[t] and t - start > 3)
        if not boundary:
            continue
        p = path[start]
        if p < n and t - start >= 4:                    # >= ~46 ms
            seg = energy[start:t]
            notes.append({"t0": round(float(times[start]), 4), "t1": round(float(times[t]), 4),
                          "midi": int(lo + p), "vel": float(seg.mean())})
        start = t
    if notes:
        vmax = np.percentile([nn["vel"] for nn in notes], 95) + 1e-9
        for nn in notes:
            nn["vel"] = int(np.clip(40 + 87 * (nn["vel"] / vmax) ** 0.5, 30, 127))
    return _merge_ghosts(notes)


def _merge_ghosts(notes):
    """Glue tiny gaps between equal pitches and drop blips shorter than 60 ms between notes."""
    out = []
    for nn in notes:
        if out and nn["midi"] == out[-1]["midi"] and nn["t0"] - out[-1]["t1"] < 0.03 and nn["t1"] - nn["t0"] < 0.08:
            out[-1]["t1"] = nn["t1"]
            continue
        if nn["t1"] - nn["t0"] < 0.06:
            continue
        out.append(nn)
    return out


# ------------------------------------------------------------------ drums

# General MIDI drum notes used by the app and the MIDI export.
DRUM_GM = {"kick": 36, "snare": 38, "hhc": 42, "hho": 46, "crash": 49, "ride": 51,
           "tomh": 50, "tomm": 47, "toml": 43}


def _band(S, freqs, lo, hi):
    k = (freqs >= lo) & (freqs < hi)
    return S[k].sum(axis=0)


def _band_flux(E):
    """Onset strength from a band's total energy (steadier for kick and toms)."""
    L = np.log1p(E / (np.percentile(E, 99) + 1e-12) * 100)
    d = np.diff(L, prepend=L[:1])
    d[d < 0] = 0
    return d


def _flux(S, freqs, lo, hi):
    """Onset strength of one band: rectified rise of log energy per frequency bin, summed.
    Per-bin flux still sees a new hit inside something that is already ringing
    (a hi-hat under a crash), where the band total barely moves."""
    from scipy.ndimage import maximum_filter1d
    B = S[(freqs >= lo) & (freqs < hi)]
    L = np.log1p(B / (np.percentile(B.sum(axis=0), 99) / max(1, len(B)) + 1e-12) * 100)
    # SuperFlux: compare with a frequency-max-filtered frame two hops back, so the
    # random flicker of a ringing cymbal or noise tail doesn't read as new hits.
    ref = maximum_filter1d(L, size=3, axis=0)
    lag = 2
    d = np.zeros_like(L)
    d[:, lag:] = L[:, lag:] - ref[:, :-lag]
    d[d < 0] = 0
    return d.sum(axis=0)


def _peaks(f, hop_s, thresh, min_gap=0.045):
    """Local maxima of f above an adaptive threshold, at least min_gap apart."""
    import librosa
    w = max(1, int(round(0.03 / hop_s)))
    avg = max(2, int(round(0.10 / hop_s)))
    ref = np.percentile(f[f > 0], 97) if np.any(f > 0) else 1.0
    pk = librosa.util.peak_pick(f, pre_max=w, post_max=w, pre_avg=avg, post_avg=avg,
                                delta=thresh * ref, wait=max(1, int(round(min_gap / hop_s))))
    return [int(p) for p in pk]


def _decay(E, i, hop_s, drop=0.125, limit=2.0):
    """Seconds until the energy this hit added to band E falls below `drop` x its peak.
    Measured above what was already ringing before the hit, so a hat under a crash
    still reads as short."""
    n = len(E)
    i = min(max(0, i), n - 1)
    base = E[max(0, i - int(0.03 / hop_s)):i + 1].min()
    j = min(n - 1, i + max(1, int(0.03 / hop_s)))
    pk_i = i + int(np.argmax(E[i:j + 1]))
    peak = E[pk_i] - base
    if peak <= 0:
        return 0.0
    end = min(n, pk_i + int(limit / hop_s))
    # the background keeps decaying too: let it fall at the rate it was falling before
    below = np.nonzero(E[pk_i:end] - base < drop * peak)[0]
    return (below[0] if len(below) else end - pk_i) * hop_s


def _low_pitch(x, i, hop):
    """Dominant 35-400 Hz frequency 25-120 ms after onset frame i (fine FFT)."""
    a = i * hop + int(0.025 * SR)
    seg = x[a:a + int(0.095 * SR)]
    if len(seg) < 256:
        return 0.0
    spec = np.abs(np.fft.rfft(seg * np.hanning(len(seg)), n=1 << 15))
    f = np.fft.rfftfreq(1 << 15, 1 / SR)
    k = (f >= 35) & (f < 400)
    return float(f[k][int(np.argmax(spec[k]))])


def _local_keep(idx, levels, hop_s, frac, window=2.0):
    """Keep onsets whose level is at least frac x the loudest one within +-window s."""
    if not idx:
        return idx
    idx = np.asarray(idx)
    lv = np.asarray(levels)
    w = window / hop_s
    keep = []
    for k, i in enumerate(idx):
        near = np.abs(idx - i) <= w
        if lv[k] >= frac * lv[near].max():
            keep.append(int(i))
    return keep


def transcribe_drums(drums):
    """drums: mono float32 at 44.1 kHz (the separated drum stem).
    Returns [{t, drum, vel}] with drum in DRUM_GM, sorted by time.

    Each instrument has its own band: kick 35-120 Hz, snare 1.2-5 kHz noise plus a
    150-350 Hz body, hats/cymbals 7-15 kHz, toms 70-300 Hz with a tonal ring. Onsets are
    picked per band; the hats' ring time separates closed hat / open hat / crash."""
    import librosa
    x = drums.astype(np.float32)
    peak = float(np.max(np.abs(x))) if len(x) else 0.0
    if peak < 1e-4:
        return []
    x = x / peak
    n_fft, hop = 2048, 256
    hop_s = hop / SR
    S = np.abs(librosa.stft(x, n_fft=n_fft, hop_length=hop)) ** 2
    freqs = librosa.fft_frequencies(sr=SR, n_fft=n_fft)
    E_kick = _band(S, freqs, 35, 120)
    E_body = _band(S, freqs, 150, 350)
    E_tom = _band(S, freqs, 70, 300)
    E_snr = _band(S, freqs, 1200, 5000)
    E_hat = _band(S, freqs, 7000, 15000)
    E_all = S.sum(axis=0)
    F_kick, F_tom = _band_flux(E_kick), _band_flux(E_tom)
    F_snr, F_hat = _flux(S, freqs, 1200, 5000), _flux(S, freqs, 7000, 15000)
    loud = np.percentile(E_all, 99) + 1e-12
    ref = {k: np.percentile(v, 99) + 1e-12 for k, v in
           (("kick", E_kick), ("snr", E_snr), ("hat", E_hat), ("body", E_body), ("tom", E_tom))}

    def win_max(E, i, n):
        """Max of E over n frames from i; a hit in the last frame still has a window."""
        i = min(max(0, i), len(E) - 1)
        return float(E[i:i + max(1, n)].max())

    def level(E, i, key):
        return win_max(E, i, max(2, int(0.03 / hop_s))) / ref[key]

    def vel(E, i, key):
        return int(np.clip(40 + 87 * np.sqrt(min(1.0, level(E, i, key))), 1, 127))

    def t_of(i):
        return round(float(i * hop_s), 4)

    def jump(E, i, before=0.05, ratio=2.5):
        """A real new hit lifts the band well above where it was just before; wobble
        inside a long, distorted or side-chained note doesn't."""
        i = min(max(0, i), len(E) - 1)
        pre = E[max(0, i - int(before / hop_s)):i + 1].min() + 1e-12
        post = win_max(E, i, max(2, int(0.03 / hop_s)))
        return post / pre >= ratio

    hits = []
    kicks, low_toms = [], []
    for i in _peaks(F_kick, hop_s, 0.18, min_gap=0.07):
        if level(E_kick, i, "kick") <= 0.08 or not jump(E_kick, i):
            continue
        # A kick settles below ~75 Hz within a few tens of ms; a floor tom rings higher
        # and longer. Those become toms.
        if _low_pitch(x, i, hop) >= 72 and _decay(E_tom, i, hop_s, drop=0.25) >= 0.05:
            low_toms.append(i)
            continue
        kicks.append(i)
    # Bass bleeding into the drum stem gives quiet low "hits" between the real kicks:
    # keep a kick only if it is within ~9 dB of the strongest kick around it.
    kicks = _local_keep(kicks, [level(E_kick, i, "kick") for i in kicks], hop_s, 0.35)
    for i in kicks:
        hits.append({"t": t_of(i), "drum": "kick", "vel": vel(E_kick, i, "kick")})

    snares = []
    for i in _peaks(F_snr, hop_s, 0.2):
        lv = level(E_snr, i, "snr")
        if lv < 0.1:
            continue
        # A snare (or clap) puts more energy in 1.2-5 kHz than in the hats' 7-15 kHz, or has
        # a 150-350 Hz body under its noise. Bright noise with neither is a hat.
        nw = max(2, int(0.03 / hop_s))
        mid_vs_hi = win_max(E_snr, i, nw) / (win_max(E_hat, i, nw) + 1e-12)
        body = win_max(E_body, i, nw) / (win_max(E_snr, i, nw) + 1e-12)
        if mid_vs_hi < 1.8 and body < 1.6:
            continue
        snares.append(i)
    snares = _local_keep(snares, [level(E_snr, i, "snr") for i in snares], hop_s, 0.25)
    for i in snares:
        hits.append({"t": t_of(i), "drum": "snare", "vel": vel(E_snr, i, "snr")})

    hat_pk = [i for i in _peaks(F_hat, hop_s, 0.16, min_gap=0.06) if level(E_hat, i, "hat") >= 0.05]
    on_snare = {i for i in hat_pk if any(abs(i - s) * hop_s < 0.025 for s in snares)}
    # how hard a hat that isn't on a snare usually hits the high band
    lone = [F_hat[i] for i in hat_pk if i not in on_snare]
    typical = float(np.median(lone)) if lone else 0.0
    for i in hat_pk:
        lv = level(E_hat, i, "hat")
        # On a snare hit, the high band also gets the snare's own top end: only count a
        # hat there if that onset is about as strong as a normal hat on its own.
        if i in on_snare and not (typical and F_hat[i] >= 0.8 * typical):
            continue
        d = _decay(E_hat, i, hop_s)
        big = win_max(E_all, i, 8) / loud
        if d > 0.55 and (lv > 0.5 or big > 0.4):
            kind = "crash"
        elif d > 0.16:
            kind = "hho"
        else:
            kind = "hhc"
        hits.append({"t": t_of(i), "drum": kind, "vel": vel(E_hat, i, "hat")})

    # Toms: a tonal 70-300 Hz onset that isn't a kick or a snare, and keeps ringing.
    tom_hits = [(i, _low_pitch(x, i, hop)) for i in low_toms]
    near = lambda i, lst, s: any(abs(i - k) * hop_s < s for k in lst)
    for i in _peaks(F_tom, hop_s, 0.25, min_gap=0.08):
        if near(i, kicks, 0.04) or near(i, snares, 0.04) or near(i, low_toms, 0.04):
            continue
        if level(E_tom, i, "tom") < 0.2 or _decay(E_tom, i, hop_s, drop=0.25) < 0.09:
            continue
        # tom body is low-mid with little snare noise
        if level(E_snr, i, "snr") > 1.2 * level(E_tom, i, "tom"):
            continue
        tom_hits.append((i, _low_pitch(x, i, hop)))
    if tom_hits:
        fs = np.array([f for _, f in tom_hits])
        lo_c, hi_c = np.percentile(fs, 33), np.percentile(fs, 67)
        for i, f0 in tom_hits:
            kind = "toml" if f0 <= lo_c and lo_c < hi_c else ("tomh" if f0 >= hi_c and lo_c < hi_c else "tomm")
            hits.append({"t": t_of(i), "drum": kind, "vel": vel(E_tom, i, "tom")})

    # Snap each hit to its attack. The 2048-point frames that find low drums are 46 ms long,
    # and a kick's low thump peaks late in them; the sharpest rise of the waveform's
    # envelope (1.5 ms resolution) is where the hit actually starts.
    # Low drums snap on the low-passed waveform, so a hi-hat just before a kick can't
    # steal it.
    from scipy.signal import butter, sosfiltfilt
    env_hop = 64

    def rise_of(sig):
        env = np.sqrt(np.convolve(sig ** 2, np.ones(env_hop) / env_hop, mode="same")[::env_hop] + 1e-12)
        return np.diff(np.log(env), prepend=np.log(env[0]))

    rise_full = rise_of(x)
    rise_low = rise_of(sosfiltfilt(butter(2, 250, btype="low", fs=SR, output="sos"), x))
    for h in hits:
        low = h["drum"] in ("kick", "toml", "tomm", "tomh")
        rise = rise_low if low else rise_full
        back = 0.06 if h["drum"] == "kick" else 0.025
        a = max(0, int((h["t"] - back) * SR / env_hop))
        b = min(len(rise), int((h["t"] + 0.012) * SR / env_hop) + 1)
        if b - a > 2:
            k = a + int(np.argmax(rise[a:b]))
            h["t"] = round(max(0.0, (k - 0.5) * env_hop / SR), 4)

    hits.sort(key=lambda h: (h["t"], h["drum"]))
    return hits


# ------------------------------------------------------------------ beat grid check from drums

def _fit_grid(times, w, T, duration, tol=0.1, span=0.03):
    """Constant grid (period, phase) that the most drum weight sits on, searching periods
    within +-span of T. Each hit within tol of a beat scores by how close it is (one clear
    peak), and hits further off score nothing - unlike a circular mean, which a syncopated
    kick would pull off the beat."""
    best = (0.0, T, 0.0)
    periods = T * (1 + np.arange(-span, span + 1e-9, 0.0004))
    for P in periods:
        ph = (times / P) % 1.0                                   # position of each hit in a beat
        cand = np.arange(0, 1, 0.01)
        dist = np.abs(((ph[None, :] - cand[:, None]) + 0.5) % 1.0 - 0.5)
        sc = (np.clip(1 - dist / tol, 0, None) * w[None, :]).sum(axis=1)
        k = int(np.argmax(sc))
        if sc[k] > best[0]:
            best = (float(sc[k]), float(P), float(cand[k] * P))
    score, P, t0 = best
    bpm = 60.0 / P
    if abs(bpm - round(bpm)) < 0.15:                             # prefer integer BPM, re-phase
        P = 60.0 / round(bpm)
        ph = (times / P) % 1.0
        cand = np.arange(0, 1, 0.005)
        dist = np.abs(((ph[None, :] - cand[:, None]) + 0.5) % 1.0 - 0.5)
        sc = (np.clip(1 - dist / tol, 0, None) * w[None, :]).sum(axis=1)
        k = int(np.argmax(sc))
        score, t0 = float(sc[k]), float(cand[k] * P)
    return score, P, t0


def check_grid(beats, meter, phase, hits, tol=0.12):
    """Use the transcribed kicks and snares to check the beat grid.

    1. Off-beat lock: in most songs kicks and snares land on beats far more than exactly
       halfway between them. If they mostly land halfway (a tracker that locked onto loud
       off-beat hats, as in a lot of dance music), the grid is shifted half a beat.
    2. Backbeat: in 4/4 the snare sits on beats 2 and 4, which fixes which beats can be
       beat 1 (the harmony still picks between beat 1 and beat 3).

    Only acts on clear evidence: syncopated or drum-light songs are left alone.
    Returns {"shift": bool, "beats": [...] | None, "downbeatParity": 0|1|None,
             "needsFix": bool, "on", "off", "reason"}."""
    b = np.asarray(beats, dtype=float)
    n = len(b)
    res = {"shift": False, "beats": None, "downbeatParity": None, "needsFix": False,
           "on": 0.0, "off": 0.0, "reason": ""}
    if n < 16:
        return res
    ks = [h for h in hits if h["drum"] in ("kick", "snare")]

    def positions(grid):
        """(beat index, fractional position in that beat, weight, drum) per kick/snare."""
        out = []
        for h in ks:
            i = int(np.searchsorted(grid, h["t"], side="right")) - 1
            if i < 0 or i + 1 >= len(grid):
                continue
            f = (h["t"] - grid[i]) / (grid[i + 1] - grid[i])
            if f > 1 - tol:                 # just before the next beat counts as on it
                i, f = i + 1, f - 1
            out.append((i, f, h["vel"] / 127.0, h["drum"]))
        return out

    pos = positions(b)
    on = sum(w for _, f, w, _ in pos if abs(f) <= tol)
    off = sum(w for _, f, w, _ in pos if abs(f - 0.5) <= tol)
    res["on"], res["off"] = round(on, 2), round(off, 2)
    grid = b
    d = np.diff(b)
    steady = len(d) > 8 and np.std(d) / np.mean(d) < 0.01
    if steady and len(ks) > 0.3 * n:
        # Constant-tempo grid: re-fit period and phase to the drums. Catches a slightly
        # wrong tempo (the grid drifts through the song) as well as an off-beat lock.
        times = np.array([h["t"] for h in ks])
        w = np.array([h["vel"] / 127.0 for h in ks])
        T = float(np.mean(d))
        cur = sum(wi * (1 - abs(f) / 0.1) for _, f, wi, _ in pos if abs(f) <= 0.1)
        score, P, t0 = _fit_grid(times, w, T, b[-1] + T)
        start = t0 - np.ceil((t0 - b[0]) / P) * P
        # A fit with the same tempo and only a small phase change isn't worth re-running the
        # chords: that's the nudge below. Only a tempo change or a real shift (the off-beat
        # case, a quarter beat or more) counts.
        shift = abs(((start - b[0]) / T + 0.5) % 1.0 - 0.5)
        real = abs(60.0 / P - 60.0 / T) > 0.05 or shift >= 0.25
        if real and score > 2.0 * cur + 0.05 * n and score > 0.25 * w.sum():
            grid = np.arange(start, b[-1] + T * 0.5, P)
            res.update(shift=True, beats=[round(float(t), 4) for t in grid], bpm=round(60.0 / P, 2),
                       reason=(f"re-fitted the grid to the kicks and snares ({60.0 / T:.2f} -> {60.0 / P:.2f} BPM, "
                               f"{score:.0f} vs {cur:.0f} hits on the beat)"))
            pos = positions(grid)
    elif off > 2.0 * on and (on + off) > 0.25 * n:
        d = np.diff(b)
        grid = b + np.concatenate([d, d[-1:]]) / 2
        res.update(shift=True, beats=[round(float(t), 4) for t in grid],
                   reason=f"kicks and snares land between the beats ({off:.0f} vs {on:.0f})")
        pos = positions(grid)

    if meter == 4:
        sn, kk = np.zeros(2), np.zeros(2)
        for i, f, w, d in pos:
            if abs(f) <= tol:
                (sn if d == "snare" else kk)[i % 2] += w
        if sn.sum() > 0.12 * len(grid) and sn.max() > 2.5 * sn.min():
            snare_par = int(np.argmax(sn))           # beats 2 and 4 = downbeat + 1, + 3
            kick_even = kk.max() < 1.5 * kk.min()    # four-on-the-floor
            kick_opposite = kk.max() >= 1.5 * kk.min() and int(np.argmax(kk)) != snare_par
            # Kick and snare on the same beats is a half-time feel (snare on 3): say nothing.
            if kick_even or kick_opposite:
                res["downbeatParity"] = (snare_par + 1) % 2
    # Nudge: the main analysis places beats from the whole mix's onset curve, which on real
    # mixes lands ~20 ms after the drum attacks. When kicks, snares and hats agree on where
    # the beat is, move the lines onto the attacks (a pure time shift, nothing re-run).
    T = float(np.median(np.diff(grid)))
    offs, ws = [], []
    for h in hits:
        if h["drum"] not in ("kick", "snare", "hhc"):
            continue
        i = int(np.argmin(np.abs(grid - h["t"])))
        if abs(h["t"] - grid[i]) <= 0.12 * T:
            offs.append(h["t"] - grid[i]); ws.append(h["vel"])
    res["nudge"] = 0.0
    if len(offs) > 0.3 * len(grid):
        offs = np.array(offs)
        med = float(np.median(offs))
        spread = float(np.percentile(offs, 75) - np.percentile(offs, 25))
        if 0.006 <= abs(med) <= 0.07 and spread < 0.035:
            res["nudge"] = round(med, 4)
            if res["beats"] is not None:
                res["beats"] = [round(t + med, 4) for t in res["beats"]]
                res["nudge"] = 0.0           # already in the new beats
    wrong_bar = res["downbeatParity"] is not None and not res["shift"] and phase % 2 != res["downbeatParity"]
    if wrong_bar:
        res["reason"] = "the snare backbeat puts beat 1 a beat earlier or later"
    res["needsFix"] = bool(res["shift"] or wrong_bar)
    return res
