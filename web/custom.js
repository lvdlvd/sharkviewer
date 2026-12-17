// Turn an artist's painted template sheet into textures that drape over the model.
//
// For each projection (side / top / bottom) we produce, in texture space:
//   art  : RGBA8 sRGB artwork as drawn (key colours and base white "unmixed" away)
//   k0   : weights for [base(white), key1, key2, key3]
//   k1   : weights for [key4, key5, key6, -]
// The shader composites  colour = art * (1 - sum(w)) + sum(w_i * slot_i).
import * as THREE from './vendor/three.module.js';

let SHEET = null, MASK = null;

export async function loadSheet() {
  if (SHEET) return SHEET;
  SHEET = await (await fetch('assets/template/sheet.json')).json();
  const img = await loadImage('assets/template/mask.png');
  const c = canvas(SHEET.width, SHEET.height); const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, SHEET.width, SHEET.height).data;
  MASK = new Uint8Array(SHEET.width * SHEET.height);
  for (let i = 0; i < MASK.length; i++) MASK[i] = d[i * 4] > 127 ? 1 : 0;
  return SHEET;
}

function canvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
function loadImage(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('could not read image')); i.src = src; });
}
const hexRGB = (h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16));

// ---- main entry: src is a URL or Blob ----
export async function processDesign(src) {
  const S = await loadSheet();
  const url = src instanceof Blob ? URL.createObjectURL(src) : src;
  const img = await loadImage(url);
  const ar = img.naturalHeight / img.naturalWidth, want = S.height / S.width;
  if (Math.abs(ar - want) / want > 0.01) {
    throw new Error(`The image is ${img.naturalWidth}×${img.naturalHeight}; the template is ${S.width}×${S.height}. Paint on the template without cropping or resizing the canvas.`);
  }
  const c = canvas(S.width, S.height), g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, S.width, S.height);       // transparent areas = base white
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, S.width, S.height);
  const px = g.getImageData(0, 0, S.width, S.height).data;

  // thumbnail: left side panel
  const th = canvas(420, Math.round(420 * S.side.h / S.width));
  th.getContext('2d').drawImage(c, 0, S.side.y, S.width, S.side.h, 0, 0, th.width, th.height);
  const thumb = th.toDataURL('image/png');
  if (src instanceof Blob) URL.revokeObjectURL(url);

  const keys = [[255, 255, 255], ...S.keys.map((k) => hexRGB(k.hex))];
  const guide = hexRGB(S.guide);
  const views = {
    side: buildView(px, S, S.side, 1, keys, guide),
    right: buildView(px, S, S.right, 1, keys, guide),
    top: buildView(px, S, S.top, 2, keys, guide),
    bottom: buildView(px, S, S.bottom, 2, keys, guide),
  };
  // which keys are actually used (by area across views)
  const hasRight = views.right.painted > 300;   // blank right panel -> mirror the left side
  const used = S.keys.map((_, i) => views.side.area[i + 1] + views.top.area[i + 1] + views.bottom.area[i + 1] + (hasRight ? views.right.area[i + 1] : 0) > 400);
  const tex = {};
  for (const [name, v] of Object.entries(views)) tex[name] = v.textures;
  if (!hasRight) tex.right = null;
  return { tex, used, thumb, keys: S.keys };
}

