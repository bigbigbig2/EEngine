// Analytic velocity check (refactoring plan V2 §2.2 step 2, A2 / Q5).
//
// Contract under test (EcpAuditReadback `velocity`): xy = current - previous in destination pixels, unjittered,
// so prev_px = cur_px - v; z = production valid bit; w = VELOCITY_PATH code. The reference here is independent
// of the engine's WGSL: it reconstructs each static pixel's world point from the current reverse-Z depth and the
// UNJITTERED current camera, projects it with the UNJITTERED previous camera, and takes cur - prev.
//
// Error budget (static pixels, away from depth edges): seed quantisation 0.5 / 524287 uv (= 0.0018 px at 1920),
// f32 matrices ~1e-6 relative (~0.002 px), and the jittered-vs-unjittered sample point (production evaluates at
// the jittered pixel centre; the reference at the unjittered one): |dv/dx| * |jitter| <= 0.01 px for the small
// translations used here once depth-edge pixels are excluded. TOLERANCE_PX = 0.05 px (p95) leaves 2.5x margin
// and still rejects the two defects this check exists for: a reversed sign (error 2|v|) and an un-removed jitter
// delta (error up to 1 px). A pixel is only judged when production marked it valid AND static (w = 1).

export const VELOCITY_PATHS = Object.freeze({ 0: "no-history", 1: "static", 2: "rigid", 3: "dynamic-seed", 4: "sky", 5: "sentinel-seed", 6: "grid-mismatch", 7: "no-seed-view" });
export const TOLERANCE_PX = 0.05;
export const MIN_JUDGED_PIXELS = 2000;

/** Column-major 4x4 multiply (m[c * 4 + r]), matching engine Mat4 layout. */
export function mul(a, b) {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

export function invert(m) {
  const a = Float64Array.from(m), inv = new Float64Array(16);
  inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10];
  inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10];
  inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9];
  inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9];
  inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10];
  inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10];
  inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9];
  inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9];
  inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6];
  inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6];
  inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5];
  inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5];
  inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6];
  inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6];
  inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5];
  inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5];
  const det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12];
  if (!det) throw new Error("singular matrix");
  for (let i = 0; i < 16; i++) inv[i] /= det;
  return inv;
}

const xform = (m, x, y, z, w) => [
  m[0] * x + m[4] * y + m[8] * z + m[12] * w,
  m[1] * x + m[5] * y + m[9] * z + m[13] * w,
  m[2] * x + m[6] * y + m[10] * z + m[14] * w,
  m[3] * x + m[7] * y + m[11] * z + m[15] * w
];

/** Pixel (x, y) of a width x height grid (centre convention) -> NDC, and back. */
export const pixelToNdc = (x, y, w, h) => [((x + 0.5) / w) * 2 - 1, 1 - ((y + 0.5) / h) * 2];
export const ndcToPixel = (nx, ny, w, h) => [((nx + 1) / 2) * w - 0.5, ((1 - ny) / 2) * h - 0.5];

/** World point -> pixel of a camera { viewMatrix, projectionMatrix } (column-major arrays). */
export function projectToPixel(cam, p, w, h) {
  const c = xform(mul(cam.projectionMatrix, cam.viewMatrix), p[0], p[1], p[2], 1);
  return ndcToPixel(c[0] / c[3], c[1] / c[3], w, h);
}

/** Expected current - previous velocity (px) for a static point seen at pixel (x, y) with reverse-Z depth. */
export function expectedStaticVelocity(camPrev, camCur, depth, x, y, w, h, invCur = invert(mul(camCur.projectionMatrix, camCur.viewMatrix))) {
  const [nx, ny] = pixelToNdc(x, y, w, h);
  const q = xform(invCur, nx, ny, depth, 1);
  const world = [q[0] / q[3], q[1] / q[3], q[2] / q[3]];
  const [px, py] = projectToPixel(camPrev, world, w, h);
  return [x - px, y - py];
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
}

/**
 * Judge one velocity capture against the analytic reference.
 * velocity: Float32Array (w*h*4: x, y, valid, path); depth: Float32Array of reverse-Z depth (w*h) on the same grid;
 * camPrev / camCur: unjittered cameras. Pixels next to a depth discontinuity (relative step > edgeRel) are skipped.
 * Returns { status, judged, p95ErrPx, maxErrPx, meanSigned: [x, y] measured, meanExpected, paths, reasons }.
 */
export function judgeStaticVelocity({ velocity, depth, width, height, camPrev, camCur, tolerancePx = TOLERANCE_PX, edgeRel = 0.01, minPixels = MIN_JUDGED_PIXELS }) {
  const invCur = invert(mul(camCur.projectionMatrix, camCur.viewMatrix));
  const errs = [];
  const paths = {};
  let sm = [0, 0], se = [0, 0];
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const i = y * width + x;
    const path = velocity[i * 4 + 3];
    paths[path] = (paths[path] ?? 0) + 1;
    if (velocity[i * 4 + 2] !== 1 || path !== 1) continue;
    const d = depth[i];
    if (!(d > 0)) continue;
    let edge = false;
    for (const j of [i - 1, i + 1, i - width, i + width]) if (!(depth[j] > 0) || Math.abs(depth[j] - d) > edgeRel * d) edge = true;
    if (edge) continue;
    const [ex, ey] = expectedStaticVelocity(camPrev, camCur, d, x, y, width, height, invCur);
    const mx = velocity[i * 4], my = velocity[i * 4 + 1];
    errs.push(Math.hypot(mx - ex, my - ey));
    sm[0] += mx; sm[1] += my; se[0] += ex; se[1] += ey;
  }
  const n = errs.length;
  const reasons = [];
  if (n < minPixels) reasons.push(`only ${n} judged static pixels (< ${minPixels})`);
  errs.sort((a, b) => a - b);
  const p95 = percentile(errs, 0.95), max = errs.at(-1) ?? null;
  const status = n < minPixels ? "UNCOVERED" : p95 <= tolerancePx ? "PASS" : "FAIL";
  if (status === "FAIL") reasons.push(`p95 error ${p95.toFixed(4)} px > ${tolerancePx} px`);
  const r = (v) => (v === null ? null : +v.toFixed(5));
  return {
    status, judged: n, tolerancePx, p95ErrPx: r(p95), maxErrPx: r(max),
    meanMeasured: n ? [r(sm[0] / n), r(sm[1] / n)] : null,
    meanExpected: n ? [r(se[0] / n), r(se[1] / n)] : null,
    paths: Object.fromEntries(Object.entries(paths).map(([k, v]) => [VELOCITY_PATHS[k] ?? `code-${k}`, v])),
    reasons
  };
}

/** Pixels of a path code whose |v| exceeds minPx (rigid / sky presence checks). */
export function pathMotion(velocity, width, height, code, minPx = 0.01) {
  let count = 0, moving = 0, maxPx = 0;
  for (let i = 0; i < width * height; i++) {
    if (velocity[i * 4 + 3] !== code || velocity[i * 4 + 2] !== 1) continue;
    count++;
    const m = Math.hypot(velocity[i * 4], velocity[i * 4 + 1]);
    if (m > minPx) moving++;
    if (m > maxPx) maxPx = m;
  }
  return { count, moving, maxPx: +maxPx.toFixed(4) };
}
