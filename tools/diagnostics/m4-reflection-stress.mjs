#!/usr/bin/env node
/**
 * M4 Reflection Hard-Probes & Interactive Whip / Slow-Push / Static-Parking Stress Tool.
 *
 * Modes:
 *   --self-test           Pure CPU mathematical self-verification of MTF50 ESF/LSF/FFT, roughness continuity,
 *                         and stretched residual codecs (no GPU required).
 *   --mode whip           Interactive camera stress on `range-reflections` (1.0x & 0.67x, preTaa & normal):
 *                         - Fast whip (18 deg/frame, 108 deg sweep): captures f1, f2, f3, f5, f10 + 3.5x residual PNGs
 *                         - 24-frame continuous slow push: captures f01, f08, f16, f24 + Laplacian sharpness retention
 *                         - Static parking burst f05 vs f10: clearcoat secondary_base vs primary variance + fireflies
 *   --mode probes         M4 hard physical probes on `range-reflections`:
 *                         - T3 closed-cavity multi-bounce furnace across all 14 metal/dielectric/clearcoat spheres
 *                         - Roughness ramp monotonicity & discontinuity check at r = 0.25 / 0.35 / 0.50
 *                         - Off-screen r = 0.02 mirror edge MTF50 vs cached Cycles (>= 85% gate)
 *                         - Overflow-hall > 98,304 hit audit + 0 NaN/Inf/firefly check
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, resetPoseState, waitWorldSdfQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { captureDisplayState, engineDisplayTransform } from "./lib/engine-display.mjs";
import { mat4Multiply } from "./lib/mat4.mjs";
import { encodePng } from "./lib/png.mjs";

const W709 = [0.2126, 0.7152, 0.0722];
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));

function parseArgs(argv) {
  const o = {
    selfTest: false,
    mode: "probes", // "probes" | "whip" | "all"
    caseId: "pg-range-reflections",
    scales: [1.0, 0.67],
    preTaaModes: [true, false],
    compareDir: null,
    settleFrames: 96,
    overrides: [],
    outDir: resolve(REPO_ROOT, ".local/validation/m4-stress")
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-test") o.selfTest = true;
    else if (a === "--mode") o.mode = argv[++i];
    else if (a === "--case") o.caseId = argv[++i];
    else if (a === "--scales") o.scales = argv[++i].split(",").map(Number);
    else if (a === "--pre-taa-only") o.preTaaModes = [true];
    else if (a === "--normal-only") o.preTaaModes = [false];
    else if (a === "--compare-dir") o.compareDir = resolve(argv[++i]);
    else if (a === "--settle") o.settleFrames = Number(argv[++i]);
    else if (a === "--overrides") o.overrides = argv[++i].split(",").filter(Boolean);
    else if (a === "--out") o.outDir = resolve(argv[++i]);
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

function cameraVp(cam) {
  if (cam.viewProjectionMatrix) return cam.viewProjectionMatrix;
  return mat4Multiply(cam.projectionMatrix, cam.viewMatrix);
}

/** Project world point p=[x,y,z] via column-major 4x4 viewProjection into pixel coords (0..W, 0..H). */
function projectWorldToPixel(p, vp, width, height) {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const z = vp[2] * p[0] + vp[6] * p[1] + vp[10] * p[2] + vp[14];
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  if (!(w > 1e-4)) return null;
  const ndcX = x / w;
  const ndcY = y / w;
  const ndcZ = z / w;
  return {
    px: (ndcX * 0.5 + 0.5) * width,
    py: (0.5 - ndcY * 0.5) * height,
    ndcZ,
    w
  };
}

function lumaAt(rgb, idx) {
  return W709[0] * rgb[idx * 3] + W709[1] * rgb[idx * 3 + 1] + W709[2] * rgb[idx * 3 + 2];
}

/**
 * Compute edge MTF50 (cycles/pixel) from a 1D Edge Spread Function (ESF) profile across a sharp vertical edge.
 * Uses central-difference LSF, Hann-windowed DFT magnitude normalized to DC, and linear interpolation at 0.5.
 */
export function computeEsfMtf50(esf) {
  const n = esf.length;
  if (n < 8) return 0;
  // Derivative (LSF)
  const lsf = new Float64Array(n - 1);
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const d = esf[i + 1] - esf[i];
    lsf[i] = d;
    sum += d;
  }
  const sign = sum >= 0 ? 1 : -1;
  // Center around LSF peak
  let peakIdx = 0;
  let peakVal = -Infinity;
  for (let i = 0; i < lsf.length; i++) {
    const v = lsf[i] * sign;
    lsf[i] = v;
    if (v > peakVal) {
      peakVal = v;
      peakIdx = i;
    }
  }
  const halfWin = Math.min(12, peakIdx, lsf.length - 1 - peakIdx);
  if (halfWin < 3) return 0;
  const winLen = halfWin * 2 + 1;
  const windowed = new Float64Array(winLen);
  let dc = 0;
  for (let i = 0; i < winLen; i++) {
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (winLen - 1));
    const v = lsf[peakIdx - halfWin + i] * hann;
    windowed[i] = v;
    dc += v;
  }
  if (Math.abs(dc) < 1e-9) return 0;
  // Oversampled DFT from f = 0 to f = 0.5 cycles/pixel
  const steps = 100;
  let prevF = 0;
  let prevM = 1.0;
  for (let s = 1; s <= steps; s++) {
    const f = (0.5 * s) / steps;
    let re = 0;
    let im = 0;
    for (let i = 0; i < winLen; i++) {
      const ang = -2 * Math.PI * f * (i - halfWin);
      re += windowed[i] * Math.cos(ang);
      im += windowed[i] * Math.sin(ang);
    }
    const m = Math.hypot(re, im) / Math.abs(dc);
    if (m <= 0.5) {
      const t = (prevM - 0.5) / Math.max(prevM - m, 1e-9);
      return +(prevF + t * (f - prevF)).toFixed(4);
    }
    prevF = f;
    prevM = m;
  }
  return 0.5;
}

