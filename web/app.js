import * as THREE from './vendor/three.module.js';
import { OrbitControls } from './vendor/OrbitControls.js';
import { RoomEnvironment } from './vendor/RoomEnvironment.js';
import { toCreasedNormals } from './vendor/BufferGeometryUtils.js';
import { processDesign, loadSheet } from './custom.js';

// ---- texture spaces (must match build/masks.py and build/template.py) ----
const SIDE = { x0: -70, w: 296, y0: -26, h: 87.875, cx: 128, cy: 7 };   // side projection X/Y
const TOP = { x0: -70, w: 296, z0: -165, d: 330 };                      // plan projection X/Z
const MAX_SLOTS = 8;
const CENTER = new THREE.Vector3(78, 4, 0);

const $ = (s) => document.querySelector(s);
const state = { scheme: 'v01', slots: [], base: 'IP 5701', reg: '', regColor: 'IP 5795' };
let DATA, PAL, BYCODE, CONFIG = { uploads: false, designs: false }, renderer, scene, camera, controls, material, regCanvas, regTex;
const customs = new Map();            // id -> custom scheme ('local' or 'd:<id>')
let serverDesigns = [];
let pendingFile = null;               // unsaved upload
const texCache = new Map();
const blankTex = new THREE.DataTexture(new Uint8Array(4), 1, 1); blankTex.needsUpdate = true;

// ---------- helpers ----------
const codeKey = (c) => c.replace(/^IP\s*/, '');
const keyCode = (k) => 'IP ' + k;
const hexToLinear = (hex) => new THREE.Color(hex).convertSRGBToLinear();
function luminance(hex) { const c = new THREE.Color(hex); return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b; }
function finishParams(f) {
  switch (f) {
    case 'matt': return [0.78, 0.0, 0.0];
    case 'metallic': return [0.32, 0.55, 0.0];
    case 'sparkle': return [0.3, 0.6, 1.0];
    default: return [0.32, 0.0, 0.0];
  }
}
function toast(msg, ms = 2800) { const t = $('#toast'); t.textContent = msg; clearTimeout(toast.t); toast.t = setTimeout(() => (t.textContent = ''), ms); }
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- URL state ----------
async function readURL() {
  const q = new URLSearchParams(location.search);
  let sid = q.get('s') || 'v01';
  if (sid.startsWith('d:')) {
    try { await loadServerDesign(sid.slice(2)); } catch (e) { toast('Could not load that design: ' + e.message, 5000); sid = 'v01'; }
  }
  if (!schemeById(sid)) sid = 'v01';
  applyScheme(sid, 0);
  if (q.get('c')) q.get('c').split('.').forEach((k, i) => { if (BYCODE[keyCode(k)] && i < state.slots.length) state.slots[i] = keyCode(k); });
  if (q.get('b') && BYCODE[keyCode(q.get('b'))]) state.base = keyCode(q.get('b'));
  if (q.get('r') !== null) state.reg = q.get('r').toUpperCase().slice(0, 10);
  if (q.get('rc') && BYCODE[keyCode(q.get('rc'))]) state.regColor = keyCode(q.get('rc'));
  return q.get('v');
}
function writeURL() {
  const q = new URLSearchParams();
  q.set('s', state.scheme);
  if (state.slots.length) q.set('c', state.slots.map(codeKey).join('.'));
  q.set('b', codeKey(state.base));
  if (state.reg) { q.set('r', state.reg); q.set('rc', codeKey(state.regColor)); }
  const sph = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
  q.set('v', [THREE.MathUtils.radToDeg(sph.theta).toFixed(0), THREE.MathUtils.radToDeg(sph.phi).toFixed(0), sph.radius.toFixed(0)].join(','));
  history.replaceState(null, '', '?' + q.toString().replace(/%2C/g, ',').replace(/%3A/g, ':'));
}

