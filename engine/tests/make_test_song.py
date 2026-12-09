"""Synthesise a song with known tempo, downbeats, chords, bass and key for engine tests.

python make_test_song.py out.wav [bpm] [meter]
Writes out.wav and out.json (ground truth).
"""
import json
import sys

import numpy as np
import soundfile as sf

SR = 44100
NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]


def tone(f, dur, amp, decay=2.0, harm=(1, .5, .3, .2, .1, .05)):
    t = np.arange(int(dur * SR)) / SR
    x = sum(a * np.sin(2 * np.pi * f * (h + 1) * t + h) for h, a in enumerate(harm) if f * (h + 1) < SR / 2)
    env = np.exp(-t * decay) * np.clip(t / 0.01, 0, 1) * np.clip((dur - t) / 0.05, 0, 1)
    return amp * x * env


def hz(m):
    return 440 * 2 ** ((m - 69) / 12)


def main():
    out = sys.argv[1]
    bpm = float(sys.argv[2]) if len(sys.argv) > 2 else 100
    meter = int(sys.argv[3]) if len(sys.argv) > 3 else 4
    beat = 60 / bpm
    # (root pc, quality, chord MIDI notes, bass MIDI) per bar; A minor progression
    prog = [
        (9, "min", [57, 60, 64], 45), (5, "maj", [57, 60, 65], 41), (0, "maj", [55, 60, 64], 48), (7, "maj", [55, 59, 62], 43),
        (2, "m7", [57, 60, 62, 65], 38), (4, "7", [56, 59, 62, 64], 40), (9, "min", [57, 60, 64], 45), (9, "min", [57, 60, 64], 45),
        (5, "maj7", [57, 60, 64, 65], 41), (7, "maj", [55, 59, 62], 47), (0, "maj", [55, 60, 64], 52), (9, "min", [57, 60, 64], 45),
        (2, "min", [57, 62, 65], 38), (4, "maj", [56, 59, 64], 40), (9, "min", [57, 60, 64], 45), (9, "min", [57, 60, 64], 45),
    ] * 2
    pickup = 1  # one beat before the first downbeat
    nbeats = pickup + len(prog) * meter
    y = np.zeros(int((nbeats * beat + 2) * SR))
    rng = np.random.default_rng(0)

    def add(x, t):
        i = int(t * SR)
        y[i:i + len(x)] += x[: len(y) - i]

    truth = {"bpm": bpm, "meter": meter, "firstDownbeat": pickup * beat, "chords": [], "key": "A minor"}
    for b in range(nbeats):
        t = b * beat
        pos = (b - pickup) % meter
        # drums
        kick = np.sin(2 * np.pi * 55 * np.arange(int(.15 * SR)) / SR * np.exp(-np.arange(int(.15 * SR)) / SR * 8))
        kick *= np.exp(-np.arange(len(kick)) / SR * 25)
        hat = rng.standard_normal(int(.04 * SR)) * np.exp(-np.arange(int(.04 * SR)) / SR * 120) * .15
        snare = rng.standard_normal(int(.15 * SR)) * np.exp(-np.arange(int(.15 * SR)) / SR * 30) * .3
        if pos == 0 or (meter == 4 and pos == 2):
            add(kick * (1.0 if pos == 0 else .7), t)
        if (meter == 4 and pos in (1, 3)) or (meter == 3 and pos in (1, 2)):
            add(snare, t)
        add(hat, t)
        add(hat * .6, t + beat / 2)
    for i, (r, q, notes, bassn) in enumerate(prog):
        t0 = (pickup + i * meter) * beat
        for k in range(meter):
            for n in notes:
                add(tone(hz(n), beat * .95, .12, decay=1.5), t0 + k * beat)
            add(tone(hz(bassn), beat * .9, .35, decay=1.0, harm=(1, .6, .25, .1)), t0 + k * beat)
        truth["chords"].append({"t0": round(t0, 3), "t1": round(t0 + meter * beat, 3), "label": NAMES[r] + ":" + q})
    y = y / np.max(np.abs(y)) * .9
    sf.write(out, y.astype(np.float32), SR)
    json.dump(truth, open(out.rsplit(".", 1)[0] + ".json", "w"), indent=1)


if __name__ == "__main__":
    main()
