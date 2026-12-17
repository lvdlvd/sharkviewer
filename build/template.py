"""Artist template: side / top (seen from above) / bottom (seen from below) projections of the model.

Writes web/assets/template/:
  template.png   what the artist paints on (white = base colour, grey = outside the aircraft)
  template.svg   same sheet as editable layers (Illustrator / Inkscape / Affinity)
  mask.png       paintable area (white), used by the browser when processing uploads
  sheet.json     layout + projection bounds + key colours (read by the web app)
"""
import json, os
import numpy as np, cv2
from PIL import Image, ImageDraw, ImageFont
from silhouette import load_bin, raster

OUT = "web/assets/template"
os.makedirs(OUT, exist_ok=True)

W = 2048
SIDE = dict(bounds=(-70.0, 226.0, -26.0, 61.875), h=608)
PLAN = dict(bounds=(-70.0, 226.0, -165.0, 165.0), h=2283)
HEADER, GAP = 200, 64
Y_SIDE = HEADER
Y_RIGHT = Y_SIDE + SIDE["h"] + GAP
Y_TOP = Y_RIGHT + SIDE["h"] + GAP
Y_BOT = Y_TOP + PLAN["h"] + GAP
H = Y_BOT + PLAN["h"]

BG = (201, 206, 213)
GUIDE = (25, 181, 254)
CANOPY = (61, 74, 87)
KEYS = [  # reserved placeholder colours -> configurable slots
    {"hex": "#ff00ff", "name": "Magenta key", "default": "IP 5776"},
    {"hex": "#00ff00", "name": "Green key", "default": "IP 5758"},
    {"hex": "#00ffff", "name": "Cyan key", "default": "IP 5767"},
    {"hex": "#0000ff", "name": "Blue key", "default": "IP 5747"},
    {"hex": "#ff8000", "name": "Orange key", "default": "IP 5722"},
    {"hex": "#8000ff", "name": "Purple key", "default": "IP 5779"},
]

parts = load_bin("web/assets/shark.bin")
fus = ["fuselage", "nose"]
plan_parts = ["fuselage", "nose", "wingL", "wingR", "stabL", "stabR"]


def side(names):
    return raster(parts, names, (0, 1), SIDE["bounds"], (W, SIDE["h"]))


def plan(names):  # raster() puts +Z at row 0, i.e. the view from below with the nose left
    return raster(parts, names, (0, 2), PLAN["bounds"], (W, PLAN["h"]))


# canopy: side from the look-book canopy mask; top = fuselage triangles whose side-projection is canopy
can_side = cv2.imread("web/assets/canopy.png")[:, :, 2] > 128
pos, idx = parts["fuselage"]
tri = pos[idx]
c = tri.mean(1)
n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]); n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-9
u = ((c[:, 0] - SIDE["bounds"][0]) / (SIDE["bounds"][1] - SIDE["bounds"][0]) * W).astype(int).clip(0, W - 1)
v = ((SIDE["bounds"][3] - c[:, 1]) / (SIDE["bounds"][3] - SIDE["bounds"][2]) * SIDE["h"]).astype(int).clip(0, SIDE["h"] - 1)
sel = can_side[v, u] & (n[:, 1] > 0.1)
parts["_canopy"] = (pos, idx[sel])
can_bottom_view = plan(["_canopy"])  # in below-view orientation; flip for the top view

views = {
    "side": dict(y=Y_SIDE, h=SIDE["h"], paint=side(fus), canopy=can_side,
                 guides={k: side([k]) for k in ["fuselage", "nose", "wingL", "stabL"]},
                 label="LEFT SIDE  -  port, nose left  -  fuselage, nose and fin"),
    "right": dict(y=Y_RIGHT, h=SIDE["h"], paint=side(fus)[:, ::-1], canopy=can_side[:, ::-1],
                  guides={k: side([k])[:, ::-1] for k in ["fuselage", "nose", "wingL", "stabL"]},
                  label="RIGHT SIDE  -  starboard, nose right  -  optional: leave blank to mirror the left side"),
    "top": dict(y=Y_TOP, h=PLAN["h"], paint=plan(plan_parts)[::-1], canopy=can_bottom_view[::-1],
                guides={k: plan([k])[::-1] for k in plan_parts},
                label="TOP  -  seen from above, nose left  -  upper surfaces"),
    "bottom": dict(y=Y_BOT, h=PLAN["h"], paint=plan(plan_parts), canopy=np.zeros((PLAN["h"], W), bool),
                   guides={k: plan([k]) for k in plan_parts},
                   label="UNDERSIDE  -  seen from below, nose left  -  lower surfaces"),
}

sheet = np.zeros((H, W, 3), np.uint8); sheet[:] = BG
mask = np.zeros((H, W), np.uint8)
guide_layer = np.zeros((H, W), np.uint8)
svg_paths = {"paint": [], "canopy": [], "guides": []}