// ---------- loading ----------
async function loadMesh() {
  const buf = await (await fetch('assets/shark.bin')).arrayBuffer();
  const hl = new DataView(buf).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
  let off = 4 + hl;
  const parts = {};
  for (const p of head.parts) {
    const pos = new Float32Array(buf, off, p.vertices * 3); off += p.vertices * 12;
    const idx = new Uint32Array(buf, off, p.indices); off += p.indices * 4;
    let g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g = toCreasedNormals(g, THREE.MathUtils.degToRad(35));
    parts[p.name] = g;
  }
  return parts;
}
function tex(name) {
  if (!name) return Promise.resolve(blankTex);
  if (texCache.has(name)) return texCache.get(name);
  const p = new Promise((res, rej) => new THREE.TextureLoader().load('assets/schemes/' + name, (t) => {
    t.colorSpace = THREE.NoColorSpace; t.anisotropy = 8; res(t);
  }, undefined, rej));
  texCache.set(name, p);
  return p;
}

// ---------- material ----------
// uMode 0: look-book masks (slots over base). uMode 1: custom artwork (art * leftover + keyed slots).
function makeMaterial(kind, shared) {
  const m = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.32, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.06, side: THREE.DoubleSide });
  const sideUV = `vec2((vObjPos.x - ${SIDE.x0.toFixed(3)}) / ${SIDE.w.toFixed(3)}, (vObjPos.y - ${SIDE.y0.toFixed(3)}) / ${SIDE.h.toFixed(3)})`;
  const planUV = `vec2((vObjPos.x - ${TOP.x0.toFixed(3)}) / ${TOP.w.toFixed(3)}, (vObjPos.z - ${TOP.z0.toFixed(3)}) / ${TOP.d.toFixed(3)})`;
  const regCx = ((SIDE.cx - SIDE.x0) / SIDE.w).toFixed(5);
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, shared);
    sh.uniforms.uKind = { value: kind };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vObjPos; varying vec3 vObjN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObjPos = position; vObjN = normal;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vObjPos; varying vec3 vObjN;