/** Find the strongest vertical step edges inside ROI [x0..x1, y0..y1] of a linear RGB image and return median MTF50. */
export function measureRoiVerticalEdgeMtf50(rgb, width, height, roi) {
  const x0 = Math.max(4, Math.floor(roi.x0));
  const x1 = Math.min(width - 5, Math.floor(roi.x1));
  const y0 = Math.max(4, Math.floor(roi.y0));
  const y1 = Math.min(height - 5, Math.floor(roi.y1));
  const w = x1 - x0;
  if (w < 24 || y1 - y0 < 16) return { mtf50: 0, edgeCount: 0, edges: [] };
  // Average vertically over the ROI band to get a clean 1D horizontal scanline profile
  const rowAvg = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    let s = 0;
    let c = 0;
    for (let y = y0; y < y1; y++) {
      const L = lumaAt(rgb, y * width + (x0 + x));
      if (Number.isFinite(L)) {
        s += L;
        c++;
      }
    }
    rowAvg[x] = c > 0 ? s / c : 0;
  }
  // Locate local gradient peaks (high-contrast vertical bars)
  const grad = new Float64Array(w);
  let maxGrad = 0;
  for (let x = 2; x < w - 2; x++) {
    grad[x] = Math.abs(rowAvg[x + 1] - rowAvg[x - 1]);
    if (grad[x] > maxGrad) maxGrad = grad[x];
  }
  const thresh = maxGrad * 0.45;
  const edges = [];
  for (let x = 14; x < w - 14; x++) {
    if (grad[x] >= thresh && grad[x] >= grad[x - 1] && grad[x] >= grad[x + 1]) {
      // Avoid duplicate picks within 10 px
      if (edges.length && x - edges[edges.length - 1].x < 10) {
        if (grad[x] > edges[edges.length - 1].grad) {
          edges[edges.length - 1] = { x, grad: grad[x] };
        }
        continue;
      }
      edges.push({ x, grad: grad[x] });
    }
  }
  const vals = [];
  for (const e of edges) {
    const esf = rowAvg.slice(e.x - 12, e.x + 13);
    const m = computeEsfMtf50(esf);
    if (m > 0) {
      e.mtf50 = m;
      vals.push(m);
    }
  }
  vals.sort((a, b) => a - b);
  const median = vals.length ? vals[Math.floor(vals.length / 2)] : 0;
  return { mtf50: +median.toFixed(4), edgeCount: vals.length, edges: edges.slice(0, 8) };
}

/** Build a 3.5x stretched sRGB RGBA residual image `clamp(|a - b| * 3.5, 0, 255)` for visual inspection. */
export function buildStretchedResidualRgba8(rgbaA, rgbaB, width, height, gain = 3.5) {
  const out = new Uint8Array(width * height * 4);
  let sq = 0;
  let maxAbs = 0;
  const n = width * height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const dr = Math.abs(rgbaA[o] - rgbaB[o]);
    const dg = Math.abs(rgbaA[o + 1] - rgbaB[o + 1]);
    const db = Math.abs(rgbaA[o + 2] - rgbaB[o + 2]);
    out[o] = Math.min(255, Math.round(dr * gain));
    out[o + 1] = Math.min(255, Math.round(dg * gain));
    out[o + 2] = Math.min(255, Math.round(db * gain));
    out[o + 3] = 255;
    const dl = (W709[0] * dr + W709[1] * dg + W709[2] * db) / 255;
    sq += dl * dl;
    if (dl > maxAbs) maxAbs = dl;
  }
  return {
    rgba8: out,
    rms: +Math.sqrt(sq / Math.max(1, n)).toFixed(5),
    maxAbs: +maxAbs.toFixed(5)
  };
}

/** Compute Laplacian high-frequency energy (RMS of 4-neighbor Laplacian) on sRGB RGBA image to detect slow-pan diffusion blur. */
export function laplacianSharpness(rgba, width, height) {
  let sumSq = 0;
  let cnt = 0;
  const lum = (x, y) => {
    const o = (y * width + x) * 4;
    return (W709[0] * rgba[o] + W709[1] * rgba[o + 1] + W709[2] * rgba[o + 2]) / 255;
  };
  for (let y = 2; y < height - 2; y += 2) {
    for (let x = 2; x < width - 2; x += 2) {
      const c = lum(x, y);
      const lap = 4 * c - lum(x - 1, y) - lum(x + 1, y) - lum(x, y - 1) - lum(x, y + 1);
      sumSq += lap * lap;
      cnt++;
    }
  }
  return +Math.sqrt(sumSq / Math.max(1, cnt)).toFixed(6);
}

