"""Assemble the Shark print-kit STL parts into one aircraft and pack them.

Output: web/assets/shark.bin
  uint32 header length, JSON header, then per part: float32 positions, uint32 indices.
Frame (three.js): +X aft (nose at negative X), +Y up, +Z lateral. Model units (~1:24).
"""
import json, struct, sys
import numpy as np

SRC = sys.argv[1]
OUT = sys.argv[2]


def load(name):
    b = open(f"{SRC}/{name}", "rb").read()
    n = struct.unpack("<I", b[80:84])[0]
    a = np.frombuffer(b[84:84 + n * 50], dtype=np.dtype([("n", "<3f4"), ("v", "<9f4"), ("a", "<u2")]))
    return a["v"].reshape(-1, 3, 3).astype(np.float64)


def split(tris, axis=0, at=115.5):
    c = tris.mean(1)[:, axis]
    return tris[c < at], tris[c >= at]


# --- placement into fuselage source frame F (see analysis notes in README) ---
def nose(t):
    x, y, z = t[..., 0], t[..., 1], t[..., 2]
    return np.stack([231.0 - x, y + 24.92, -z], -1)


def wing_lo(t):
    x, y, z = t[..., 0], t[..., 1], t[..., 2]
    return np.stack([131.166 + z, x + 41.212, y - 76.067], -1)


def wing_hi(t):
    x, y, z = t[..., 0], t[..., 1], t[..., 2]
    return np.stack([99.834 - z, -x + 272.212, y - 74.066], -1)


STAB_DZ = float(sys.argv[3]) if len(sys.argv) > 3 else 63.1


def stab_lo(t):
    x, y, z = t[..., 0], t[..., 1], t[..., 2]
    return np.stack([115.5 + z, x + 19.9, y + STAB_DZ], -1)


def stab_hi(t):
    x, y, z = t[..., 0], t[..., 1], t[..., 2]
    return np.stack([115.5 - z, -x + 250.875, y + STAB_DZ - 0.48], -1)


def prop(t):
    x, y, z = t[..., 0], t[..., 1], t[..., 2]
    return np.stack([231.0 - x, y - 115.5 + 134.04, -51.6 - z], -1)


Y_REF = 134.04  # thrust line becomes Y=0


def to_three(t):
    x, y, z = t[..., 0], t[..., 1], t[..., 2]
    return np.stack([z, Y_REF - y, x - 115.5], -1)


fus = load("SHARK_FUSELAGE.stl")
wl, wh = split(load("SHARK_WINGS.stl"))
sl, sh = split(load("SHARK_STAB.stl"))
parts = [
    ("fuselage", fus),
    ("nose", nose(load("SHARK_NOZ.stl"))),
    ("wingL", wing_lo(wl)),
    ("wingR", wing_hi(wh)),
    ("stabL", stab_lo(sl)),
    ("stabR", stab_hi(sh)),
    ("prop", prop(load("SHARK_PROP.stl"))),
]

header = {"parts": []}
blobs = []
for name, tris in parts:
    t = to_three(tris).reshape(-1, 3)
    if name == "prop":  # blades vertical, like the look-book drawings
        t = np.stack([t[:, 0], -t[:, 2], t[:, 1]], -1)
    t = t.astype(np.float32)
    q = np.round(t / 1e-3).astype(np.int64)
    uq, inv = np.unique(q, axis=0, return_inverse=True)
    pos = (uq * 1e-3).astype(np.float32)
    idx = inv.reshape(-1).astype(np.uint32)
    tri = idx.reshape(-1, 3)
    keep = (tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & (tri[:, 0] != tri[:, 2])
    idx = tri[keep].reshape(-1)
    header["parts"].append({"name": name, "vertices": int(len(pos)), "indices": int(len(idx)),
                            "min": pos.min(0).round(3).tolist(), "max": pos.max(0).round(3).tolist()})
    blobs += [pos.tobytes(), idx.tobytes()]
    print(name, len(pos), len(idx) // 3, pos.min(0).round(1), pos.max(0).round(1))

h = json.dumps(header).encode()
h += b" " * ((4 - len(h) % 4) % 4)
with open(OUT, "wb") as f:
    f.write(struct.pack("<I", len(h)))
    f.write(h)
    for b in blobs:
        f.write(b)