uniform int uKind; uniform int uMode; uniform float uHasTop; uniform int uSlotCount;
uniform sampler2D uSide0, uSide1, uTop0, uTop1, uBot0, uBot1, uRight0, uRight1, uArtS, uArtT, uArtB, uArtR, uCanopy, uReg;
uniform float uHasRight;
uniform vec3 uSlot[${MAX_SLOTS}]; uniform vec3 uSlotMat[${MAX_SLOTS}];
uniform vec3 uBase; uniform vec3 uBaseMat; uniform vec3 uRegColor; uniform vec3 uRegMat;
float hash3(vec3 p){ p = fract(p*0.3183099+.1); p *= 17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
// custom artwork: weights k0 = [base, key1..3], k1 = [key4..6, -]
void artComp(sampler2D art, sampler2D k0, sampler2D k1, vec2 uv, out vec3 col, out vec3 mat) {
  vec4 a = texture2D(k0, uv), b = texture2D(k1, uv);
  float s = a.r + a.g + a.b + a.a + b.r + b.g + b.b;
  float f = max(0.0, 1.0 - s), nrm = s > 1.0 ? 1.0 / s : 1.0;
  col = texture2D(art, uv).rgb * f + (a.r*uBase + a.g*uSlot[0] + a.b*uSlot[1] + a.a*uSlot[2] + b.r*uSlot[3] + b.g*uSlot[4] + b.b*uSlot[5]) * nrm;
  mat = vec3(0.32, 0.0, 0.0) * f + (a.r*uBaseMat + a.g*uSlotMat[0] + a.b*uSlotMat[1] + a.a*uSlotMat[2] + b.r*uSlotMat[3] + b.g*uSlotMat[4] + b.b*uSlotMat[5]) * nrm;
}`)
      .replace('#include <map_fragment>', `
vec3 N = normalize(vObjN);
vec3 col = uBase; vec3 mat = uBaseMat; float glass = 0.0;
if (uKind == 0) glass = texture2D(uCanopy, ${sideUV}).r;
if (uMode == 1) {
  vec3 c1, m1, c2, m2, c3, m3;
  if (uKind == 1) {
    vec2 uv = ${planUV};
    artComp(uArtT, uTop0, uTop1, uv, c1, m1); artComp(uArtB, uBot0, uBot1, uv, c2, m2);
    float wt = smoothstep(-0.15, 0.15, N.y);
    col = mix(c2, c1, wt); mat = mix(m2, m1, wt);
  } else {
    float ws = pow(abs(N.z), 4.0), wt = pow(max(N.y, 0.0), 4.0), wb = pow(max(-N.y, 0.0), 4.0);
    if (uKind == 2) { wt = 0.0; wb = 0.0; ws = 1.0; }
    float sum = ws + wt + wb + 1e-5; ws /= sum; wt /= sum; wb /= sum;
    col = vec3(0.0); mat = vec3(0.0);
    if (ws > 0.002) {
      if (vObjPos.z < 0.0 && uHasRight > 0.5) artComp(uArtR, uRight0, uRight1, ${sideUV}, c1, m1); else artComp(uArtS, uSide0, uSide1, ${sideUV}, c1, m1);
      col += c1 * ws; mat += m1 * ws;
    }
    if (wt > 0.002) { artComp(uArtT, uTop0, uTop1, ${planUV}, c2, m2); col += c2 * wt; mat += m2 * wt; }
    if (wb > 0.002) { artComp(uArtB, uBot0, uBot1, ${planUV}, c3, m3); col += c3 * wb; mat += m3 * wb; }
  }
} else {
  vec4 ma = vec4(0.0), mb = vec4(0.0);
  if (uKind == 0 || uKind == 2) {
    float ws = smoothstep(0.03, 0.28, abs(N.z));
    vec2 uv = ${sideUV};
    ma = texture2D(uSide0, uv) * ws; mb = texture2D(uSide1, uv) * ws;
  } else if (uKind == 1 && uHasTop > 0.5) {
    vec2 uv = ${planUV};
    float wt = smoothstep(-0.05, 0.25, N.y);
    ma = texture2D(uTop0, uv) * wt; mb = texture2D(uTop1, uv) * wt;
  }
  float wsl[8]; wsl[0]=ma.r; wsl[1]=ma.g; wsl[2]=ma.b; wsl[3]=ma.a; wsl[4]=mb.r; wsl[5]=mb.g; wsl[6]=mb.b; wsl[7]=mb.a;
  for (int i = 0; i < ${MAX_SLOTS}; i++) {
    if (i >= uSlotCount) break;
    col = mix(col, uSlot[i], wsl[i]); mat = mix(mat, uSlotMat[i], wsl[i]);
  }
}
if (uKind == 2 && length(vObjPos.yz) > 6.4) { col = vec3(0.025); mat = vec3(0.45, 0.0, 0.0); }
if (uKind == 0) {
  vec2 ru = ${sideUV};
  if (vObjPos.z < 0.0) ru.x = 2.0 * ${regCx} - ru.x;
  float ra = texture2D(uReg, ru).a * smoothstep(0.35, 0.6, abs(N.z));
  col = mix(col, uRegColor, ra); mat = mix(mat, uRegMat, ra);
}
diffuseColor.rgb = col;
float pRough = mat.x, pMetal = mat.y, pSpark = mat.z, pGlass = glass;
`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = pRough;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = pMetal;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
{ float sp = pSpark * step(0.93, hash3(floor(vObjPos * 22.0))); diffuseColor.rgb *= 1.0 + sp * 0.9; }
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.035, 0.05, 0.065), pGlass);
roughnessFactor = mix(roughnessFactor, 0.04, pGlass); metalnessFactor = mix(metalnessFactor, 0.0, pGlass);`);
  };
  m.customProgramCacheKey = () => 'shark3-' + kind;
  return m;
}

