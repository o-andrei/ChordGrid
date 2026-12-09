"""Pretty-print an analysis JSON; with a truth JSON (from make_test_song.py) also score it.

python show.py analysis.json [truth.json]
"""
import json
import sys

N = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]


def name(c):
    if c["root"] < 0:
        return "N"
    s = N[c["root"]] + ":" + c["quality"]
    if c.get("bass") is not None:
        s += "/" + N[c["bass"]]
    return s


r = json.load(open(sys.argv[1]))
if "error" in r:
    sys.exit(r["error"])
fd = r["beats"][r["firstDownbeat"]]
print(f"bpm {r['bpm']} stable={r['tempoStable']} meter={r['beatsPerBar']} first downbeat {fd:.3f}s")
print("key", N[r["key"]["tonic"]], r["key"]["mode"], r["key"]["confidence"],
      "| alt", [(N[a["tonic"]] + " " + a["mode"]) for a in r["key"]["alternatives"]])
print("scales", [f"{s['name']} {s['fit']}" for s in r["scales"][:4]])
print("key segments", [(round(s["t0"]), N[s["tonic"]] + " " + s["mode"]) for s in r["keySegments"]])
print("chords:")
for c in r["chords"][:40]:
    print(f"  {c['t0']:7.2f}-{c['t1']:7.2f}  {name(c):14s} conf={c['conf']:.2f} notes={c['notes']}")
print("bass:", " ".join(f"{N[b['pc']]}{b['midi']//12-1}@{b['t0']:.1f}" for b in r["bass"][:30]))

if len(sys.argv) > 2:
    t = json.load(open(sys.argv[2]))
    print(f"\nTRUTH bpm {t['bpm']} meter {t['meter']} first downbeat {t['firstDownbeat']:.3f} key {t['key']}")
    ok_root = ok_full = tot = 0
    step = 0.05
    for tc in t["chords"]:
        x = tc["t0"] + step / 2
        while x < tc["t1"]:
            est = next((c for c in r["chords"] if c["t0"] <= x < c["t1"]), None)
            root, q = tc["label"].split(":")
            if est and est["root"] >= 0:
                ok_root += N[est["root"]] == root and ((q.startswith("m") and not q.startswith("maj")) == (est["simple"] == "min"))
                ok_full += N[est["root"]] == root and est["quality"] == q
            tot += 1
            x += step
    print(f"root+maj/min accuracy {ok_root / tot:.1%}   exact-quality accuracy {ok_full / tot:.1%}")
