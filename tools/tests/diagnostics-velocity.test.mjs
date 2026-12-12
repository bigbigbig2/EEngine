// Analytic velocity reference and judge (refactoring plan V2 §2.2 step 2, A2 / Q5). CPU only.
import test from "node:test";
import assert from "node:assert/strict";
import { expectedStaticVelocity, judgeStaticVelocity, mul, pathMotion, pixelToNdc, projectToPixel, invert } from "../diagnostics/lib/velocity-check.mjs";

const W = 64, H = 48;
// Reverse-Z perspective (column-major), near 0.1, far 100, vertical fov 60 deg.
function proj(aspect = W / H, fov = Math.PI / 3, n = 0.1, f = 100) {
  const t = 1 / Math.tan(fov / 2);
  const m = new Float64Array(16);
  m[0] = t / aspect; m[5] = t; m[10] = n / (f - n); m[11] = -1; m[14] = (f * n) / (f - n);
  return m;
}
// View matrix of a camera at (cx, cy, cz) looking down -z (no rotation).
const view = (cx, cy = 0, cz = 0) => { const m = new Float64Array(16); m[0] = m[5] = m[10] = m[15] = 1; m[12] = -cx; m[13] = -cy; m[14] = -cz; return m; };
const P = proj();
const focalPx = (P[0] * W) / 2;

/** Reverse-Z depth of the plane z = -D seen by camera cam at every pixel. */
function planeDepth(cam, D) {
  const depth = new Float32Array(W * H);
  const inv = invert(mul(cam.projectionMatrix, cam.viewMatrix));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    // Intersect the pixel ray with z = -D, then project back for the depth value.
    const [nx, ny] = pixelToNdc(x, y, W, H);
    const near = [inv[0] * nx + inv[4] * ny + inv[8] * 1 + inv[12], inv[1] * nx + inv[5] * ny + inv[9] * 1 + inv[13], inv[2] * nx + inv[6] * ny + inv[10] * 1 + inv[14], inv[3] * nx + inv[7] * ny + inv[11] * 1 + inv[15]];
    const p0 = near.slice(0, 3).map((v) => v / near[3]);
    const camPos = [-cam.viewMatrix[12], -cam.viewMatrix[13], -cam.viewMatrix[14]];
    const dir = p0.map((v, i) => v - camPos[i]);
    const s = (-D - camPos[2]) / dir[2];
    const hit = camPos.map((v, i) => v + dir[i] * s);
    const vp = mul(cam.projectionMatrix, cam.viewMatrix);
    const c = [0, 1, 2, 3].map((r) => vp[r] * hit[0] + vp[4 + r] * hit[1] + vp[8 + r] * hit[2] + vp[12 + r]);
    depth[y * W + x] = c[2] / c[3];
  }
  return depth;
}

function capture(camPrev, camCur, D, { sign = 1, bias = [0, 0], valid = 1, path = 1 } = {}) {
  const depth = planeDepth(camCur, D);
  const v = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const [ex, ey] = expectedStaticVelocity(camPrev, camCur, depth[i], x, y, W, H);
    v.set([sign * ex + bias[0], sign * ey + bias[1], valid, path], i * 4);
  }
  return { velocity: v, depth };
}

test("reference: a static point at x=100 that was at x=90 has velocity +10 and the detector walks back to 90", () => {
  const D = 10;
  const dx = (10 * D) / focalPx; // camera was dx to the right one frame ago
  const camCur = { viewMatrix: view(0), projectionMatrix: P };
  const camPrev = { viewMatrix: view(dx), projectionMatrix: P };
  // World point that the current camera sees at pixel x = 100 (on a 256-wide grid) on the plane z = -D.
  const w = 256, h = 192, Pw = proj(w / h);
  const cc = { viewMatrix: view(0), projectionMatrix: Pw }, cp = { viewMatrix: view((10 * D) / ((Pw[0] * w) / 2)), projectionMatrix: Pw };
  const [nx] = pixelToNdc(100, 96, w, h);
  const X = (nx * D) / Pw[0];
  const vp = mul(Pw, cc.viewMatrix);
  const clip = [0, 1, 2, 3].map((r) => vp[r] * X + vp[8 + r] * -D + vp[12 + r]);
  const [vx] = expectedStaticVelocity(cp, cc, clip[2] / clip[3], 100, 96, w, h);
  assert.ok(Math.abs(vx - 10) < 1e-6, `vx = ${vx}`);
  const [prevX] = projectToPixel(cp, [X, (pixelToNdc(100, 96, w, h)[1] * D) / Pw[5], -D], w, h);
  assert.ok(Math.abs(100 - vx - prevX) < 1e-6, "prev_px = cur_px - v");
  assert.ok(camPrev && camCur);
});

test("judge: the correct export passes; reversed sign, un-removed jitter and missing valid bits each stop the pass", () => {
  const D = 10, dx = (3 * D) / focalPx;
  const camCur = { viewMatrix: view(0), projectionMatrix: P };
  const camPrev = { viewMatrix: view(dx), projectionMatrix: P };
  const args = (c) => ({ ...c, width: W, height: H, camPrev, camCur, minPixels: 500 });
  const ok = judgeStaticVelocity(args(capture(camPrev, camCur, D)));
  assert.equal(ok.status, "PASS", JSON.stringify(ok));
  assert.ok(ok.meanExpected[0] > 2.9 && ok.meanExpected[0] < 3.1);
  assert.equal(judgeStaticVelocity(args(capture(camPrev, camCur, D, { sign: -1 }))).status, "FAIL", "previous - current (old static branch)");
  assert.equal(judgeStaticVelocity(args(capture(camPrev, camCur, D, { bias: [0.4, -0.3] }))).status, "FAIL", "jitter delta not removed");
  assert.equal(judgeStaticVelocity(args(capture(camPrev, camCur, D, { bias: [0.03, 0] }))).status, "PASS", "within the 0.05 px budget");
  assert.equal(judgeStaticVelocity(args(capture(camPrev, camCur, D, { valid: 0 }))).status, "UNCOVERED", "no valid pixels is not a pass");
  assert.equal(judgeStaticVelocity(args(capture(camPrev, camCur, D, { path: 2 }))).status, "UNCOVERED", "rigid pixels are not judged as static");
  // Static camera: every static pixel must be ~0 after jitter removal.
  const still = judgeStaticVelocity({ ...capture(camCur, camCur, D), width: W, height: H, camPrev: camCur, camCur, minPixels: 500 });
  assert.equal(still.status, "PASS", JSON.stringify(still));
  assert.deepEqual(still.meanExpected.map((v) => Math.abs(v) < 1e-6), [true, true]);
  // ...and judging the same zero field against the moved camera must fail (the judge really uses camPrev).
  assert.equal(judgeStaticVelocity(args(capture(camCur, camCur, D))).status, "FAIL");
});

test("pathMotion counts moving pixels of one path", () => {
  const v = new Float32Array(4 * 4);
  v.set([0.5, 0, 1, 2], 0); v.set([0, 0, 1, 2], 4); v.set([3, 0, 0, 2], 8); v.set([1, 1, 1, 1], 12);
  assert.deepEqual(pathMotion(v, 2, 2, 2), { count: 2, moving: 1, maxPx: 0.5 });
});