function buildRegCanvas() {
  regCanvas = document.createElement('canvas');
  regCanvas.width = 2048; regCanvas.height = 608;
  regTex = new THREE.CanvasTexture(regCanvas);
  regTex.colorSpace = THREE.NoColorSpace; regTex.anisotropy = 8;
}
function drawReg() {
  const c = regCanvas.getContext('2d');
  c.clearRect(0, 0, regCanvas.width, regCanvas.height);
  if (state.reg) {
    const px = regCanvas.width / SIDE.w;
    const x = (SIDE.cx - SIDE.x0) * px, y = (SIDE.y0 + SIDE.h - SIDE.cy) * px;
    let size = 7.5 * px;
    const font = (s) => `700 ${s}px "Arial Narrow", Arial, Helvetica, sans-serif`;
    c.font = font(size);
    const maxW = 56 * px, w = c.measureText(state.reg).width;
    if (w > maxW) { size *= maxW / w; c.font = font(size); }
    c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillStyle = '#000';
    c.fillText(state.reg, x, y);
  }
  regTex.needsUpdate = true;
}

// ---------- scene ----------
async function init() {
  [DATA, PAL] = await Promise.all([fetch('assets/schemes.json').then((r) => r.json()), fetch('assets/palette.json').then((r) => r.json())]);
  BYCODE = Object.fromEntries(PAL.map((p) => [p.code, p]));
  state.base = DATA.base;
  try { CONFIG = await (await fetch('api/config')).json(); } catch { /* static hosting */ }

  const canvas = $('#view');
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.0;
  scene = new THREE.Scene();
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
  const sun = new THREE.DirectionalLight(0xffffff, 1.4); sun.position.set(-120, 300, 180); scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xbfc6cf, 0.35));

  camera = new THREE.PerspectiveCamera(28, 1, 1, 5000);
  controls = new OrbitControls(camera, canvas);
  controls.target.copy(CENTER); controls.enableDamping = true; controls.minDistance = 150; controls.maxDistance = 1800;
  controls.addEventListener('end', writeURL);

  const sc = document.createElement('canvas'); sc.width = sc.height = 256;
  const g = sc.getContext('2d'); const gr = g.createRadialGradient(128, 128, 10, 128, 128, 128);
  gr.addColorStop(0, 'rgba(20,30,40,0.28)'); gr.addColorStop(1, 'rgba(20,30,40,0)'); g.fillStyle = gr; g.fillRect(0, 0, 256, 256);
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(420, 360), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(sc), transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2; shadow.position.set(CENTER.x, -62, 0); scene.add(shadow);

  buildRegCanvas();
  const canopyTex = await new THREE.TextureLoader().loadAsync('assets/canopy.png');
  canopyTex.colorSpace = THREE.NoColorSpace;
  const T = () => ({ value: blankTex });
  const shared = {
    uSide0: T(), uSide1: T(), uTop0: T(), uTop1: T(), uBot0: T(), uBot1: T(), uRight0: T(), uRight1: T(), uArtS: T(), uArtT: T(), uArtB: T(), uArtR: T(), uHasRight: { value: 0 },
    uCanopy: { value: canopyTex }, uReg: { value: regTex }, uHasTop: { value: 0 }, uSlotCount: { value: 0 }, uMode: { value: 0 },
    uSlot: { value: Array.from({ length: MAX_SLOTS }, () => new THREE.Color()) },
    uSlotMat: { value: Array.from({ length: MAX_SLOTS }, () => new THREE.Vector3(0.3, 0, 0)) },
    uBase: { value: new THREE.Color() }, uBaseMat: { value: new THREE.Vector3() },
    uRegColor: { value: new THREE.Color() }, uRegMat: { value: new THREE.Vector3() },
  };
  material = { shared, mats: [makeMaterial(0, shared), makeMaterial(1, shared), makeMaterial(2, shared)] };

  const parts = await loadMesh();
  const kindOf = { fuselage: 0, nose: 0, wingL: 1, wingR: 1, stabL: 1, stabR: 1, prop: 2 };
  for (const [n, geo] of Object.entries(parts)) scene.add(new THREE.Mesh(geo, material.mats[kindOf[n]]));

  buildSchemeCards();
  await loadDesignList();
  const v = await readURL();
  if (v) { const [t, p, r] = v.split(',').map(Number); setCameraSph(t, p, r || 620); } else setView('three');
  await refresh(false);
  $('#loading').remove();

  addEventListener('resize', resize); resize();
  renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });
  bindUI();
}

