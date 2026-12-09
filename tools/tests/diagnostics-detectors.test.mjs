// Detector self-calibration (render diagnostics v3, D1): known-defect injection on synthetic oracles.
// Every detector must (a) report nothing when the engine equals the truth, (b) respond monotonically to the
// injected defect strength, and (c) separate a pure offset (bias) from a jagged edge.
import test from "node:test";
import assert from "node:assert/strict";
import { detectShadowEdges } from "../diagnostics/detectors/shadow-edge.mjs";
import { detectLeaks } from "../diagnostics/detectors/leak.mjs";
import { detectNumeric } from "../diagnostics/detectors/numeric.mjs";
import { distanceTransform, connectedComponents } from "../diagnostics/lib/raster.mjs";
import { buildBvh, occluded } from "../diagnostics/lib/bvh.mjs";
import { encodePng } from "../diagnostics/lib/png.mjs";

const W = 256, H = 256;

function planeSurface() {
  const n = W * H;
  const evalMask = new Uint8Array(n), contX = new Uint8Array(n).fill(1), contY = new Uint8Array(n).fill(1);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) evalMask[y * W + x] = 1;
  return { width: W, height: H, evalMask, contX, contY };
}

/** Shadow (0) below the line y = slope*x + c + offset(x); lit (1) above. */
function shadowImage(offset = () => 0, slope = 0.6, c = 40) {
  const img = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) img[y * W + x] = y > slope * x + c + offset(x) ? 0 : 1;
  return img;
}

const surface = planeSurface();
const truth = shadowImage();

test("identity: engine == truth produces zero edge error and zero leaks", () => {
  const edge = detectShadowEdges({ surface, truth, engine: truth });
  assert.equal(edge.metrics.offsetAbsP99Px, 0);
  assert.equal(edge.metrics.jagTileMaxPx, 0);
  assert.equal(edge.metrics.missedEdgeFraction, 0);
  assert.ok(edge.metrics.tilesEvaluated > 4, "edge must actually be sampled");
  const leak = detectLeaks({ surface, truth, engine: truth });
  assert.equal(leak.metrics.leakPx, 0);
  assert.equal(leak.metrics.falseShadowPx, 0);
});

test("offset injection: offset grows monotonically with shift, jag stays low (bias != jaggies)", () => {
  let prev = -1;
  for (const s of [1, 2, 4, 6]) {
    const m = detectShadowEdges({ surface, truth, engine: shadowImage(() => -s) }).metrics;
    assert.ok(m.offsetAbsP99Px > prev, `shift ${s}: p99 ${m.offsetAbsP99Px} must exceed ${prev}`);
    assert.ok(Math.abs(m.offsetAbsP99Px - s * Math.cos(Math.atan(0.6))) < 1.25, `shift ${s}: p99 ${m.offsetAbsP99Px} tracks the true perpendicular shift`);
    assert.ok(m.jagTileMaxPx < 0.8, `pure shift ${s} must not read as jagged (jag ${m.jagTileMaxPx})`);
    prev = m.offsetAbsP99Px;
  }
});

test("comb / staircase injection: jag grows monotonically with amplitude and exceeds an equal pure shift", () => {
  // Declared sensitivity: rasterising a diagonal edge alone yields ~0.5 px of jag (quantisation floor), so a
  // 1-px comb is only required to rank above a 1-px shift; from 2 px on it must clear the floor by >= 0.3 px.
  let prev = -1;
  for (const a of [1, 2, 3, 5]) {
    const comb = (x) => (Math.floor(x / 4) % 2 === 0 ? a : -a);
    const m = detectShadowEdges({ surface, truth, engine: shadowImage(comb) }).metrics;
    const shift = detectShadowEdges({ surface, truth, engine: shadowImage(() => a) }).metrics;
    assert.ok(m.jagTileMaxPx > prev, `amp ${a}: jag ${m.jagTileMaxPx} must exceed ${prev}`);
    const margin = a === 1 ? 0 : 0.3;
    assert.ok(m.jagTileMaxPx > shift.jagTileMaxPx + margin, `amp ${a}: comb jag ${m.jagTileMaxPx} vs shift jag ${shift.jagTileMaxPx}`);
    prev = m.jagTileMaxPx;
  }
});

test("leak / false-shadow injection: component area tracks blob size; tiny blobs below minArea ignored", () => {
  let prev = -1;
  for (const r of [1, 3, 6, 10]) {
    const engine = Float32Array.from(truth);
    let falseEngine = Float32Array.from(truth);
    for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) {
      if (x * x + y * y > r * r) continue;
      engine[(200 + y) * W + (60 + x)] = 1; // inside shadow, far from the edge: light leak
      falseEngine[(30 + y) * W + (200 + x)] = 0; // inside lit area: false shadow
    }
    const leak = detectLeaks({ surface, truth, engine }).metrics;
    const fs = detectLeaks({ surface, truth, engine: falseEngine }).metrics;
    if (r === 1) {
      assert.equal(leak.leakComponents, 1, "5-px blob is above minArea=4");
    }
    assert.ok(leak.leakMaxComponentPx > prev, `r=${r}: leak area ${leak.leakMaxComponentPx}`);
    assert.equal(leak.falseShadowPx, 0);
    assert.equal(fs.falseShadowMaxComponentPx, leak.leakMaxComponentPx, "symmetric detection");
    assert.equal(fs.leakPx, 0);
    prev = leak.leakMaxComponentPx;
  }
  const single = Float32Array.from(truth);
  single[200 * W + 60] = 1;
  assert.equal(detectLeaks({ surface, truth, engine: single }).metrics.leakComponents, 0, "1-px noise below minArea");
});

test("numeric: clean image is silent; NaN, negative and relative fireflies are reported", () => {
  const hdr = new Float32Array(W * H * 3).fill(0.4);
  const clean = detectNumeric({ width: W, height: H, hdr }).metrics;
  assert.deepEqual([clean.nan, clean.inf, clean.negative, clean.fireflies], [0, 0, 0, 0]);
  hdr[(10 * W + 10) * 3] = NaN;
  hdr[(20 * W + 20) * 3 + 1] = -0.5;
  for (let c = 0; c < 3; c++) hdr[(100 * W + 100) * 3 + c] = 12; // 30x local median: firefly at normal exposure
  const m = detectNumeric({ width: W, height: H, hdr }).metrics;
  assert.equal(m.nan, 1);
  assert.equal(m.negative, 1);
  assert.equal(m.fireflies, 1);
});

test("primitives: EDT exact on axis, components 8-connected, BVH occlusion, PNG signature", () => {
  const seed = new Uint8Array(16 * 16);
  seed[8 * 16 + 8] = 1;
  const d = distanceTransform(seed, 16, 16);
  assert.equal(d[8 * 16 + 11], 3);
  assert.ok(Math.abs(d[11 * 16 + 11] - Math.hypot(3, 3)) < 1e-6);
  const m = new Uint8Array(16 * 16);
  m[0] = 1; m[17] = 1; m[34] = 1; // diagonal chain
  assert.equal(connectedComponents(m, 16, 16).length, 1);
  const tri = new Float32Array([-1, 1, -1, 1, 1, -1, 0, 1, 1]); // horizontal triangle at y=1
  const bvh = buildBvh(tri);
  assert.equal(occluded(bvh, 0, 0, 0, 0, 1, 0), true);
  assert.equal(occluded(bvh, 0, 0, 0, 0, -1, 0), false);
  assert.equal(occluded(bvh, 5, 0, 0, 0, 1, 0), false);
  const png = encodePng(2, 1, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]));
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});
