"""Pull scheme drawings, sample swatches and palette strips out of the look-book PDF into build/src/."""
import json, os, sys
import pymupdf as fitz
pdf = sys.argv[1]
os.makedirs("build/src", exist_ok=True)
d = fitz.open(pdf)
names = {3: "v01", 4: "v02", 5: "v03", 6: "v04", 7: "v05", 10: "mozaic", 11: "net", 12: "flame"}
def save(xref, path):
    pix = fitz.Pixmap(d, xref)
    if pix.alpha or pix.n > 3:
        pix = fitz.Pixmap(fitz.csRGB, pix)
    pix.save(path)
for pi, n in names.items():
    for info in d[pi].get_image_info(xrefs=True):
        x0, y0, x1, y1 = info["bbox"]
        if x0 < 100 and y1 - y0 > 400:
            save(info["xref"], f"build/src/{n}.png")
for k, info in enumerate(sorted(d[8].get_image_info(xrefs=True), key=lambda i: i["bbox"][0])):
    save(info["xref"], f"build/src/palette_{k}.png")
print("extracted to build/src")