function resize() {
  const c = renderer.domElement, w = c.clientWidth, h = c.clientHeight;
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
}
function setCameraSph(thetaDeg, phiDeg, r) {
  const s = new THREE.Spherical(r, THREE.MathUtils.degToRad(Math.min(179.5, Math.max(0.5, phiDeg))), THREE.MathUtils.degToRad(thetaDeg));
  camera.position.copy(controls.target).add(new THREE.Vector3().setFromSpherical(s));
  camera.lookAt(controls.target);
}
const VIEWS = { three: [-35, 68, 620], side: [0, 90, 640], top: [0, 0.5, 700], front: [-90, 82, 640], rear: [90, 78, 640], bottom: [0, 179.5, 700] };
function setView(name, zoom = 1) { controls.target.copy(CENTER); const v = VIEWS[name]; setCameraSph(v[0], v[1], v[2] * zoom); }

// ---------- schemes ----------
function schemeById(id) { return DATA.schemes.find((s) => s.id === id) || customs.get(id); }
function currentScheme() { return schemeById(state.scheme); }
function applyScheme(id, preset = 0) {
  const s = schemeById(id);
  state.scheme = id;
  state.slots = (s.presets[preset] || s.presets[0]).slice();
}
function makeCustomScheme(id, title, design) {
  return {
    id, title, family: 'Custom', custom: true, thumb: design.thumb,
    slots: design.keys.map((k) => k.name), keyHex: design.keys.map((k) => k.hex), used: design.used,
    presets: [design.keys.map((k) => k.default)], tex: design.tex,
  };
}
async function loadServerDesign(id) {
  const key = 'd:' + id;
  if (customs.has(key)) return customs.get(key);
  const meta = serverDesigns.find((d) => d.id === id) || { name: 'Design ' + id.slice(0, 6) };
  const design = await processDesign('designs/' + id);
  const s = makeCustomScheme(key, meta.name, design);
  customs.set(key, s);
  return s;
}
async function loadDesignList() {
  if (!CONFIG.designs) { renderCustomCards(); return; }
  try { serverDesigns = await (await fetch('api/designs')).json(); } catch { serverDesigns = []; }
  renderCustomCards();
}

async function refresh(url = true) {
  const s = currentScheme(), u = material.shared;
  if (s.custom) {
    u.uMode.value = 1;
    [u.uArtS.value, u.uSide0.value, u.uSide1.value] = s.tex.side;
    [u.uArtT.value, u.uTop0.value, u.uTop1.value] = s.tex.top;
    [u.uArtB.value, u.uBot0.value, u.uBot1.value] = s.tex.bottom;
    u.uHasRight.value = s.tex.right ? 1 : 0;
    if (s.tex.right) [u.uArtR.value, u.uRight0.value, u.uRight1.value] = s.tex.right;
    u.uHasTop.value = 1;
  } else {
    u.uMode.value = 0;
    const [s0, s1, t0, t1] = await Promise.all([tex(s.side[0]), tex(s.side[1]), tex(s.top[0]), tex(s.top[1])]);
    u.uSide0.value = s0; u.uSide1.value = s1; u.uTop0.value = t0; u.uTop1.value = t1;
    u.uHasTop.value = s.top.length ? 1 : 0;
  }
  u.uSlotCount.value = state.slots.length;
  state.slots.forEach((code, i) => {
    const p = BYCODE[code]; u.uSlot.value[i].copy(hexToLinear(p.hex)); u.uSlotMat.value[i].fromArray(finishParams(p.finish));
  });
  const b = BYCODE[state.base]; u.uBase.value.copy(hexToLinear(b.hex)); u.uBaseMat.value.fromArray(finishParams(b.finish));
  const r = BYCODE[state.regColor]; u.uRegColor.value.copy(hexToLinear(r.hex)); u.uRegMat.value.fromArray(finishParams(r.finish));
  for (const m of material.mats) m.clearcoat = b.finish === 'matt' ? 0.15 : 1;
  drawReg();
  renderPanel();
  if (url) writeURL();
}