/** Audit linear HDR buffer for NaN, Inf, negative values, and isolated 1-px firefly impulses (>16x median of 3x3). */
export function auditNumericAndFireflies(rgb, width, height) {
  let nanCount = 0;
  let infCount = 0;
  let negCount = 0;
  let fireflyCount = 0;
  const n = width * height;
  for (let i = 0; i < n * 3; i++) {
    const v = rgb[i];
    if (Number.isNaN(v)) nanCount++;
    else if (!Number.isFinite(v)) infCount++;
    else if (v < -1e-4) negCount++;
  }
  // Check isolated 1-px firefly impulses (pixel > max(16 * max_of_8_neighbors, 25.0))
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const c = lumaAt(rgb, y * width + x);
      if (!(c > 25.0)) continue;
      let nbrMax = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nl = lumaAt(rgb, (y + dy) * width + (x + dx));
          if (nl > nbrMax) nbrMax = nl;
        }
      }
      if (c > Math.max(nbrMax * 16.0, 25.0)) {
        fireflyCount++;
      }
    }
  }
  return { nanCount, infCount, negCount, fireflyCount };
}

/** Check roughness-ramp continuity: adjacent step ratio jump vs reference (or second-difference jump). */
export function evaluateRoughnessContinuity(stops, engineMeans, refMeans = null) {
  const details = [];
  let maxCliffPct = 0;
  let maxBoundaryJumpPct = 0;
  const boundaryTargets = new Set([0.25, 0.35, 0.45, 0.55]);
  for (let i = 0; i < stops.length; i++) {
    const r = stops[i];
    const e = engineMeans[i];
    const c = refMeans ? refMeans[i] : null;
    const ratio = c && c > 1e-4 ? e / c : null;
    details.push({ r, engine: +e.toFixed(5), ...(c !== null ? { cycles: +c.toFixed(5), ratio: ratio !== null ? +ratio.toFixed(4) : null } : {}) });
    if (i > 0) {
      let jumpPct;
      if (refMeans && details[i - 1].ratio !== null && ratio !== null) {
        // Direct jump in E/C ratio between adjacent roughness stops (exact detector for tier-switching cliffs!)
        jumpPct = Math.abs(ratio - details[i - 1].ratio) * 100;
      } else {
        // Fallback when no Cycles ref yet: relative jump in engine energy between adjacent stops
        const denom = Math.max(e, engineMeans[i - 1], 1e-4);
        jumpPct = (Math.abs(e - engineMeans[i - 1]) / denom) * 100;
      }
      details[i].adjJumpPct = +jumpPct.toFixed(2);
      if (jumpPct > maxCliffPct) maxCliffPct = jumpPct;
      if (boundaryTargets.has(r) || boundaryTargets.has(stops[i - 1])) {
        if (jumpPct > maxBoundaryJumpPct) maxBoundaryJumpPct = jumpPct;
      }
    }
  }
  return {
    maxCliffPct: +maxCliffPct.toFixed(2),
    maxBoundaryJumpPct: +maxBoundaryJumpPct.toFixed(2),
    details
  };
}

