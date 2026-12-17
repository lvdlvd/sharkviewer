"""Fit each look-book drawing (side + top view) onto the model's texture spaces.

Writes build/src/register.json with 2x3 affine matrices mapping drawing px -> texture px.
"""
import json, sys
import numpy as np, cv2
from silhouette import load_bin, raster

SIDE = dict(bounds=(-70.0, 226.0, -26.0, 61.875), size=(2048, 608), axes=(0, 1))
TOP = dict(bounds=(-70.0, 226.0, -165.0, 165.0), size=(2048, 2283), axes=(0, 2))
# top texture: image x = model X, image y = (165 - Z) / 330 * H  (raster flips b axis)

parts = load_bin("web/assets/shark.bin")
body = ["fuselage", "nose", "wingL", "wingR", "stabL", "stabR", "prop"]
side_m = raster(parts, body, SIDE["axes"], SIDE["bounds"], SIDE["size"])
top_m = raster(parts, body, TOP["axes"], TOP["bounds"], TOP["size"])
cv2.imwrite("build/out_side_model.png", side_m.astype(np.uint8) * 255)
cv2.imwrite("build/out_top_model.png", top_m.astype(np.uint8) * 255)


def components(img):
    g = img.astype(np.int32).sum(2)
    m = (g > 90).astype(np.uint8)
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(m)
    order = np.argsort(-stats[1:, cv2.CC_STAT_AREA]) + 1
    return [(lab == k) for k in order[:2]], [stats[k] for k in order[:2]]


def iou(dmask, M, model):
    w = cv2.warpAffine(dmask.astype(np.uint8), M, (model.shape[1], model.shape[0]), flags=cv2.INTER_NEAREST) > 0
    inter = (w & model).sum(); uni = (w | model).sum()
    return inter / max(uni, 1)


def refine(dmask, model, M0, rot=False):
    # params: log-scale, angle, tx, ty around current estimate (coordinate search)
    def build(p):
        s, a, tx, ty = p
        c, si = np.cos(a), np.sin(a)
        return np.array([[s * c, -s * si, tx], [s * si, s * c, ty]], np.float32)
    s0 = np.sqrt(abs(np.linalg.det(M0[:, :2]))); a0 = np.arctan2(M0[1, 0], M0[0, 0])
    p = [s0, a0, M0[0, 2], M0[1, 2]]
    best = iou(dmask, build(p), model)
    steps = [s0 * 0.02, 0.02, 8.0, 8.0]
    for it in range(40):
        improved = False
        for k in range(4):
            if k == 1 and not rot:
                continue
            for d in (+1, -1):
                q = list(p); q[k] += d * steps[k]
                v = iou(dmask, build(q), model)
                if v > best:
                    best, p, improved = v, q, True
        if not improved:
            steps = [x * 0.5 for x in steps]
            if steps[2] < 0.3:
                break
    return build(p), best


out = {}
for name in sys.argv[1:]:
    img = cv2.imread(f"build/src/{name}.png")[:, :, ::-1]
    masks, stats = components(img)
    # side view = component with widest bbox whose top is highest; top view is lower right
    side_i = int(np.argmin([s[cv2.CC_STAT_TOP] for s in stats]))
    sm, ss = masks[side_i], stats[side_i]
    # init from bbox: drawing x-extent <-> model x-extent (spinner tip -> tail)
    ys, xs = np.nonzero(side_m)
    mx0, mx1, my0 = xs.min(), xs.max(), ys.min()
    x0, x1, y0 = ss[0], ss[0] + ss[2], ss[1]
    s = (mx1 - mx0) / (x1 - x0)
    M0 = np.array([[s, 0, mx0 - s * x0], [0, s, my0 - s * y0]], np.float32)
    Ms, sc = refine(sm, side_m, M0)
    rec = {"side": Ms.tolist(), "side_iou": round(float(sc), 4)}
    if len(masks) > 1 and name.startswith("v"):
        tm, ts = masks[1 - side_i], stats[1 - side_i]
        # the top view is drawn rotated; estimate orientation with PCA of its mask (long axis = wingspan)
        yy, xx = np.nonzero(tm)
        pts = np.stack([xx, yy], 1).astype(np.float64); c = pts.mean(0)
        best = None
        tys, txs = np.nonzero(top_m); tc = np.array([txs.mean(), tys.mean()])
        for ang in np.radians(np.arange(-180, 180, 5)):
            for sc0 in [1.0]:
                # scale: same drawing scale as the side view (same artwork) times ratio of px sizes (equal axes)
                s = np.sqrt(top_m.sum() / tm.sum())
                cA, sA = np.cos(ang), np.sin(ang)
                R = np.array([[s * cA, -s * sA], [s * sA, s * cA]])
                t = tc - R @ c
                M = np.hstack([R, t[:, None]]).astype(np.float32)
                v = iou(tm, M, top_m)
                if best is None or v > best[0]:
                    best = (v, M)
        Mt, tsc = refine(tm, top_m, best[1], rot=True)
        rec["top"] = Mt.tolist(); rec["top_iou"] = round(float(tsc), 4)
    out[name] = rec
    print(name, {k: v for k, v in rec.items() if "iou" in k})
json.dump(out, open("build/src/register.json", "w"), indent=1)
