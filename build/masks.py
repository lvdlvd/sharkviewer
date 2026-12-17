"""Segment look-book drawings into per-slot coverage masks in model texture space.

For each scheme writes web/assets/schemes/<id>_side.png (+ _top.png when a top view exists),
RGBA = coverage of slots 1..4, and _side2.png / _top2.png for slots 5..8 when needed.
Also writes web/assets/canopy.png (side texture space, single channel in R).
"""
import json, sys
import numpy as np, cv2

from silhouette import load_bin, raster

SIDE = dict(bounds=(-70.0, 226.0, -26.0, 61.875), size=(2048, 608), axes=(0, 1))
TOP = dict(bounds=(-70.0, 226.0, -165.0, 165.0), size=(2048, 2283), axes=(0, 2))

REG = json.load(open("build/src/register.json"))
SPEC = json.load(open("build/schemes_spec.json"))
parts = load_bin("web/assets/shark.bin")
side_body = raster(parts, ["fuselage", "nose"], SIDE["axes"], SIDE["bounds"], SIDE["size"])
top_body = raster(parts, ["wingL", "wingR", "stabL", "stabR", "fuselage", "nose"], TOP["axes"], TOP["bounds"], TOP["size"])


def lab(rgb01):
    return cv2.cvtColor(rgb01.astype(np.float32), cv2.COLOR_RGB2Lab)


def hex2rgb(h):
    h = h.lstrip("#"); return np.array([int(h[i:i + 2], 16) for i in (0, 2, 4)]) / 255.0