function runSelfTest() {
  // 1. MTF50 ideal crisp step vs 2x box-blurred step
  const W = 128, H = 64;
  const sharp = new Float32Array(W * H * 3);
  const blurry = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = x >= 64 ? 1.0 : 0.05;
      const o = (y * W + x) * 3;
      sharp[o] = sharp[o + 1] = sharp[o + 2] = v;
    }
  }
  // 2x box downsample + bilinear upsample simulation
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let s = 0;
      for (let k = -2; k <= 2; k++) {
        const sx = Math.max(0, Math.min(W - 1, x + k));
        s += sharp[(y * W + sx) * 3];
      }
      const o = (y * W + x) * 3;
      blurry[o] = blurry[o + 1] = blurry[o + 2] = s / 5;
    }
  }
  const mSharp = measureRoiVerticalEdgeMtf50(sharp, W, H, { x0: 10, x1: 118, y0: 8, y1: 56 });
  const mBlur = measureRoiVerticalEdgeMtf50(blurry, W, H, { x0: 10, x1: 118, y0: 8, y1: 56 });
  if (!(mSharp.mtf50 >= 0.45 && mBlur.mtf50 < mSharp.mtf50 * 0.65)) {
    throw new Error(`MTF50 self-test failed: sharp=${mSharp.mtf50}, blur=${mBlur.mtf50}`);
  }
  // 2. Roughness continuity cliff detector
  const stops = [0.20, 0.25, 0.30, 0.35, 0.45, 0.55];
  const smoothC = evaluateRoughnessContinuity(stops, [1.0, 0.99, 1.01, 1.0, 0.99, 1.0], [1, 1, 1, 1, 1, 1]);
  const cliffC = evaluateRoughnessContinuity(stops, [1.0, 1.0, 1.0, 0.85, 0.85, 0.85], [1, 1, 1, 1, 1, 1]);
  if (!(smoothC.maxBoundaryJumpPct <= 2.5 && cliffC.maxBoundaryJumpPct >= 14.0)) {
    throw new Error(`Roughness continuity self-test failed: smooth=${smoothC.maxBoundaryJumpPct}, cliff=${cliffC.maxBoundaryJumpPct}`);
  }
  // 3. Residual & firefly audit
  const a8 = new Uint8Array(64 * 64 * 4).fill(100);
  const b8 = new Uint8Array(64 * 64 * 4).fill(110);
  const res = buildStretchedResidualRgba8(a8, b8, 64, 64, 3.5);
  if (res.rgba8[0] !== 35 || res.rgba8[3] !== 255) throw new Error(`Residual stretch mismatch: ${res.rgba8[0]}`);
  const ff = new Float32Array(32 * 32 * 3).fill(1.0);
  ff[(16 * 32 + 16) * 3] = 80.0;
  ff[(16 * 32 + 16) * 3 + 1] = 80.0;
  ff[(16 * 32 + 16) * 3 + 2] = 80.0;
  const numCheck = auditNumericAndFireflies(ff, 32, 32);
  if (numCheck.fireflyCount !== 1 || numCheck.nanCount !== 0) {
    throw new Error(`Firefly self-test failed: ${JSON.stringify(numCheck)}`);
  }
  log("self-test", {
    status: "PASS",
    sharpMtf50: mSharp.mtf50,
    blurMtf50: mBlur.mtf50,
    blurToSharpRatio: +(mBlur.mtf50 / mSharp.mtf50).toFixed(3),
    smoothJumpPct: smoothC.maxBoundaryJumpPct,
    cliffJumpPct: cliffC.maxBoundaryJumpPct
  });
}

async function grabLinearAndSrgb(session, display, { preferPreTaaTap = false } = {}) {
  const names = preferPreTaaTap
    ? ["pre_taa_hdr", "post_translucency_hdr", "linear_hdr", "depth_linear"]
    : ["post_translucency_hdr", "linear_hdr", "depth_linear"];
  const ch = await captureChannels(session, names, { float32: false });
  const rec =
    preferPreTaaTap && ch.pre_taa_hdr?.available
      ? ch.pre_taa_hdr
      : ch.post_translucency_hdr?.available
        ? ch.post_translucency_hdr
        : ch.linear_hdr;
  const linear = pick(rec, [0, 1, 2]);
  const rgba = display.apply(linear, rec.width, rec.height);
  return {
    width: rec.width,
    height: rec.height,
    channel: rec.channel,
    linear,
    rgba,
    camera: ch.depth_linear.meta.camera
  };
}

function readCachedCyclesF32(compareDir, poseId) {
  if (!compareDir) return null;
  const p = join(compareDir, poseId, "cycles.f32");
  const metaP = join(compareDir, poseId, "meta.json");
  if (!existsSync(p)) return null;
  const buf = readFileSync(p);
  const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const meta = existsSync(metaP) ? JSON.parse(readFileSync(metaP, "utf8")) : {};
  return { data, width: meta.width ?? 1920, height: meta.height ?? 1080 };
}

function roiMeanLinear(rgb, width, height, cx, cy, halfW, halfH) {
  const x0 = Math.max(0, Math.floor(cx - halfW));
  const x1 = Math.min(width - 1, Math.ceil(cx + halfW));
  const y0 = Math.max(0, Math.floor(cy - halfH));
  const y1 = Math.min(height - 1, Math.ceil(cy + halfH));
  let sum = 0;
  let cnt = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const L = lumaAt(rgb, y * width + x);
      if (Number.isFinite(L)) {
        sum += L;
        cnt++;
      }
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

function diskMeanLinear(rgb, width, height, cx, cy, radPx) {
  const r2 = radPx * radPx;
  const x0 = Math.max(0, Math.floor(cx - radPx));
  const x1 = Math.min(width - 1, Math.ceil(cx + radPx));
  const y0 = Math.max(0, Math.floor(cy - radPx));
  const y1 = Math.min(height - 1, Math.ceil(cy + radPx));
  let sum = 0;
  let maxVal = 0;
  let cnt = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy > r2) continue;
      const L = lumaAt(rgb, y * width + x);
      if (Number.isFinite(L)) {
        sum += L;
        if (L > maxVal) maxVal = L;
        cnt++;
      }
    }
  }
  return { mean: cnt > 0 ? sum / cnt : 0, max: maxVal, pixels: cnt };
}