// ---------- UI ----------
function buildSchemeCards() {
  const box = $('#schemes'); box.innerHTML = '';
  for (const s of DATA.schemes) {
    const b = document.createElement('button');
    b.className = 'scheme'; b.dataset.id = s.id;
    b.innerHTML = `<img src="assets/thumbs/${s.id}.png" alt=""><span>${esc(s.title)} <small>${esc(s.family)}</small></span>`;
    b.onclick = () => { applyScheme(s.id, 0); refresh(); };
    box.append(b);
  }
}
function renderCustomCards() {
  const box = $('#customs'); box.innerHTML = '';
  const cards = [];
  if (customs.has('local')) cards.push({ id: 'local', name: customs.get('local').title + ' (unsaved)', thumb: customs.get('local').thumb });
  for (const d of serverDesigns) cards.push({ id: 'd:' + d.id, name: d.name, thumb: 'designs/' + d.id + '/thumb' });
  for (const c of cards) {
    const b = document.createElement('button');
    b.className = 'scheme custom'; b.dataset.id = c.id;
    b.innerHTML = `<img src="${esc(c.thumb)}" alt=""><span>${esc(c.name)}</span>`;
    b.onclick = async () => {
      try {
        if (c.id.startsWith('d:') && !customs.has(c.id)) { b.classList.add('busy'); await loadServerDesign(c.id.slice(2)); }
        applyScheme(c.id, 0); await refresh();
      } catch (e) { toast('Could not load design: ' + e.message, 5000); } finally { b.classList.remove('busy'); }
    };
    box.append(b);
  }
  $('#customs-empty').hidden = cards.length > 0;
  syncPressed();
}
function syncPressed() {
  document.querySelectorAll('.scheme').forEach((b) => b.setAttribute('aria-pressed', b.dataset.id === state.scheme));
}
function slotButton(label, code, onPick, extraClass = '') {
  const p = BYCODE[code];
  const b = document.createElement('button');
  b.className = 'slot ' + extraClass;
  b.innerHTML = `<div class="chip ${p.finish}" style="background-color:${p.hex}"></div>
    <div><div class="lbl">${esc(label)}</div><div class="nm">${esc(p.name)}</div></div><div class="code">${p.code}</div>`;
  b.onclick = () => openPicker(label, code, onPick);
  return b;
}
function renderPanel() {
  const s = currentScheme();
  syncPressed();
  const pr = $('#presets'); pr.innerHTML = '';
  if (!s.custom && s.slots.length) s.presets.forEach((p, i) => {
    const b = document.createElement('button');
    b.innerHTML = `${p.map((c) => `<i style="background:${BYCODE[c].hex}"></i>`).join('')}&nbsp;Sample ${i + 1}`;
    b.onclick = () => { applyScheme(s.id, i); refresh(); };
    pr.append(b);
  });
  const sl = $('#slots'); sl.innerHTML = '';
  sl.append(slotButton(s.custom ? 'Base (white in artwork)' : 'Base', state.base, (c) => { state.base = c; refresh(); }));
  s.slots.forEach((label, i) => {
    if (s.custom && !s.used[i]) return;
    const keyHex = s.custom ? s.keyHex[i] : null;
    const b = slotButton(label, state.slots[i], (c) => { state.slots[i] = c; refresh(); });
    if (keyHex) b.querySelector('.lbl').innerHTML = `<i class="keydot" style="background:${keyHex}"></i>${esc(label)}`;
    sl.append(b);
  });
  if (s.custom && !s.used.some(Boolean)) {
    const n = document.createElement('p'); n.className = 'hint';
    n.textContent = 'This design uses no key colours: the artwork is shown exactly as drawn. Only white areas follow the base colour.';
    sl.append(n);
  }
  $('#advice').hidden = luminance(BYCODE[state.base].hex) > 0.45;
  const rs = $('#regslot'); rs.innerHTML = '';
  rs.append(slotButton('Lettering', state.regColor, (c) => { state.regColor = c; refresh(); }));
  rs.hidden = !state.reg;
  if (document.activeElement !== $('#reg')) $('#reg').value = state.reg;

  // custom design actions
  const local = state.scheme === 'local';
  $('#save-form').hidden = !(local && CONFIG.uploads);
  $('#local-note').hidden = !(local && !CONFIG.uploads);
  $('#delete-design').hidden = !(state.scheme.startsWith('d:') && CONFIG.uploads && localStorage.getItem('sharkUploadKey'));
}

