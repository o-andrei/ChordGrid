"""Chord vocabulary, key and scale detection."""
import numpy as np

# Intervals from the root. Names match the front end (ui/theory.js).
CHORD_TYPES = {
    "maj": [0, 4, 7],
    "min": [0, 3, 7],
    "dim": [0, 3, 6],
    "aug": [0, 4, 8],
    "sus4": [0, 5, 7],
    "sus2": [0, 2, 7],
    "7": [0, 4, 7, 10],
    "maj7": [0, 4, 7, 11],
    "m7": [0, 3, 7, 10],
    "mmaj7": [0, 3, 7, 11],
    "6": [0, 4, 7, 9],
    "m6": [0, 3, 7, 9],
    "m7b5": [0, 3, 6, 10],
    "dim7": [0, 3, 6, 9],
    "aug7": [0, 4, 8, 10],
    "7sus4": [0, 5, 7, 10],
    "add9": [0, 2, 4, 7],
    "madd9": [0, 2, 3, 7],
    "9": [0, 2, 4, 7, 10],
    "maj9": [0, 2, 4, 7, 11],
    "m9": [0, 2, 3, 7, 10],
}
# The HMM segments with these; extended types refine each segment afterwards.
SIMPLE_TYPES = ["maj", "min", "dim", "aug", "sus4", "sus2"]
TYPE_PRIOR = {"maj": 0.0, "min": 0.0, "sus4": -0.09, "sus2": -0.1, "dim": -0.09, "aug": -0.14}

_W = {0: 1.0, 3: 1.0, 4: 1.0, 7: 0.9, 6: 0.9, 8: 0.9, 5: 0.9, 10: 0.75, 11: 0.75, 9: 0.7, 2: 0.65}


def chord_template(root, quality):
    t = np.zeros(12)
    for iv in CHORD_TYPES[quality]:
        t[(root + iv) % 12] = _W.get(iv, 0.7)
    return t


# Temperley-Kostka-Payne key profiles.
_MAJ = np.array([0.748, 0.060, 0.488, 0.082, 0.670, 0.460, 0.096, 0.715, 0.104, 0.366, 0.057, 0.400])
_MIN = np.array([0.712, 0.084, 0.474, 0.618, 0.049, 0.460, 0.105, 0.747, 0.404, 0.067, 0.133, 0.330])

_DIATONIC = {
    # degree semitone -> (allowed qualities, weight)
    "major": {0: ({"maj", "maj7", "6", "add9", "maj9", "sus2", "sus4"}, 2.0),
              5: ({"maj", "maj7", "6", "add9", "maj9", "sus2"}, 1.2),
              7: ({"maj", "7", "9", "sus4", "7sus4"}, 1.4),
              9: ({"min", "m7", "m9", "madd9"}, 1.0),
              2: ({"min", "m7", "m9"}, 0.9),
              4: ({"min", "m7"}, 0.8),
              11: ({"dim", "m7b5"}, 0.6)},
    "minor": {0: ({"min", "m7", "m9", "madd9", "m6", "mmaj7", "sus2", "sus4"}, 2.0),
              5: ({"min", "m7", "m9"}, 1.2),
              7: ({"min", "m7", "maj", "7", "sus4", "7sus4"}, 1.3),
              3: ({"maj", "maj7", "6", "add9"}, 1.0),
              8: ({"maj", "maj7", "add9"}, 1.0),
              10: ({"maj", "7", "add9"}, 1.0),
              2: ({"dim", "m7b5"}, 0.6)},
}


def _profile(treble, bass):
    Tn = treble / (treble.sum(axis=0, keepdims=True) + 1e-9)
    Bn = bass / (bass.sum(axis=0, keepdims=True) + 1e-9)
    p = Tn.sum(axis=1) + 0.6 * Bn.sum(axis=1)
    return p / (p.sum() + 1e-9)


def _corr_scores(p):
    scores = {}
    for mode, prof in (("major", _MAJ), ("minor", _MIN)):
        for t in range(12):
            scores[(t, mode)] = float(np.corrcoef(p, np.roll(prof, t))[0, 1])
    return scores


def _chord_scores(chords):
    total = sum(c["b"] - c["a"] for c in chords if c["root"] >= 0) or 1
    scores = {}
    for mode in ("major", "minor"):
        for t in range(12):
            s = 0.0
            for c in chords:
                if c["root"] < 0:
                    continue
                d = (c["root"] - t) % 12
                entry = _DIATONIC[mode].get(d)
                w = (c["b"] - c["a"]) / total
                if entry and c["quality"] in entry[0]:
                    s += w * entry[1]
                else:
                    s -= w * 0.8
            real = [c for c in chords if c["root"] >= 0]
            if real:
                for c in (real[0], real[-1]):
                    if c["root"] == t and (c["quality"] in _DIATONIC[mode][0][0]):
                        s += 0.15
            scores[(t, mode)] = s / 2.0
    return scores