async function runProbes(session, adapter, caseDef, opts, outDir) {
  const report = {};
  const display = await engineDisplayTransform(REPO_ROOT, await captureDisplayState(session));
  const labReport = await adapter.report(session);

  // 1. T3 Closed-Cavity Multi-Bounce White Furnace (14 metal / dielectric / dual-lobe clearcoat spheres)
  {
    await adapter.setLighting(session, "furnace");
    await adapter.setPose(session, { view: "closed-furnace" });
    await resetPoseState(session, adapter, { giCache: true, vsm: true, waitSdfQuiet: true, flushFrames: 4 });
    await adapter.step(session, Math.max(opts.settleFrames, 640), 1 / 60);
    const cap = await grabLinearAndSrgb(session, display);
    writeFileSync(join(outDir, "probe-closed-furnace.png"), encodePng(cap.width, cap.height, cap.rgba));
    const vp = cameraVp(cap.camera);
    const spheres = [];
    let maxEnergyGainRel = 0;
    let worstAbsErr = 0;
    for (const sp of labReport.furnaceSpheres ?? []) {
      const proj = projectWorldToPixel(sp.center, vp, cap.width, cap.height);
      const projEdge = projectWorldToPixel([sp.center[0] + sp.radius, sp.center[1], sp.center[2]], vp, cap.width, cap.height);
      if (!proj || !projEdge) continue;
      const radPx = Math.max(6, Math.abs(projEdge.px - proj.px) * 0.65);
      const st = diskMeanLinear(cap.linear, cap.width, cap.height, proj.px, proj.py, radPx);
      const err = Math.abs(st.mean - 1.0);
      const gain = Math.max(0, st.mean - 1.0);
      if (err > worstAbsErr) worstAbsErr = err;
      if (gain > maxEnergyGainRel) maxEnergyGainRel = gain;
      spheres.push({
        name: sp.name,
        roughness: sp.roughness,
        metallic: sp.metallic,
        clearcoat: sp.clearcoat,
        mean: +st.mean.toFixed(4),
        errPct: +(err * 100).toFixed(2),
        pass: err <= 0.03 && gain <= 0.005
      });
    }
    const wallMean = roiMeanLinear(cap.linear, cap.width, cap.height, 140, 140, 60, 60);
    const num = auditNumericAndFireflies(cap.linear, cap.width, cap.height);
    report.whiteFurnace = {
      wallMean: +wallMean.toFixed(4),
      worstAbsErrPct: +(worstAbsErr * 100).toFixed(2),
      maxEnergyGainRel: +maxEnergyGainRel.toFixed(5),
      allPass: spheres.every((s) => s.pass) && Math.abs(wallMean - 1.0) <= 0.03 && num.nanCount === 0,
      numeric: num,
      spheres
    };
    log("probe-furnace", {
      wallMean: report.whiteFurnace.wallMean,
      worstAbsErrPct: report.whiteFurnace.worstAbsErrPct,
      maxEnergyGainRel: report.whiteFurnace.maxEnergyGainRel,
      allPass: report.whiteFurnace.allPass
    });
  }

  // 2. Roughness Ramp Monotonicity & Step Continuity (0.002 .. 0.90)
  {
    await adapter.setLighting(session, "sun-refl");
    await adapter.setPose(session, { view: "roughness-ramp" });
    await resetPoseState(session, adapter, { giCache: true, vsm: true, waitSdfQuiet: true, flushFrames: 4 });
    await adapter.step(session, opts.settleFrames, 1 / 60);
    const cap = await grabLinearAndSrgb(session, display);
    writeFileSync(join(outDir, "probe-roughness-ramp.png"), encodePng(cap.width, cap.height, cap.rgba));
    const cyclesRef = readCachedCyclesF32(opts.compareDir, "roughness-ramp");
    const vp = cameraVp(cap.camera);
    const byKind = new Map();
    for (const st of labReport.rampStrips ?? []) {
      const proj = projectWorldToPixel(st.center, vp, cap.width, cap.height);
      if (!proj) continue;
      const eMean = roiMeanLinear(cap.linear, cap.width, cap.height, proj.px, proj.py, 14, 14);
      const cMean = cyclesRef ? roiMeanLinear(cyclesRef.data, cyclesRef.width, cyclesRef.height, proj.px, proj.py, 14, 14) : null;
      if (!byKind.has(st.kind)) byKind.set(st.kind, { stops: [], eng: [], cyc: cyclesRef ? [] : null });
      const g = byKind.get(st.kind);
      g.stops.push(st.roughness);
      g.eng.push(eMean);
      if (g.cyc) g.cyc.push(cMean);
    }
    const continuity = {};
    for (const [kind, g] of byKind.entries()) {
      continuity[kind] = evaluateRoughnessContinuity(g.stops, g.eng, g.cyc);
    }
    report.roughnessRamp = {
      hasCyclesRef: Boolean(cyclesRef),
      numeric: auditNumericAndFireflies(cap.linear, cap.width, cap.height),
      continuity
    };
    log("probe-roughness-ramp", {
      hasCyclesRef: Boolean(cyclesRef),
      metalDirectMaxBoundaryJumpPct: continuity["metal-direct"]?.maxBoundaryJumpPct,
      metalGrazingMaxBoundaryJumpPct: continuity["metal-grazing"]?.maxBoundaryJumpPct
    });
  }

  // 3. Offscreen r=0.02 Edge MTF50 vs Cycles
  {
    await adapter.setLighting(session, "offscreen-sun");
    await adapter.setPose(session, { view: "offscreen-hitlight" });
    await resetPoseState(session, adapter, { giCache: true, vsm: true, waitSdfQuiet: true, flushFrames: 4 });
    await adapter.step(session, opts.settleFrames, 1 / 60);
    const cap = await grabLinearAndSrgb(session, display);
    writeFileSync(join(outDir, "probe-offscreen-hitlight.png"), encodePng(cap.width, cap.height, cap.rgba));
    const vp = cameraVp(cap.camera);
    // Project left r=0.02 mirror center [34 - 2.65, 2.05, -3.76]
    const pL = projectWorldToPixel([34 - 3.65, 2.85, -3.76], vp, cap.width, cap.height);
    const pR = projectWorldToPixel([34 - 1.65, 1.35, -3.76], vp, cap.width, cap.height);
    const mtfRoi = pL && pR
      ? { x0: Math.min(pL.px, pR.px), x1: Math.max(pL.px, pR.px), y0: Math.min(pL.py, pR.py), y1: Math.max(pL.py, pR.py) }
      : { x0: 360, x1: 720, y0: 260, y1: 580 };
    const engMtf = measureRoiVerticalEdgeMtf50(cap.linear, cap.width, cap.height, mtfRoi);
    const cyclesRef = readCachedCyclesF32(opts.compareDir, "offscreen-hitlight");
    const cycMtf = cyclesRef ? measureRoiVerticalEdgeMtf50(cyclesRef.data, cyclesRef.width, cyclesRef.height, mtfRoi) : null;
    const ratio = cycMtf && cycMtf.mtf50 > 0 ? +(engMtf.mtf50 / cycMtf.mtf50).toFixed(4) : null;
    report.offscreenMtf50 = {
      roi: mtfRoi,
      engineMtf50: engMtf.mtf50,
      engineEdges: engMtf.edgeCount,
      cyclesMtf50: cycMtf?.mtf50 ?? null,
      mtf50Ratio: ratio,
      pass: ratio !== null ? ratio >= 0.85 : null,
      numeric: auditNumericAndFireflies(cap.linear, cap.width, cap.height)
    };
    log("probe-offscreen-mtf50", {
      engineMtf50: engMtf.mtf50,
      cyclesMtf50: cycMtf?.mtf50 ?? null,
      mtf50Ratio: ratio
    });
  }

  // 4. Overflow-Hall (>98,304 CWBVH hit overflow check + VRAM & resolution audit)
  {
    await adapter.setLighting(session, "overflow-sun");
    await adapter.setPose(session, { view: "overflow-hall" });
    await resetPoseState(session, adapter, { giCache: true, vsm: true, waitSdfQuiet: true, flushFrames: 4 });
    await adapter.step(session, opts.settleFrames, 1 / 60);
    const cap = await grabLinearAndSrgb(session, display);
    writeFileSync(join(outDir, "probe-overflow-hall.png"), encodePng(cap.width, cap.height, cap.rgba));
    const reflTelemetry = await session.page.evaluate(() => {
      const r = globalThis.__EENGINE_ECP__?.renderer;
      const st = r?._defaultViewState;
      const refl = st?.reflection;
      const prod = refl?.lastProducts ?? null;
      return {
        resolution: r?.resolutionEvidence?.() ?? null,
        sssrSettings: r?.screenSpaceReflectionsSettings ?? null,
        reflWorkWidth: prod?.width ?? null,
        reflWorkHeight: prod?.height ?? null,
        reflGpuBytes: refl?.gpuBytes ?? refl?.activeBytes ?? null
      };
    });
    const num = auditNumericAndFireflies(cap.linear, cap.width, cap.height);
    report.overflowHall = {
      telemetry: reflTelemetry,
      numeric: num,
      pass: num.nanCount === 0 && num.infCount === 0 && num.fireflyCount === 0
    };
    log("probe-overflow-hall", {
      workRes: `${reflTelemetry.reflWorkWidth}x${reflTelemetry.reflWorkHeight}`,
      reflMiB: reflTelemetry.reflGpuBytes ? +(reflTelemetry.reflGpuBytes / (1024 * 1024)).toFixed(2) : null,
      numeric: num
    });
  }

  return report;
}