let pickCb = null;
function openPicker(label, code, cb) {
  pickCb = cb;
  $('#picker-title').textContent = label;
  const grid = $('#picker-grid'); grid.innerHTML = '';
  for (const p of PAL) {
    const b = document.createElement('button');
    b.style.backgroundColor = p.hex; b.className = (p.code === code ? 'sel ' : '') + p.finish;
    b.title = `${p.code} ${p.name}`; b.setAttribute('aria-label', `${p.code} ${p.name}`);
    b.onmouseenter = b.onfocus = () => ($('#picker-info').textContent = `${p.code} · ${p.name} · ${p.finish}`);
    b.onclick = () => { closePicker(); pickCb(p.code); };
    grid.append(b);
  }
  $('#picker-info').textContent = `${code} · ${BYCODE[code].name}`;
  $('#picker').hidden = false;
  grid.querySelector('.sel')?.focus();
}
function closePicker() { $('#picker').hidden = true; }

async function onUpload(file) {
  if (!file) return;
  const st = $('#upload-status'); st.textContent = 'Processing ' + file.name + '…';
  try {
    await new Promise((r) => setTimeout(r, 30));
    const design = await processDesign(file);
    const title = file.name.replace(/\.[a-z]+$/i, '').slice(0, 60) || 'Custom design';
    customs.set('local', makeCustomScheme('local', title, design));
    pendingFile = file;
    $('#design-name').value = title;
    applyScheme('local', 0);
    renderCustomCards();
    await refresh();
    const n = design.used.filter(Boolean).length;
    st.textContent = `Loaded. ${n ? n + ' key colour' + (n > 1 ? 's' : '') + ' found.' : 'No key colours: shown as drawn.'}`;
  } catch (e) {
    st.textContent = e.message;
  }
}
async function saveDesign(ev) {
  ev.preventDefault();
  const key = $('#upload-key').value || localStorage.getItem('sharkUploadKey') || '';
  const name = $('#design-name').value.trim() || 'Custom design';
  if (!pendingFile) return;
  const st = $('#upload-status'); st.textContent = 'Saving…';
  try {
    const res = await fetch('api/designs?name=' + encodeURIComponent(name), {
      method: 'POST', body: pendingFile, headers: { 'X-Upload-Key': key, 'Content-Type': pendingFile.type || 'application/octet-stream' },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || res.statusText);
    localStorage.setItem('sharkUploadKey', key);
    const local = customs.get('local'); customs.delete('local');
    local.id = 'd:' + body.id; local.title = body.name; customs.set(local.id, local);
    pendingFile = null;
    serverDesigns = [body, ...serverDesigns.filter((d) => d.id !== body.id)];
    state.scheme = local.id;
    renderCustomCards(); await refresh();
    st.textContent = 'Saved. The link now includes this design.';
  } catch (e) { st.textContent = 'Could not save: ' + e.message; }
}
async function deleteDesign() {
  const id = state.scheme.slice(2);
  if (!confirm('Delete this design from the server? Links to it will stop working.')) return;
  const res = await fetch('api/designs/' + id, { method: 'DELETE', headers: { 'X-Upload-Key': localStorage.getItem('sharkUploadKey') || '' } });
  if (!res.ok) { toast('Delete failed: ' + ((await res.json().catch(() => ({}))).error || res.statusText), 5000); return; }
  customs.delete(state.scheme);
  serverDesigns = serverDesigns.filter((d) => d.id !== id);
  applyScheme('v01', 0); renderCustomCards(); await refresh();
  toast('Design deleted');
}

function bindUI() {
  document.querySelectorAll('#views button').forEach((b) => (b.onclick = () => { setView(b.dataset.view); writeURL(); }));
  $('#spin').onchange = (e) => { controls.autoRotate = e.target.checked; controls.autoRotateSpeed = 1.2; };
  $('#picker-close').onclick = closePicker;
  $('#picker').onclick = (e) => { if (e.target.id === 'picker') closePicker(); };
  addEventListener('keydown', (e) => { if (e.key === 'Escape') closePicker(); });
  $('#reg').oninput = (e) => { state.reg = e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 10); e.target.value = state.reg; refresh(); };
  $('#copy').onclick = async () => {
    writeURL();
    if (state.scheme === 'local') toast('Save the design first: the link cannot include an unsaved upload.', 4500);
    try { await navigator.clipboard.writeText(location.href); if (state.scheme !== 'local') toast('Link copied'); }
    catch { prompt('Copy this link:', location.href); }
  };
  $('#reset').onclick = () => { state.base = DATA.base; state.reg = ''; state.regColor = 'IP 5795'; applyScheme(state.scheme, 0); setView('three'); refresh(); };
  $('#print').onclick = printSheet;
  $('#upload').onchange = (e) => { onUpload(e.target.files[0]); e.target.value = ''; };
  $('#save-form').onsubmit = saveDesign;
  $('#delete-design').onclick = deleteDesign;
  $('#upload-key').value = localStorage.getItem('sharkUploadKey') || '';
  const stage = $('#stage');
  stage.ondragover = (e) => { e.preventDefault(); stage.classList.add('drop'); };
  stage.ondragleave = () => stage.classList.remove('drop');
  stage.ondrop = (e) => { e.preventDefault(); stage.classList.remove('drop'); onUpload(e.dataTransfer.files[0]); };
}

