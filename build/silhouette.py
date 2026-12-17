"""Model silhouettes (side: X/Y, top: X/Z) rasterised from shark.bin."""
import json, struct
import numpy as np
from PIL import Image, ImageDraw


def load_bin(path):
    b = open(path, "rb").read()
    hl = struct.unpack("<I", b[:4])[0]
    h = json.loads(b[4:4 + hl])
    off = 4 + hl
    parts = {}
    for p in h["parts"]:
        pos = np.frombuffer(b, np.float32, p["vertices"] * 3, off).reshape(-1, 3); off += p["vertices"] * 12
        idx = np.frombuffer(b, np.uint32, p["indices"], off).reshape(-1, 3); off += p["indices"] * 4
        parts[p["name"]] = (pos, idx)
    return parts


def raster(parts, names, axes, bounds, size):
    """axes=(a,b) model axes for image x,y (y flipped). bounds=(amin,amax,bmin,bmax)."""
    W, H = size
    a0, a1, b0, b1 = bounds
    im = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(im)
    for n in names:
        pos, idx = parts[n]
        u = (pos[:, axes[0]] - a0) / (a1 - a0) * W
        v = (b1 - pos[:, axes[1]]) / (b1 - b0) * H
        tri = np.stack([u[idx], v[idx]], -1)
        for t in tri:
            d.polygon([tuple(t[0]), tuple(t[1]), tuple(t[2])], fill=255)
    return np.array(im) > 0
