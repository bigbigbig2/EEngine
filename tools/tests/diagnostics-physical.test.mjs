// Render diagnostics v3 D4 (merged card, part A): physical-truth detector and attribution self-calibration.
import test from "node:test";
import assert from "node:assert/strict";
import { detectBlockiness, detectDarkHoles, detectEnergyRoi } from "../diagnostics/detectors/physical.mjs";
import { attributePhysical, attributeRegion, componentPlanes } from "../diagnostics/attribution/physical.mjs";

const W = 192, H = 128, N = W * H;
const mask = new Uint8Array(N).fill(1);

/** Smooth lit room: horizontal gradient floor with a soft vertical falloff and a coloured panel. */
function room() {
  const hdr = new Float32Array(N * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const v = 0.25 + 0.5 * (x / W) * (0.6 + 0.4 * Math.cos((y / H) * Math.PI));
    hdr[i * 3] = v; hdr[i * 3 + 1] = v * 0.95; hdr[i * 3 + 2] = v * 0.9;
    if (x > 120 && x < 170 && y > 20 && y < 70) { hdr[i * 3] = 0.6; hdr[i * 3 + 1] = 0.1; hdr[i * 3 + 2] = 0.08; }
  }
  return hdr;
}

function noisy(hdr, amp, seed = 7) {
  let s = seed;
  const out = Float32Array.from(hdr);
  for (let i = 0; i < out.length; i++) { s = (s * 1664525 + 1013904223) >>> 0; out[i] *= 1 + amp * ((s / 2 ** 32) * 2 - 1); }
  return out;
}

function scaleRect(hdr, [x0, y0, x1, y1], k) {
  const out = Float32Array.from(hdr);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) for (let c = 0; c < 3; c++) out[(y * W + x) * 3 + c] *= k;
  return out;
}

/** Replace a region with block-constant copies of itself (period p), like a low-res reflection upsample. */
function blockify(hdr, [x0, y0, x1, y1], p) {
  const out = Float32Array.from(hdr);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const sx = x0 + Math.floor((x - x0) / p) * p, sy = y0 + Math.floor((y - y0) / p) * p;
    for (let c = 0; c < 3; c++) out[(y * W + x) * 3 + c] = hdr[(sy * W + sx) * 3 + c];
  }
  return out;
}

/** Textured floor so block-constant structure is visible (smooth gradients hide blocks). */
function texturedFloor() {
  const hdr = room();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, t = 0.12 * Math.sin(x * 0.9) * Math.sin(y * 0.7);
    for (let c = 0; c < 3; c++) hdr[i * 3 + c] *= 1 + t;
  }
  return hdr;
}

const truth = room();

test("zero false alarm: truth vs truth and vs 5 % Monte-Carlo-level noise", () => {
  for (const engine of [truth, noisy(truth, 0.05)]) {
    const d = detectDarkHoles({ width: W, height: H, engine, truth, mask }).metrics;
    const e = detectEnergyRoi({ width: W, height: H, engine, truth, mask }).metrics;
    const b = detectBlockiness({ width: W, height: H, engine, truth, mask }).metrics;
    assert.equal(d.darkHoleMaxComponentPx, 0);
    assert.equal(d.blackPx, 0);
    assert.equal(e.brightLeakMaxComponentPx, 0);
    assert.equal(b.blockTiles, 0);
  }
  const tex = texturedFloor();
  assert.equal(detectBlockiness({ width: W, height: H, engine: noisy(tex, 0.05), truth: tex, mask }).metrics.blockTiles, 0, "texture itself is not blockiness");
});

test("dark-hole injection: area grows with the dead region and black contacts are counted", () => {
  let prev = 0;
  for (const s of [10, 18, 28]) {
    const engine = scaleRect(truth, [30, 60, 30 + s, 60 + s], 0.3);
    const m = detectDarkHoles({ width: W, height: H, engine, truth, mask }).metrics;
    assert.ok(m.darkHoleMaxComponentPx > prev, `size ${s}: ${m.darkHoleMaxComponentPx}`);
    prev = m.darkHoleMaxComponentPx;
  }
  const black = scaleRect(truth, [40, 40, 60, 60], 0.0);
  const r = detectDarkHoles({ width: W, height: H, engine: black, truth, mask });
  assert.ok(r.metrics.blackPx > 200, `black ${r.metrics.blackPx}`);
  assert.equal(r.findings[0].kind, "dark-hole");
  const mild = scaleRect(truth, [30, 60, 60, 90], 0.7);
  assert.equal(detectDarkHoles({ width: W, height: H, engine: mild, truth, mask }).metrics.darkHoleMaxComponentPx, 0, "30 % under-energy is below the dark-hole threshold");
});