def contours(m, eps=0.6):
    cs, _ = cv2.findContours(m.astype(np.uint8), cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
    return [cv2.approxPolyDP(c_, eps, True) for c_ in cs if len(c_) > 4]


def path_d(cs, dy):
    out = []
    for c_ in cs:
        pts = c_[:, 0, :]
        out.append("M" + " L".join(f"{x},{y + dy}" for x, y in pts) + " Z")
    return " ".join(out)


for name, vw in views.items():
    y0, h = vw["y"], vw["h"]
    paint = vw["paint"] & ~vw["canopy"]
    region = sheet[y0:y0 + h]
    region[vw["paint"]] = (255, 255, 255)
    region[vw["canopy"] & vw["paint"]] = CANOPY
    mask[y0:y0 + h][paint] = 255
    svg_paths["paint"].append(path_d(contours(vw["paint"]), y0))
    if vw["canopy"].any():
        svg_paths["canopy"].append(path_d(contours(vw["canopy"] & vw["paint"]), y0))
    for g in vw["guides"].values():
        e = cv2.Canny(g.astype(np.uint8) * 255, 50, 150) > 0
        guide_layer[y0:y0 + h][e] = 255
        svg_paths["guides"].append(path_d(contours(g, 1.0), y0))

# composite guides into the PNG (1 px cyan) - artists hide/ignore them; the uploader removes this exact colour
sheet[guide_layer > 0] = GUIDE

img = Image.fromarray(sheet)
d = ImageDraw.Draw(img)
fb = ImageFont.truetype("/usr/share/fonts/opentype/inter/Inter-Bold.otf", 34)
fr = ImageFont.truetype("/usr/share/fonts/opentype/inter/Inter-Regular.otf", 22)
fs = ImageFont.truetype("/usr/share/fonts/opentype/inter/Inter-Regular.otf", 19)
d.text((30, 22), "SHARK livery template", font=fb, fill=(30, 34, 40))
d.text((30, 70), "Paint inside the white shapes. Keep the sheet size (2048 x %d px) and position; export PNG." % H, font=fr, fill=(50, 56, 64))
d.text((30, 100), "Pure white = base colour (configurable). Anything else is used exactly as drawn, except the key colours:", font=fr, fill=(50, 56, 64))
d.text((30, 130), "these become colour slots the customer picks from the foil palette. Cyan lines are guides: hide them.", font=fr, fill=(50, 56, 64))
x = 30
for k in KEYS:
    d.rectangle((x, 160, x + 34, 186), fill=k["hex"], outline=(40, 40, 40))
    d.text((x + 42, 162), k["hex"].upper(), font=fs, fill=(30, 34, 40))
    x += 160
for name, vw in views.items():
    x = W - 24 - d.textlength(vw["label"], font=fr) if name == "right" else 24
    d.text((x, vw["y"] + 12), vw["label"], font=fr, fill=(70, 78, 88))
img.save(f"{OUT}/template.png", optimize=True)
cv2.imwrite(f"{OUT}/mask.png", mask)

# SVG: layers that design tools understand
key_svg = "".join(
    f'<rect x="{30 + i * 160}" y="160" width="34" height="26" fill="{k["hex"]}" stroke="#282828"/>'
    f'<text x="{72 + i * 160}" y="180" font-size="19" font-family="Inter,Arial" fill="#1e2228">{k["hex"].upper()}</text>'
    for i, k in enumerate(KEYS))
labels = "".join(
    f'<text x="{W - 24 if n == "right" else 24}" y="{vw["y"] + 36}" text-anchor="{"end" if n == "right" else "start"}" font-size="22" font-family="Inter,Arial" fill="#464e58">{vw["label"]}</text>'
    for n, vw in views.items())
svg = f'''<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
<g id="background" inkscape:groupmode="layer" inkscape:label="background (outside aircraft)"><rect width="{W}" height="{H}" fill="rgb{BG}"/></g>
<g id="base" inkscape:groupmode="layer" inkscape:label="base - white = base colour"><path fill="#ffffff" fill-rule="evenodd" d="{" ".join(svg_paths["paint"])}"/></g>
<g id="artwork" inkscape:groupmode="layer" inkscape:label="ARTWORK - paint here"></g>
<g id="canopy" inkscape:groupmode="layer" inkscape:label="canopy (glass, not painted)"><path fill="rgb{CANOPY}" fill-rule="evenodd" d="{" ".join(svg_paths["canopy"])}"/></g>
<g id="guides" inkscape:groupmode="layer" inkscape:label="guides - hide before export"><path fill="none" stroke="rgb{GUIDE}" stroke-width="1" d="{" ".join(svg_paths["guides"])}"/></g>
<g id="legend" inkscape:groupmode="layer" inkscape:label="legend">
<text x="30" y="56" font-size="34" font-weight="700" font-family="Inter,Arial" fill="#1e2228">SHARK livery template</text>
<text x="30" y="92" font-size="22" font-family="Inter,Arial" fill="#323840">Paint inside the white shapes. Keep the sheet size ({W} x {H} px) and position; export PNG.</text>
<text x="30" y="122" font-size="22" font-family="Inter,Arial" fill="#323840">Pure white = base colour. Anything else is used as drawn, except the key colours, which become configurable slots.</text>
{key_svg}{labels}</g>
</svg>'''
open(f"{OUT}/template.svg", "w").write(svg)

json.dump({
    "width": W, "height": H,
    "side": {"y": Y_SIDE, "h": SIDE["h"], "bounds": SIDE["bounds"]},
    "right": {"y": Y_RIGHT, "h": SIDE["h"], "bounds": SIDE["bounds"], "mirror": True},
    "top": {"y": Y_TOP, "h": PLAN["h"], "bounds": PLAN["bounds"], "flip": True},
    "bottom": {"y": Y_BOT, "h": PLAN["h"], "bounds": PLAN["bounds"], "flip": False},
    "guide": "#%02x%02x%02x" % GUIDE, "background": "#%02x%02x%02x" % BG,
    "keys": KEYS,
}, open(f"{OUT}/sheet.json", "w"), indent=1)
print("template", W, H, {k: os.path.getsize(f"{OUT}/{k}") for k in os.listdir(OUT)})