def segment(img, body, slots, extras, opts):
    H, W = body.shape
    er = opts.get("erode", 9)
    lum0 = img @ np.array([0.299, 0.587, 0.114])
    drawn0 = cv2.morphologyEx((lum0 > 0.3).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    cnts, _ = cv2.findContours(drawn0, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    drawn = np.zeros_like(drawn0); cv2.drawContours(drawn, cnts, -1, 1, thickness=cv2.FILLED)
    K = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (er, er))
    M = (cv2.erode(body.astype(np.uint8), K) > 0) & (cv2.erode(drawn, K) > 0)
    lum = img @ np.array([0.299, 0.587, 0.114])
    r = opts.get("shade_r", 41)
    if r > 0:
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (r, r))
        Wl = cv2.dilate((lum * M).astype(np.float32), k)
        Wl = cv2.GaussianBlur(Wl, (0, 0), r / 3)
        Wl = np.clip(Wl, opts.get("shade_min", 0.6), 1.0)
        norm = np.clip(img / Wl[..., None], 0, 1)
    else:
        norm = img
    L = lab(norm)
    centres = [np.ones(3)] + [hex2rgb(s) for s in slots] + [hex2rgb(e) for e in extras]
    C = lab(np.array(centres)[None])[0]
    d2 = ((L[:, :, None, :] - C[None, None]) ** 2)
    d2[..., 0] *= opts.get("l_weight", 1.0)
    d2 = d2.sum(-1)
    sig = opts.get("sigma", 9.0)
    w = np.exp(-(d2 - d2.min(-1, keepdims=True)) / (2 * sig * sig))
    w /= w.sum(-1, keepdims=True)
    out = []
    op = opts.get("open", 3)
    for i in range(len(slots)):
        m = (w[..., 1 + i] * M).astype(np.float32)
        if op:
            b = (m > 0.5).astype(np.uint8)
            b = cv2.morphologyEx(b, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (op, op)))
            gate = cv2.dilate(b, np.ones((3, 3), np.uint8)).astype(np.float32)
            m = m * gate
        # drop specks
        b = (m > 0.5).astype(np.uint8)
        n, lab_, st, _ = cv2.connectedComponentsWithStats(b)
        small = np.isin(lab_, [k for k in range(1, n) if st[k, cv2.CC_STAT_AREA] < opts.get("min_area", 50)])
        small = cv2.dilate(small.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        m[small] = 0
        out.append(m)
    return out, norm


def template_lines(view, conf):
    """Thin dark lines present in (nearly) every drawing = panel lines of the base artwork."""
    acc = None; n = 0
    for sp in {v["source"] for v in SPEC.values()}:
        if view not in REG[sp]:
            continue
        img = cv2.imread(f"build/src/{sp}.png")[:, :, ::-1].astype(np.float32) / 255
        w = cv2.warpAffine(img, np.array(REG[sp][view], np.float32), conf["size"], flags=cv2.INTER_LINEAR)
        lum = (w @ np.array([0.299, 0.587, 0.114])).astype(np.float32)
        bh = cv2.morphologyEx(lum, cv2.MORPH_BLACKHAT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
        hit = (bh > 0.05).astype(np.int32)
        acc = hit if acc is None else acc + hit; n += 1
    m = (acc >= max(2, n - 1)).astype(np.uint8)
    return cv2.dilate(m, np.ones((3, 3), np.uint8))


def blank(boxes, masks, size):
    W, H = size
    for (x0, y0, x1, y1) in boxes:
        for m in masks:
            m[int(y0 * H):int(y1 * H), int(x0 * W):int(x1 * W)] = 0


def save(masks, path):
    n = len(masks)
    chunks = [masks[i:i + 4] for i in range(0, n, 4)]
    files = []
    for ci, ch in enumerate(chunks):
        H, W = ch[0].shape
        rgba = np.zeros((H, W, 4), np.uint8)
        for k, m in enumerate(ch):
            rgba[..., k] = np.clip(m * 255 + 0.5, 0, 255).astype(np.uint8)
        p = path + ("" if ci == 0 else str(ci + 1)) + ".png"
        cv2.imwrite(p, rgba[..., [2, 1, 0, 3]])
        files.append(p.split("/")[-1])
    return files


def preview(masks, slots, body, path):
    H, W = body.shape
    im = np.ones((H, W, 3)) * body[..., None] * 0.93
    for m, s in zip(masks, slots):
        im = im * (1 - m[..., None]) + hex2rgb(s)[None, None] * m[..., None]
    cv2.imwrite(path, (im[..., ::-1] * 255).astype(np.uint8))


def canopy():
    img = cv2.imread("build/src/v01.png")[:, :, ::-1].astype(np.float32) / 255
    w = cv2.warpAffine(img, np.array(REG["v01"]["side"], np.float32), SIDE["size"], flags=cv2.INTER_LINEAR)
    H, W = side_body.shape
    blue = (w[..., 2] - w[..., 0] > 0.035) & side_body
    yy = np.arange(H)[:, None] / H; xx = np.arange(W)[None] / W
    blue &= (yy < 0.68) & (xx > 0.22) & (xx < 0.58)
    b = blue.astype(np.uint8)
    b = cv2.morphologyEx(b, cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
    n, lab_, st, _ = cv2.connectedComponentsWithStats(b)
    k = 1 + np.argmax(st[1:, cv2.CC_STAT_AREA])
    comp = (lab_ == k).astype(np.uint8)
    cnt, _ = cv2.findContours(comp, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    hull = cv2.convexHull(cnt[0])
    m = np.zeros((H, W), np.uint8); cv2.fillPoly(m, [hull], 255)
    # canopy reaches the top silhouette: extend upward inside the body
    cols = np.nonzero(m.any(0))[0]
    for x in cols:
        ys = np.nonzero(m[:, x])[0]
        m[:ys.max() + 1, x] = np.where(side_body[:ys.max() + 1, x], 255, 0)
    m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    m = cv2.GaussianBlur(m, (0, 0), 1.2)
    rgba = np.zeros((H, W, 4), np.uint8); rgba[..., 0] = m; rgba[..., 3] = 255
    cv2.imwrite("web/assets/canopy.png", rgba[..., [2, 1, 0, 3]])
    return m


if __name__ == "__main__":
    import os
    os.makedirs("web/assets/schemes", exist_ok=True)
    os.makedirs("build/preview", exist_ok=True)
    can = canopy() > 128
    LINES = {"side": template_lines("side", SIDE), "top": template_lines("top", TOP)}
    cv2.imwrite("build/preview/lines_side.png", LINES["side"] * 255)
    only = sys.argv[1:]
    meta = {}
    for sid, sp in SPEC.items():
        if only and sid not in only:
            continue
        img = cv2.imread(f"build/src/{sp['source']}.png")[:, :, ::-1].astype(np.float32) / 255
        slots = [s["match"] for s in sp["slots"]]
        rec = {}
        for view, conf, body in (("side", SIDE, side_body), ("top", TOP, top_body)):
            if view not in REG[sp["source"]]:
                continue
            w = cv2.warpAffine(img, np.array(REG[sp["source"]][view], np.float32), conf["size"], flags=cv2.INTER_LINEAR)
            w8 = (np.clip(w, 0, 1) * 255).astype(np.uint8)
            w = cv2.inpaint(w8, LINES[view], 3, cv2.INPAINT_TELEA).astype(np.float32) / 255
            opts = dict(sp.get("opts", {})); opts.update(sp.get(view + "_opts", {}))
            masks, norm = segment(w, body, slots, sp.get("extras", []), opts)
            if view == "side":
                for m in masks:
                    m[can] = 0
            blank(sp.get(view + "_blank", []), masks, conf["size"])
            rec[view] = save(masks, f"web/assets/schemes/{sid}_{view}")
            preview(masks, slots, body, f"build/preview/{sid}_{view}.png")
            cv2.imwrite(f"build/preview/{sid}_{view}_src.png", (w[..., ::-1] * 255).astype(np.uint8))
        meta[sid] = rec
        print(sid, rec)
    json.dump(meta, open("build/masks_meta.json", "w"), indent=1)