test("bright-leak injection: a 2 px wall-root line and an isolated spot are reported, monotone in length", () => {
  let prev = 0;
  for (const len of [20, 40, 80]) {
    const engine = scaleRect(truth, [20, 100, 20 + len, 101], 4);
    const m = detectEnergyRoi({ width: W, height: H, engine, truth, mask }).metrics;
    assert.ok(m.brightLeakMaxComponentPx > prev, `len ${len}: ${m.brightLeakMaxComponentPx}`);
    prev = m.brightLeakMaxComponentPx;
  }
  const spot = scaleRect(truth, [90, 30, 95, 35], 5);
  assert.ok(detectEnergyRoi({ width: W, height: H, engine: spot, truth, mask }).metrics.brightLeakMaxComponentPx >= 12);
});

test("energy-roi: ROI median bias follows the injected gain", () => {
  const rois = [{ id: "panel", box: [0.1, 0.1, 0.4, 0.4] }];
  for (const k of [0.5, 2]) {
    const engine = scaleRect(truth, [0, 0, W - 1, H - 1], k);
    const r = detectEnergyRoi({ width: W, height: H, engine, truth, mask, rois });
    assert.ok(Math.abs(r.rois[0].medianLog2 - Math.log2(k)) < 0.05, `gain ${k}: ${r.rois[0].medianLog2}`);
  }
});

test("blockiness injection: 4 px block-constant reflection is reported; score grows with period", () => {
  const tex = texturedFloor();
  const region = [32, 32, 159, 95];
  const scores = [];
  for (const p of [2, 4, 8]) {
    const r = detectBlockiness({ width: W, height: H, engine: blockify(tex, region, p), truth: tex, mask });
    assert.ok(r.metrics.blockTiles >= 4, `period ${p}: ${r.metrics.blockTiles} tiles`);
    scores.push(r.metrics.blockScoreP99);
  }
  assert.ok(scores[0] < scores[1] && scores[1] < scores[2], `scores ${scores}`);
});

test("attribution: under-energy GI, over-energy sun direct, AO over-occlusion and SSSR-vs-fallback", () => {
  const zero = () => new Float32Array(N * 3);
  const fill = (v) => { const a = new Float32Array(N * 3); a.fill(v); return a; };
  const truthC = { sunOnly: fill(0.3), diffuse: fill(0.5), sunOnlyDiffuse: fill(0.25), glossy: fill(0.1), sunOnlyGlossy: fill(0.05), emit: zero() };
  const bbox = [0, 0, W - 1, H - 1];
  // Engine with GI diffuse at 20 % of truth's (0.25 -> 0.05): dark hole owned by gi/diffuse.
  const eng = (sun, id, is) => ({ total: fill(sun + id + is), indirectDiffuse: fill(id), indirectSpecular: fill(is), emissive: zero(), localDirect: null });
  let planes = componentPlanes({ n: N, engine: eng(0.3, 0.05, 0.05), truth: truthC });
  assert.equal(attributeRegion({ width: W, planes, bbox, mask }).owner, "gi/diffuse");
  // Same with engine AO far below Cycles contact AO: ao/over-occlusion.
  const ao = new Float32Array(N).fill(0.3), contactAo = new Float32Array(N).fill(0.9);
  assert.equal(attributeRegion({ width: W, planes, bbox, mask, extras: { ao, contactAo } }).owner, "ao/over-occlusion");
  // Over-energy in sun direct (leak through the shadow): direct/sun.
  planes = componentPlanes({ n: N, engine: eng(0.9, 0.25, 0.05), truth: truthC });
  assert.equal(attributeRegion({ width: W, planes, bbox, mask }).owner, "direct/sun");
  // Specular error with no SSSR radiance: reflections/fallback; with SSSR radiance: reflections/sssr.
  planes = componentPlanes({ n: N, engine: eng(0.3, 0.25, 0.4), truth: truthC });
  assert.equal(attributeRegion({ width: W, planes, bbox, mask, extras: { sssr: zero() } }).owner, "reflections/fallback");
  assert.equal(attributeRegion({ width: W, planes, bbox, mask, extras: { sssr: fill(0.3) } }).owner, "reflections/sssr");
  // Mixed: the delta split evenly over three components (1/3 each) stays upstream/mixed.
  planes = componentPlanes({ n: N, engine: eng(0.5, 0.45, 0.25), truth: truthC });
  assert.equal(attributeRegion({ width: W, planes, bbox, mask }).owner, "upstream/mixed");
});