// ---------- print ----------
function snapshot(view, w = 1400, h = 640) {
  const keep = { pos: camera.position.clone(), tgt: controls.target.clone(), aspect: camera.aspect };
  const size = renderer.getSize(new THREE.Vector2()); const pr = renderer.getPixelRatio();
  renderer.setPixelRatio(1); renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
  setView(view, { three: 0.62, side: 0.6, top: 0.92, rear: 0.72 }[view] || 0.7); renderer.render(scene, camera);
  const url = renderer.domElement.toDataURL('image/png');
  renderer.setPixelRatio(pr); renderer.setSize(size.x, size.y, false);
  camera.aspect = keep.aspect; camera.updateProjectionMatrix();
  camera.position.copy(keep.pos); controls.target.copy(keep.tgt); camera.lookAt(keep.tgt);
  return url;
}
function printSheet() {
  writeURL();
  const s = currentScheme();
  const imgs = ['three', 'side', 'top', 'rear'].map((v) => `<img src="${snapshot(v)}" alt="${v} view">`).join('');
  const rows = [['Base', state.base], ...s.slots.map((l, i) => [l, state.slots[i]]).filter((_, i) => !s.custom || s.used[i])];
  if (state.reg) rows.push([`Registration “${state.reg}”`, state.regColor]);
  $('#sheet').innerHTML = `
    <h1>Shark livery — ${esc(s.title)} <small style="font-weight:400;color:#555">(${esc(s.family)})</small></h1>
    <div class="meta">${new Date().toLocaleDateString()}${state.reg ? ' · ' + esc(state.reg) : ''}</div>
    <div class="grid">${imgs}</div>
    <table><tr><th>Element</th><th></th><th>Code</th><th>Name</th><th>Finish</th></tr>
    ${rows.map(([l, c]) => `<tr><td>${esc(l)}</td><td><div class="sw" style="background:${BYCODE[c].hex}"></div></td><td>${c}</td><td>${esc(BYCODE[c].name)}</td><td>${BYCODE[c].finish}</td></tr>`).join('')}</table>
    <div class="url">${esc(location.href)}</div>
    <div class="note">Visual approximation; screen and print colours differ from the foil samples. Confirm with physical swatches.${s.custom ? ' Custom artwork is shown as drawn apart from the configurable colours.' : ''}</div>`;
  setTimeout(() => print(), 120);
}

init().catch((e) => { console.error(e); const l = $('#loading'); if (l) l.textContent = 'Could not load the model: ' + e.message; });