def detect_key(treble, bass, chords):
    p = _profile(treble, bass)
    corr = _corr_scores(p)
    chs = _chord_scores(chords)
    comb = {k: corr[k] + 0.9 * chs[k] for k in corr}
    ranked = sorted(comb.items(), key=lambda kv: -kv[1])
    (t, m), best = ranked[0]
    second = ranked[1][1]
    conf = float(np.clip((best - second) * 4 + 0.4, 0.05, 0.99))
    return {
        "tonic": t, "mode": m, "confidence": round(conf, 3),
        "alternatives": [{"tonic": k[0], "mode": k[1], "score": round(v, 3)} for k, v in ranked[1:4]],
    }


SCALES = [
    ("Major (Ionian)", [0, 2, 4, 5, 7, 9, 11]),
    ("Natural minor (Aeolian)", [0, 2, 3, 5, 7, 8, 10]),
    ("Dorian", [0, 2, 3, 5, 7, 9, 10]),
    ("Phrygian", [0, 1, 3, 5, 7, 8, 10]),
    ("Lydian", [0, 2, 4, 6, 7, 9, 11]),
    ("Mixolydian", [0, 2, 4, 5, 7, 9, 10]),
    ("Locrian", [0, 1, 3, 5, 6, 8, 10]),
    ("Harmonic minor", [0, 2, 3, 5, 7, 8, 11]),
    ("Melodic minor", [0, 2, 3, 5, 7, 9, 11]),
    ("Major pentatonic", [0, 2, 4, 7, 9]),
    ("Minor pentatonic", [0, 3, 5, 7, 10]),
    ("Blues", [0, 3, 5, 6, 7, 10]),
]


def detect_scales(treble, bass, key):
    """Rank scales on the detected tonic by how much of the music's pitch content they cover."""
    p = _profile(treble, bass)
    t = key["tonic"]
    rel = np.roll(p, -t)
    third = 4 if key["mode"] == "major" else 3
    out = []
    for name, ivs in SCALES:
        if third not in ivs:
            continue
        cover = float(rel[ivs].sum())
        score = cover - 0.012 * (len(ivs) - 5)
        out.append({"name": name, "tonic": t, "intervals": ivs, "fit": round(cover, 3), "score": score})
    out.sort(key=lambda s: -s["score"])
    for s in out:
        s.pop("score")
    return out


def key_segments(treble, bass, beats_per_bar=4, phase=0):
    """Local keys over a sliding window, HMM-smoothed. Returns [{a, b, tonic, mode}] in beats."""
    n = treble.shape[1]
    win = beats_per_bar * 16
    hop = beats_per_bar * 4
    if n < win * 1.5:
        return [{"a": 0, "b": n, **_best_key(treble, bass)}]
    starts = list(range(max(phase, 0), max(n - win, 1), hop))
    keys = [(t, m) for m in ("major", "minor") for t in range(12)]
    E = np.zeros((len(keys), len(starts)))
    for j, s in enumerate(starts):
        c = _corr_scores(_profile(treble[:, s:s + win], bass[:, s:s + win]))
        E[:, j] = [c[k] for k in keys]
    logE = 20 * E
    stay, sw = np.log(0.97), np.log(0.03 / (len(keys) - 1))
    delta = logE[:, 0].copy()
    psi = np.zeros(E.shape, dtype=int)
    for j in range(1, E.shape[1]):
        best = int(np.argmax(delta))
        mv = delta[best] + sw
        take = mv > delta + stay
        psi[:, j] = np.where(take, best, np.arange(len(keys)))
        delta = np.where(take, mv, delta + stay) + logE[:, j]
    path = [int(np.argmax(delta))]
    for j in range(E.shape[1] - 1, 0, -1):
        path.append(int(psi[path[-1], j]))
    path = path[::-1]
    segs = []
    for j, k in enumerate(path):
        a = 0 if j == 0 else starts[j] + hop * 2
        if segs and segs[-1]["k"] == k:
            continue
        if segs:
            segs[-1]["b"] = a
        segs.append({"a": a, "b": n, "k": k})
    # drop segments shorter than 8 bars
    segs = [s for s in segs if s["b"] - s["a"] >= beats_per_bar * 8] or segs[:1]
    segs[0]["a"] = 0
    for i in range(1, len(segs)):
        segs[i - 1]["b"] = segs[i]["a"]
    segs[-1]["b"] = n
    merged = []
    for s in segs:
        if merged and merged[-1]["k"] == s["k"]:
            merged[-1]["b"] = s["b"]
        else:
            merged.append(dict(s))
    return [{"a": s["a"], "b": s["b"], "tonic": keys[s["k"]][0], "mode": keys[s["k"]][1]} for s in merged]


def _best_key(treble, bass):
    c = _corr_scores(_profile(treble, bass))
    (t, m) = max(c, key=c.get)
    return {"tonic": t, "mode": m}
