import json, numpy as np, cv2
spec = json.load(open("build/schemes_spec.json"))
meta = json.load(open("build/masks_meta.json"))
pal = json.load(open("web/assets/palette.json"))
def lab(h):
    h = h.lstrip("#"); c = np.array([[[int(h[i:i+2], 16) / 255 for i in (0, 2, 4)]]], np.float32)
    return cv2.cvtColor(c, cv2.COLOR_RGB2Lab)[0, 0]
P = [(p, lab(p["hex"])) for p in pal if p["finish"] != "matt" and not p["name"].startswith("Transparent")]
def nearest(h):
    L = lab(h); return min(P, key=lambda q: float(((q[1] - L) ** 2).sum()))[0]["code"]
OV = json.load(open("build/presets_override.json"))
out = [{"id": "plain", "title": "Plain", "family": "Solid", "slots": [], "presets": [[]], "side": [], "top": []}]
for sid, sp in spec.items():
    out.append({
        "id": sid, "title": sp["title"], "family": sp["family"],
        "slots": [s["label"] for s in sp["slots"]],
        "presets": OV.get(sid) or [[nearest(h) for h in pr] for pr in sp["presets"]],
        "side": meta[sid].get("side", []), "top": meta[sid].get("top", []),
    })
json.dump({"base": "IP 5701", "schemes": out}, open("web/assets/schemes.json", "w"), indent=1)
for s in out: print(s["id"], s["presets"])