test("attribution: blockiness is owned by the component that carries the block boundaries", () => {
  const tex = texturedFloor();
  const region = [32, 32, 159, 95];
  const spec = blockify(tex, region, 4);
  const half = (a) => a.map((v) => v * 0.5);
  const engine = { total: tex.map((v, i) => v * 0.5 + spec[i] * 0.5), indirectDiffuse: half(tex), indirectSpecular: half(spec), emissive: new Float32Array(N * 3), localDirect: null };
  const zero = new Float32Array(N * 3);
  const truthC = { sunOnly: zero, diffuse: half(tex), sunOnlyDiffuse: zero, glossy: half(tex), sunOnlyGlossy: zero, emit: zero };
  const findings = [{ kind: "blockiness", bbox: region, detail: { tile: 32 } }];
  const r = attributePhysical({ width: W, height: H, engine, truth: truthC, findings, masks: { blockiness: mask }, extras: { sssr: half(spec) } });
  assert.equal(findings[0].attribution.owner, "reflections/sssr");
  assert.equal(r.mainOwner, "reflections/sssr");
});

test("T1 round trip compares sun visibility against the per-pixel scalar T0 truth (no stride mix-up)", async () => {
  const { roundTrip } = await import("../diagnostics/oracles/t1-cycles/index.mjs");
  const w = 30, h = 30, n = w * h;
  const position = new Float32Array(n * 3), faceNormal = new Float32Array(n * 3), dist = new Float32Array(n).fill(5);
  const evalMask = new Uint8Array(n).fill(1);
  const t0Truth = new Float32Array(n), diffDir = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    faceNormal[i * 3 + 1] = 1;
    position[i * 3] = 1 + (i % w); position[i * 3 + 2] = Math.floor(i / w);
    const lit = (i % w) < 15 ? 1 : 0; // left half lit, right half shadow: stride-3 reads would scramble it
    t0Truth[i] = lit;
    diffDir[i * 3] = diffDir[i * 3 + 1] = diffDir[i * 3 + 2] = lit / Math.PI;
  }
  const t1 = { main: { position, normal: faceNormal }, sun: { diffDir } };
  const rt = roundTrip({ width: w, height: h, surface: { evalMask, position, faceNormal, dist }, t1, sunIrradiance: [1, 1, 1], sunDirection: [0, 1, 0], t0Truth, t0Dist: null });
  assert.equal(rt.geometryMatch, 1);
  assert.equal(rt.sunAgreement, 1);
  assert.ok(rt.pass);
});

/** Irregular mosaic: axis-aligned patches of varying size, each constant (world-space fallback blocks). */
function mosaic(hdr, [x0, y0, x1, y1], count, seed = 3) {
  const out = Float32Array.from(hdr);
  let s = seed;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
  for (let k = 0; k < count; k++) {
    const w = 9 + Math.floor(rnd() * 15), h = 9 + Math.floor(rnd() * 15);
    const px = x0 + Math.floor(rnd() * (x1 - x0 - w)), py = y0 + Math.floor(rnd() * (y1 - y0 - h));
    const gain = 0.6 + rnd() * 0.9;
    const c = ((py + (h >> 1)) * W + px + (w >> 1)) * 3;
    for (let y = py; y < py + h; y++) for (let x = px; x < px + w; x++) for (let q = 0; q < 3; q++) out[(y * W + x) * 3 + q] = hdr[c + q] * gain;
  }
  return out;
}

test("blockiness injection: irregular (non-periodic) mosaic patches are reported, monotone in patch count", () => {
  const tex = texturedFloor();
  const region = [16, 16, 175, 111];
  let prev = 0;
  for (const count of [2, 6, 14]) {
    const r = detectBlockiness({ width: W, height: H, engine: mosaic(tex, region, count), truth: tex, mask });
    assert.ok(r.metrics.blockTiles > prev, `count ${count}: ${r.metrics.blockTiles} tiles`);
    prev = r.metrics.blockTiles;
  }
  assert.equal(detectBlockiness({ width: W, height: H, engine: noisy(tex, 0.08), truth: noisy(tex, 0.08, 11), mask }).metrics.blockTiles, 0, "noise on both sides is not blockiness");
});