// Resample one projection into texture space (row 0 = low Y / low Z), classify, unmix, pad.
function buildView(px, S, view, step, keys, guide) {
  const W = S.width / step | 0, H = Math.round(view.h / step);
  const N = W * H, K = keys.length;
  const rgb = new Float32Array(N * 3), inside = new Uint8Array(N);
  for (let j = 0; j < H; j++) {
    // texture row j -> sheet row (side & bottom: image row 0 = top of texture => flip; top view stored already flipped)
    const tr = view.flip ? j : H - 1 - j;
    for (let i = 0; i < W; i++) {
      let r = 0, gg = 0, b = 0, m = 0, n = 0;
      for (let dy = 0; dy < step; dy++) for (let dx = 0; dx < step; dx++) {
        const sx = view.mirror ? S.width - 1 - (i * step + dx) : i * step + dx, sy = view.y + Math.min(view.h - 1, tr * step + dy);
        const o = sy * S.width + sx, q = o * 4;
        let R = px[q], G = px[q + 1], B = px[q + 2];
        if (Math.abs(R - guide[0]) + Math.abs(G - guide[1]) + Math.abs(B - guide[2]) < 24) continue; // guide line
        r += R; gg += G; b += B; m += MASK[o]; n++;
      }
      const p = j * W + i;
      if (n) { rgb[p * 3] = r / n; rgb[p * 3 + 1] = gg / n; rgb[p * 3 + 2] = b / n; inside[p] = m * 2 >= n ? 1 : 0; }
      else { rgb[p * 3] = -1; inside[p] = 1; } // pure guide pixel: fill later
    }
  }
  // fill guide holes from the left / below neighbour
  for (let p = 0; p < N; p++) if (rgb[p * 3] < 0) {
    const q = p % W ? p - 1 : (p >= W ? p - W : p + 1);
    rgb[p * 3] = Math.max(0, rgb[q * 3]); rgb[p * 3 + 1] = rgb[q * 3 + 1]; rgb[p * 3 + 2] = rgb[q * 3 + 2];
  }

  // classify: core[p] = key index if colour is (almost) exactly a key, else -1
  const CORE = [22, 40, 40, 40, 40, 40, 40]; // white is stricter: off-whites stay artwork
  const core = new Int8Array(N).fill(-1);
  const d2 = (p, k) => { const a = rgb[p * 3] - keys[k][0], b = rgb[p * 3 + 1] - keys[k][1], c = rgb[p * 3 + 2] - keys[k][2]; return a * a + b * b + c * c; };
  for (let p = 0; p < N; p++) {
    if (!inside[p]) continue;
    for (let k = 0; k < K; k++) if (d2(p, k) < CORE[k] * CORE[k]) { core[p] = k; break; }
  }
  const w = new Float32Array(N * 8);
  const art = new Uint8Array(N * 4);
  for (let p = 0; p < N; p++) { art[p * 4] = rgb[p * 3]; art[p * 4 + 1] = rgb[p * 3 + 1]; art[p * 4 + 2] = rgb[p * 3 + 2]; art[p * 4 + 3] = 255; if (core[p] >= 0) w[p * 8 + core[p]] = 1; }

  // unmix anti-aliased fringes: p = a*Key + (1-a)*Other, with Other taken from a clean neighbour
  const R = 2;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (!inside[p] || core[p] >= 0) continue;
    // nearest key core within R
    let kBest = -1, kd = 1e9;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const q = yy * W + xx, k = core[q]; if (k < 0) continue;
      const dd = dx * dx + dy * dy; if (dd < kd) { kd = dd; kBest = k; }
    }
    if (kBest < 0) continue;
    // "other" = neighbour farthest from that key colour (pure artwork or another key)
    let o = -1, od = -1;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const q = yy * W + xx; if (!inside[q] || core[q] === kBest) continue;
      const dd = d2(q, kBest); if (dd > od) { od = dd; o = q; }
    }
    const Kc = keys[kBest];
    if (o < 0) { w[p * 8 + kBest] = 1; continue; }
    const O = [rgb[o * 3], rgb[o * 3 + 1], rgb[o * 3 + 2]];
    const e = [Kc[0] - O[0], Kc[1] - O[1], Kc[2] - O[2]], ee = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
    if (ee < 900) continue;
    const a = Math.min(1, Math.max(0, ((rgb[p * 3] - O[0]) * e[0] + (rgb[p * 3 + 1] - O[1]) * e[1] + (rgb[p * 3 + 2] - O[2]) * e[2]) / ee));
    if (a < 0.03) continue;
    w[p * 8 + kBest] = a;
    if (core[o] >= 0) { w[p * 8 + core[o]] += 1 - a; }
    else { art[p * 4] = O[0]; art[p * 4 + 1] = O[1]; art[p * 4 + 2] = O[2]; }
  }

  // pad outward so bilinear/mipmap sampling at silhouette edges never sees the grey background
  padOutward(art, w, inside, W, H, 10);

  const area = new Array(K).fill(0); let painted = 0;
  for (let p = 0; p < N; p++) if (inside[p]) { for (let k = 0; k < K; k++) area[k] += w[p * 8 + k] > 0.5 ? 1 : 0; if (w[p * 8] < 0.5) painted++; }

  const k0 = new Uint8Array(N * 4), k1 = new Uint8Array(N * 4);
  for (let p = 0; p < N; p++) {
    for (let c = 0; c < 4; c++) { k0[p * 4 + c] = Math.round(Math.min(1, w[p * 8 + c]) * 255); k1[p * 4 + c] = Math.round(Math.min(1, w[p * 8 + 4 + c]) * 255); }
  }
  const mk = (data, srgb) => {
    const t = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true; t.anisotropy = 8; t.needsUpdate = true; return t;
  };
  return { textures: [mk(art, true), mk(k0, false), mk(k1, false)], area, painted };
}

function padOutward(art, w, inside, W, H, passes) {
  let filled = Uint8Array.from(inside);
  for (let it = 0; it < passes; it++) {
    const next = Uint8Array.from(filled);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x; if (filled[p]) continue;
      const nb = [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1];
      for (const q of nb) if (q >= 0 && filled[q]) {
        for (let c = 0; c < 3; c++) art[p * 4 + c] = art[q * 4 + c];
        for (let c = 0; c < 8; c++) w[p * 8 + c] = w[q * 8 + c];
        next[p] = 1; break;
      }
    }
    filled = next;
  }
}
