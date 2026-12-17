import json, os, cv2, numpy as np
S = json.load(open('web/assets/schemes.json')); P = {p['code']: p for p in json.load(open('web/assets/palette.json'))}
body = cv2.imread('build/out_side_model.png', 0)
can = cv2.imread('web/assets/canopy.png')[:, :, 2].astype(np.float32) / 255
os.makedirs('web/assets/thumbs', exist_ok=True)
def rgb(code):
    h = P[code]['hex'].lstrip('#'); return np.array([int(h[i:i+2], 16) for i in (4, 2, 0)], np.float32)
for s in S['schemes']:
    m = body > 0
    im = np.zeros(body.shape + (3,), np.float32); im[m] = rgb(S['base'])
    masks = []
    for f in s['side']:
        a = cv2.imread('web/assets/schemes/' + f, cv2.IMREAD_UNCHANGED).astype(np.float32) / 255
        a = a[..., [2, 1, 0, 3]]; masks += [a[..., k] for k in range(4)]
    for k, code in enumerate(s['presets'][0]):
        w = masks[k][..., None]; im = im * (1 - w) + rgb(code) * w
    im = im * (1 - can[..., None]) + np.array([70, 55, 45], np.float32) * can[..., None]
    a = np.dstack([im, m.astype(np.float32) * 255]).astype(np.uint8)[60:560, 120:1990]
    cv2.imwrite(f"web/assets/thumbs/{s['id']}.png", cv2.resize(a, (420, 112), interpolation=cv2.INTER_AREA))