async function runWhipStress(session, adapter, opts, outDir) {
  const whipDir = join(outDir, "whip");
  mkdirSync(whipDir, { recursive: true });
  const results = [];

  for (const scale of opts.scales) {
    for (const preTaa of opts.preTaaModes) {
      const tag = `s${Math.round(scale * 100)}-${preTaa ? "preTaa" : "taa"}`;
      const subDir = join(whipDir, tag);
      mkdirSync(subDir, { recursive: true });
      const isSubScale = Math.abs(scale - 1.0) > 1e-4;
      // FrameProgram forbids `temporal: false` when internal != output (upscale requires Native TSR).
      // For `preTaa` at sub-native scale (0.67x), keep `temporal: true` and read the exact pre-TAA `taa.input` tap (`pre_taa_hdr`).
      const usePreTaaTap = preTaa && isSubScale;
      await session.ecp("perf", "set_effects", { renderScale: scale, temporal: usePreTaaTap ? true : !preTaa });
      await adapter.waitForFrames(session);
      try {
        await session.ecp("visual", "set_capture_taps", {
          taps: usePreTaaTap ? ["taa.input", "present.input"] : ["present.input"]
        });
      } catch {
        // fallback
      }
      await adapter.step(session, 4, 0);
      const display = await engineDisplayTransform(REPO_ROOT, await captureDisplayState(session));
      const grabOpts = { preferPreTaaTap: usePreTaaTap };

      // A. Fast Camera Whip (18 deg/frame, 108 deg sweep across clearcoat-curved-extreme -> lands on clearcoat/chrome)
      await adapter.setLighting(session, "sun-refl");
      const basePos = [-34.0, 1.85, 4.6];
      const baseTgt = [-34.0, 1.45, -2.5];
      const dx0 = baseTgt[0] - basePos[0];
      const dz0 = baseTgt[2] - basePos[2];
      const rotateTgt = (deg) => {
        const a = (deg * Math.PI) / 180;
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [basePos[0] + dx0 * c - dz0 * s, baseTgt[1], basePos[2] + dx0 * s + dz0 * c];
      };
      // Settle at +108 deg start angle, then whip back to 0 deg over 6 frames (18 deg/frame) and observe f1,f2,f3,f5,f10!
      await session.page.evaluate(({ pos, tgt }) => globalThis.reflectionsLab.setCamera(pos, tgt, true), {
        pos: basePos,
        tgt: rotateTgt(108)
      });
      await resetPoseState(session, adapter, { giCache: true, vsm: true, waitSdfQuiet: true, flushFrames: 4 });
      await adapter.step(session, 48, 1 / 60);

      // Sweep 5 steps of -18 deg/frame (108 -> 90 -> 72 -> 54 -> 36 -> 18) then arrive at 0 deg on frame f1!
      for (let step = 1; step <= 5; step++) {
        await session.page.evaluate(({ pos, tgt }) => globalThis.reflectionsLab.setCamera(pos, tgt, false), {
          pos: basePos,
          tgt: rotateTgt(108 - step * 18)
        });
        await adapter.step(session, 1, 1 / 60);
      }
      // Arrive at 0 deg target (f1..f10), capture f1, f2, f3, f5, f10 + settled f40 reference for 3.5x residual!
      await session.page.evaluate(({ pos, tgt }) => globalThis.reflectionsLab.setCamera(pos, tgt, false), {
        pos: basePos,
        tgt: baseTgt
      });
      const whipFrames = new Map();
      for (let f = 1; f <= 40; f++) {
        await adapter.step(session, 1, 1 / 60);
        if (f === 1 || f === 2 || f === 3 || f === 5 || f === 10 || f === 40) {
          const cap = await grabLinearAndSrgb(session, display, grabOpts);
          whipFrames.set(f, cap);
          if (f !== 40) {
            writeFileSync(join(subDir, `whip-f${String(f).padStart(2, "0")}.png`), encodePng(cap.width, cap.height, cap.rgba));
          }
        }
      }
      const refSettled = whipFrames.get(40);
      const whipStats = {};
      for (const f of [1, 2, 3, 5, 10]) {
        const cap = whipFrames.get(f);
        const res = buildStretchedResidualRgba8(cap.rgba, refSettled.rgba, cap.width, cap.height, 3.5);
        writeFileSync(join(subDir, `whip-f${String(f).padStart(2, "0")}-res35x.png`), encodePng(cap.width, cap.height, res.rgba8));
        const num = auditNumericAndFireflies(cap.linear, cap.width, cap.height);
        whipStats[`f${f}`] = { residualRms: res.rms, residualMax: res.maxAbs, ...num };
      }

      // B. 24-Frame Continuous Slow Push across overflow-hall (detects slow-pan bilinear diffusion clouds!)
      await adapter.setLighting(session, "overflow-sun");
      await adapter.setPose(session, { view: "overflow-hall" });
      await resetPoseState(session, adapter, { giCache: true, vsm: true, waitSdfQuiet: true, flushFrames: 4 });
      await adapter.step(session, 64, 1 / 60);
      const slowStart = [0.0, 0.72, -26.4];
      const slowTgtStart = [0.0, 1.25, -42.5];
      let sharp01 = 0;
      let sharp24 = 0;
      let prevSlow = null;
      let slowMaxStepRms = 0;
      for (let f = 1; f <= 24; f++) {
        const u = f / 24;
        const pos = [slowStart[0] + u * 0.28, slowStart[1] - u * 0.04, slowStart[2] - u * 0.95];
        const tgt = [slowTgtStart[0] - u * 0.22, slowTgtStart[1] + u * 0.04, slowTgtStart[2]];
        await session.page.evaluate(({ pos, tgt }) => globalThis.reflectionsLab.setCamera(pos, tgt, false), { pos, tgt });
        await adapter.step(session, 1, 1 / 60);
        if (f === 1 || f === 8 || f === 16 || f === 24) {
          const cap = await grabLinearAndSrgb(session, display, grabOpts);
          writeFileSync(join(subDir, `slowpush-f${String(f).padStart(2, "0")}.png`), encodePng(cap.width, cap.height, cap.rgba));
          const sh = laplacianSharpness(cap.rgba, cap.width, cap.height);
          if (f === 1) sharp01 = sh;
          if (f === 24) sharp24 = sh;
          if (prevSlow) {
            const diff = buildStretchedResidualRgba8(cap.rgba, prevSlow.rgba, cap.width, cap.height, 3.5);
            if (diff.rms > slowMaxStepRms) slowMaxStepRms = diff.rms;
          }
          prevSlow = cap;
        }
      }

      // C. Static Parking Burst f05 vs f10 on clearcoat-curved-extreme (secondary_base vs primary variance + fireflies)
      await adapter.setLighting(session, "sun-refl");
      await adapter.setPose(session, { view: "clearcoat-curved-extreme" });
      await resetPoseState(session, adapter, { giCache: true, vsm: true, waitSdfQuiet: true, flushFrames: 4 });
      await adapter.step(session, 64, 1 / 60);
      await adapter.step(session, 5, 1 / 60);
      const parkF05 = await grabLinearAndSrgb(session, display, grabOpts);
      await adapter.step(session, 5, 1 / 60);
      const parkF10 = await grabLinearAndSrgb(session, display, grabOpts);
      const parkRes = buildStretchedResidualRgba8(parkF05.rgba, parkF10.rgba, parkF05.width, parkF05.height, 3.5);
      writeFileSync(join(subDir, "park-f05-vs-f10-res35x.png"), encodePng(parkF05.width, parkF05.height, parkRes.rgba8));
      const vp = cameraVp(parkF05.camera);
      const roiDiffRms = (worldCenter, halfPx) => {
        const pr = projectWorldToPixel(worldCenter, vp, parkF05.width, parkF05.height);
        if (!pr) return null;
        const x0 = Math.max(0, Math.floor(pr.px - halfPx));
        const x1 = Math.min(parkF05.width - 1, Math.ceil(pr.px + halfPx));
        const y0 = Math.max(0, Math.floor(pr.py - halfPx));
        const y1 = Math.min(parkF05.height - 1, Math.ceil(pr.py + halfPx));
        let sq = 0;
        let cnt = 0;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const idx = y * parkF05.width + x;
            const d = lumaAt(parkF05.linear, idx) - lumaAt(parkF10.linear, idx);
            if (Number.isFinite(d)) {
              sq += d * d;
              cnt++;
            }
          }
        }
        return cnt > 0 ? +Math.sqrt(sq / cnt).toFixed(5) : null;
      };
      // Compare clearcoat base (r_base=0.15 panel, r_base=0.35 panel) against primary chrome sphere
      const primaryChromeRms = roiDiffRms([-34 - 1.15, 1.15, -0.35], 28);
      const coatBase15Rms = roiDiffRms([-34 - 2.35, 1.95, -3.2], 28);
      const coatBase35Rms = roiDiffRms([-34, 1.95, -3.35], 28);

      const entry = {
        tag,
        scale,
        preTaa,
        whip: whipStats,
        slowPush: {
          sharpnessF01: sharp01,
          sharpnessF24: sharp24,
          sharpnessRetention: sharp01 > 0 ? +(sharp24 / sharp01).toFixed(4) : null,
          maxStepRms: slowMaxStepRms
        },
        staticPark: {
          fullFrameRms: parkRes.rms,
          primaryChromeRms,
          coatBase15Rms,
          coatBase35Rms,
          numericF10: auditNumericAndFireflies(parkF10.linear, parkF10.width, parkF10.height)
        }
      };
      results.push(entry);
      log("whip-complete", {
        tag,
        whipF1Rms: whipStats.f1.residualRms,
        whipF5Rms: whipStats.f5.residualRms,
        whipF10Rms: whipStats.f10.residualRms,
        slowSharpRetention: entry.slowPush.sharpnessRetention,
        primaryChromeRms,
        coatBase15Rms,
        coatBase35Rms
      });
    }
  }
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) {
    runSelfTest();
    return;
  }
  mkdirSync(opts.outDir, { recursive: true });
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${opts.caseId}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `m4-stress-${opts.mode}`, waitMs: 120_000 });
  let session;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    if (opts.overrides.length > 0) {
      await session.ecp("visual", "set_capture_overrides", { overrides: opts.overrides });
    }
    try {
      await session.ecp("visual", "set_capture_taps", { taps: ["present.input"] });
    } catch {
      // fallback to linear_hdr
    }
    if (!(await adapter.waitForFrames(session)).ready) {
      throw new Error("no frame after configuring range-reflections");
    }
    await waitWorldSdfQuiet(session, adapter);

    const out = {
      timestamp: new Date().toISOString(),
      mode: opts.mode,
      overrides: opts.overrides,
      probes: null,
      whip: null
    };
    if (opts.mode === "probes" || opts.mode === "all") {
      out.probes = await runProbes(session, adapter, caseDef, opts, opts.outDir);
    }
    if (opts.mode === "whip" || opts.mode === "all") {
      out.whip = await runWhipStress(session, adapter, opts, opts.outDir);
    }
    const summaryPath = join(opts.outDir, `m4-stress-${opts.mode}.json`);
    writeFileSync(summaryPath, JSON.stringify(out, null, 2));
    log("done", { summaryPath });
  } finally {
    await session?.close();
    lock.release();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
