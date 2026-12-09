// Physical-truth detectors (render diagnostics v3, D4 merged card, part A). The truth is a T1 Cycles render of
// the same scene description, camera and lighting (oracles/t1-cycles). All three detectors compare the engine's
// linear HDR against the truth inside an evaluation mask (geometry round-trip OK, non-background, non-emissive):
//   - blockiness  (S2): piecewise-constant block structure on glossy receivers that the truth does not have;
//   - dark-hole   (S4): connected regions with far less energy than the truth (dead dark areas, black contacts);
//   - energy-roi  (S3/S4): over-energy regions (light leaks, isolated bright spots) and per-ROI log bias.
// Ratios are taken on box-filtered luminance so Monte-Carlo residual noise in the truth cannot create findings.
import { connectedComponents, percentile } from "../lib/raster.mjs";
import { luminance } from "./numeric.mjs";

export const PHYSICAL_DEFAULTS = Object.freeze({
  // shared
  floorRel: 0.03, // luminance floor relative to the truth median (below: too dark to judge ratios)
  epsRel: 0.01, // ratio epsilon relative to the truth median
  // dark-hole
  darkRadius: 3,
  darkLog2: -1.0, // engine < 50 % of truth
  blackRel: 0.05, // engine < 5 % of truth = "black hole" subset
  darkMinArea: 48,
  // energy-roi
  leakRadius: 1,
  leakLog2: 1.0, // engine > 200 % of truth
  leakMinArea: 12,
  maxFindings: 10,
  // blockiness
  tile: 32,
  periods: [2, 4, 8],
  minCoverage: 0.7,
  minStep: 0.006, // mean boundary step in tonemapped luminance below which a tile is flat
  blockScore: 1.8,
  // blockiness, irregular mosaic (world-space / fallback blocks are not screen-periodic): straight runs of
  // 1-px sharp steps in the engine that the truth has no step near
  stepMin: 0.3, // log2 luminance step (each image against its own median, so a global bias cannot hide blocks)
  stepEpsRel: 0.05, // log floor relative to the image's own ROI median
  stepSharpness: 2.5, // step / max(neighbouring steps along the same axis)
  stepSpan: 2, // px over which a step is measured (TAA / upsampling widen block edges to 2-3 px)
  stepRun: 6, // min straight run length (px) perpendicular to the step
  stepRunDensity: 0.02 // excess run px per judged tile px
});

const round = (v, d = 4) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);

function lumPlane(rgb, n) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.max(0, luminance(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]));
  return out;
}

/** Mask-normalised box filter (separable, summed-area free; radius small). */
export function maskedBox(values, mask, width, height, r) {
  if (r <= 0) return Float32Array.from(values);
  const n = width * height;
  const tmpV = new Float32Array(n), tmpW = new Float32Array(n), out = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let s = 0, w = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(width - 1, x + r); k++) {
        const j = y * width + k;
        if (mask[j]) { s += values[j]; w++; }
      }
      tmpV[y * width + x] = s; tmpW[y * width + x] = w;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let s = 0, w = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(height - 1, y + r); k++) {
        const j = k * width + x;
        s += tmpV[j]; w += tmpW[j];
      }
      out[y * width + x] = w > 0 ? s / w : 0;
    }
  }
  return out;
}

function median(values, mask, step = 5) {
  const v = [];
  for (let i = 0; i < values.length; i += step) if (!mask || mask[i]) v.push(values[i]);
  v.sort((a, b) => a - b);
  return v.length ? v[v.length >> 1] : 0;
}

/** Shared prep: luminance, truth median, filtered log2 ratio at a radius. */
export function energyRatio({ width, height, engine, truth, mask }, radius, o = PHYSICAL_DEFAULTS) {
  const n = width * height;
  const eL = lumPlane(engine, n), tL = lumPlane(truth, n);
  const tMed = Math.max(median(tL, mask), 1e-6);
  const eB = maskedBox(eL, mask, width, height, radius), tB = maskedBox(tL, mask, width, height, radius);
  const eps = o.epsRel * tMed, floor = o.floorRel * tMed;
  const ratio = new Float32Array(n), judged = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    ratio[i] = Math.log2((eB[i] + eps) / (tB[i] + eps));
    if (Math.max(eB[i], tB[i]) >= floor) judged[i] = 1;
  }
  return { eL, tL, eB, tB, ratio, judged, tMed, floor };
}

function componentFindings(kind, comps, ratio, mask, width, extra = () => ({})) {
  return comps.map((c) => {
    const [x0, y0, x1, y1] = c.bbox;
    let s = 0, k = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = y * width + x; if (mask[i]) { s += ratio[i]; k++; } }
    return { kind, score: c.area, bbox: c.bbox, detail: { areaPx: c.area, meanLog2Ratio: round(k ? s / k : 0, 3), ...extra(c) } };
  });
}

/** S4: under-energy connected regions; `black` = engine luminance below blackRel of the truth. */
export function detectDarkHoles(input, options = {}) {
  const o = { ...PHYSICAL_DEFAULTS, ...options };
  const { width, height, mask } = input;
  const n = width * height;
  const r = energyRatio(input, o.darkRadius, o);
  const hole = new Uint8Array(n), black = new Uint8Array(n);
  let judgedPx = 0, holePx = 0, blackPx = 0;
  for (let i = 0; i < n; i++) {
    if (!r.judged[i] || r.tB[i] < r.floor) continue;
    judgedPx++;
    if (r.ratio[i] < o.darkLog2) { hole[i] = 1; holePx++; }
    if (r.eB[i] < o.blackRel * r.tB[i]) { black[i] = 1; blackPx++; }
  }
  const comps = connectedComponents(hole, width, height, { minArea: o.darkMinArea, maxComponents: 64 });
  const findings = componentFindings("dark-hole", comps.slice(0, o.maxFindings), r.ratio, hole, width, (c) => {
    let b = 0;
    const [x0, y0, x1, y1] = c.bbox;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) b += black[y * width + x];
    return { blackPx: b };
  });
  return {
    metrics: {
      judgedPx,
      darkHoleAreaFraction: round(judgedPx ? holePx / judgedPx : 0, 5),
      darkHoleMaxComponentPx: comps[0]?.area ?? 0,
      blackPx
    },
    findings,
    maps: { ratio: r.ratio, hole, black }
  };
}

/**
 * S3 / S4 energy accounting: over-energy components at a fine radius (thin wall-root lines survive), global
 * log bias, and per-ROI bias for ROIs declared by the case as normalised [x0, y0, x1, y1] boxes.
 */
export function detectEnergyRoi(input, options = {}) {
  const o = { ...PHYSICAL_DEFAULTS, ...options };
  const { width, height, mask, rois = [] } = input;
  const n = width * height;
  const r = energyRatio(input, o.leakRadius, o);
  const over = new Uint8Array(n);
  const vals = [];
  let judgedPx = 0, overPx = 0, underPx = 0;
  for (let i = 0; i < n; i++) {
    if (!r.judged[i]) continue;
    judgedPx++;
    if (i % 3 === 0) vals.push(r.ratio[i]);
    if (r.ratio[i] > o.leakLog2) { over[i] = 1; overPx++; }
    else if (r.ratio[i] < -o.leakLog2) underPx++;
  }
  const comps = connectedComponents(over, width, height, { minArea: o.leakMinArea, maxComponents: 64 });
  const findings = componentFindings("bright-leak", comps.slice(0, o.maxFindings), r.ratio, over, width);
  const roi = rois.map((q) => {
    const [x0, y0, x1, y1] = [Math.floor(q.box[0] * width), Math.floor(q.box[1] * height), Math.ceil(q.box[2] * width) - 1, Math.ceil(q.box[3] * height) - 1];
    const v = [];
    let e = 0, t = 0;
    for (let y = Math.max(0, y0); y <= Math.min(height - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(width - 1, x1); x++) {
        const i = y * width + x;
        if (!r.judged[i]) continue;
        v.push(r.ratio[i]); e += r.eL[i]; t += r.tL[i];
      }
    }
    v.sort((a, b) => a - b);
    return { id: q.id, seed: q.seed ?? null, px: v.length, medianLog2: round(v.length ? v[v.length >> 1] : NaN, 3), meanEnergyLog2: round(t > 0 ? Math.log2((e + 1e-9) / t) : NaN, 3) };
  });
  vals.sort((a, b) => a - b);
  const roiAbs = roi.filter((q) => q.px > 50).map((q) => Math.abs(q.medianLog2));
  return {
    metrics: {
      judgedPx,
      biasLog2Median: round(vals.length ? vals[vals.length >> 1] : 0, 3),
      overAreaFraction: round(judgedPx ? overPx / judgedPx : 0, 5),
      underAreaFraction: round(judgedPx ? underPx / judgedPx : 0, 5),
      brightLeakMaxComponentPx: comps[0]?.area ?? 0,
      roiMaxAbsLog2: round(roiAbs.length ? Math.max(...roiAbs) : 0, 3)
    },
    rois: roi,
    findings,
    maps: { ratio: r.ratio, over }
  };
}

function toneLum(rgb, n, exposure) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const l = Math.max(0, luminance(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]) * exposure);
    out[i] = Number.isFinite(l) ? l / (1 + l) : 1;
  }
  return out;
}

/**
 * Periodic boundary energy of one tile: for each period P and phase, mean |step| across the boundary columns
 * (rows); ratio = best phase / mean over phases. Block-constant content with period P gives ratio P, smooth
 * content gives ~1. Returns the best (ratio, period, axis, step).
 */
export function tileBlockiness(L, width, x0, y0, tile, mask, periods) {
  let best = { ratio: 1, period: 0, step: 0 };
  for (const P of periods) {
    for (const axis of [0, 1]) {
      const sum = new Float64Array(P), cnt = new Float64Array(P);
      for (let y = y0; y < y0 + tile - (axis === 1 ? 1 : 0); y++) {
        for (let x = x0; x < x0 + tile - (axis === 0 ? 1 : 0); x++) {
          const i = y * width + x, j = axis === 0 ? i + 1 : i + width;
          if (!mask[i] || !mask[j]) continue;
          const ph = ((axis === 0 ? x : y) + 1) % P;
          sum[ph] += Math.abs(L[j] - L[i]); cnt[ph]++;
        }
      }
      let maxMean = 0, tot = 0, k = 0;
      for (let p = 0; p < P; p++) {
        if (!cnt[p]) continue;
        const m = sum[p] / cnt[p];
        tot += m; k++;
        if (m > maxMean) maxMean = m;
      }
      if (k < P) continue;
      const ratio = tot > 0 ? maxMean / (tot / k) : 1;
      if (ratio > best.ratio) best = { ratio, period: P, axis, step: maxMean };
    }
  }
  return best;
}

/** S2: tiles whose block structure (vs. the truth's) exceeds blockScore, restricted to the glossy mask. */
export function detectBlockiness({ width, height, engine, truth, mask, glossy }, options = {}) {
  const o = { ...PHYSICAL_DEFAULTS, ...options };
  const n = width * height;
  const roiMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) roiMask[i] = mask[i] && (glossy ? glossy[i] : 1) ? 1 : 0;
  // Common exposure from the truth so both images use the same tone curve.
  const tLum = lumPlane(truth, n);
  const exposure = 0.18 / Math.max(median(tLum, roiMask), 1e-6);
  const E = toneLum(engine, n, exposure), T = toneLum(truth, n, exposure);
  const engRuns = stepRuns(logPlane(engine, n, roiMask, o.stepEpsRel), width, height, roiMask, o);
  const truthNear = dilate(sharpSteps(logPlane(truth, n, roiMask, o.stepEpsRel), width, height, roiMask, o), width, height, 1);
  const tw = Math.floor(width / o.tile), th = Math.floor(height / o.tile);
  const tileMask = new Uint8Array(tw * th), scores = [], densities = [];
  const tiles = [];
  let judgedTiles = 0;
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      const x0 = tx * o.tile, y0 = ty * o.tile;
      let cov = 0, excess = 0;
      for (let y = y0; y < y0 + o.tile; y++) for (let x = x0; x < x0 + o.tile; x++) {
        const i = y * width + x;
        cov += roiMask[i];
        if (engRuns[i] && !truthNear[i]) excess++;
      }
      if (cov < o.minCoverage * o.tile * o.tile) continue;
      judgedTiles++;
      const be = tileBlockiness(E, width, x0, y0, o.tile, roiMask, o.periods);
      const bt = tileBlockiness(T, width, x0, y0, o.tile, roiMask, o.periods);
      const score = be.step >= o.minStep ? be.ratio / Math.max(bt.ratio, 1) : 1;
      const density = excess / cov;
      scores.push(score);
      densities.push(density);
      if (score > o.blockScore || density >= o.stepRunDensity) {
        tileMask[ty * tw + tx] = 1;
        tiles.push({ tx, ty, score: round(score, 3), period: score > o.blockScore ? be.period : 0, truthRatio: round(bt.ratio, 3), stepDensity: round(density, 4) });
      }
    }
  }
  const comps = connectedComponents(tileMask, tw, th, { minArea: 1, maxComponents: 64 });
  const findings = comps.slice(0, o.maxFindings).map((c) => {
    const [a, b, cc, d] = c.bbox;
    const inside = tiles.filter((t) => t.tx >= a && t.tx <= cc && t.ty >= b && t.ty <= d);
    const periodVotes = {};
    for (const t of inside) periodVotes[t.period] = (periodVotes[t.period] ?? 0) + 1;
    const period = Number(Object.entries(periodVotes).sort((x, y) => y[1] - x[1])[0]?.[0] ?? 0);
    return { kind: "blockiness", score: c.area, bbox: [a * o.tile, b * o.tile, (cc + 1) * o.tile - 1, (d + 1) * o.tile - 1], detail: { tiles: c.area, periodPx: period, maxScore: Math.max(...inside.map((t) => t.score)), maxStepDensity: Math.max(...inside.map((t) => t.stepDensity)) } };
  });
  return {
    metrics: {
      judgedTiles,
      blockTiles: tiles.length,
      blockMaxComponentTiles: comps[0]?.area ?? 0,
      blockScoreP99: round(scores.length ? percentile(scores, 99) : 1, 3),
      blockStepDensityP99: round(densities.length ? percentile(densities, 99) : 0, 4)
    },
    findings,
    maps: { tileMask, tw, th, tile: o.tile, stepRuns: engRuns }
  };
}

/** 1-px sharp steps: bit 1 = step between x and x+1, bit 2 = between y and y+1 (both pixels in mask). */
function logPlane(rgb, n, mask, epsRel) {
  const l = lumPlane(rgb, n);
  const eps = Math.max(epsRel * median(l, mask), 1e-6);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.log2(l[i] + eps);
  return out;
}

export function sharpSteps(L, width, height, mask, o = PHYSICAL_DEFAULTS) {
  const out = new Uint8Array(width * height);
  const d = (i, j) => (mask[i] && mask[j] ? Math.abs(L[j] - L[i]) : 0);
  const s1 = Math.max(1, o.stepSpan ?? 1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!mask[i]) continue;
      if (x + s1 < width) {
        const s = d(i, i + s1);
        if (s >= o.stepMin) {
          const nb = Math.max(x >= s1 ? d(i - s1, i) : 0, x + 2 * s1 < width ? d(i + s1, i + 2 * s1) : 0, o.stepMin * 0.25);
          if (s >= o.stepSharpness * nb) out[i] |= 1;
        }
      }
      if (y + s1 < height) {
        const s = d(i, i + s1 * width);
        if (s >= o.stepMin) {
          const nb = Math.max(y >= s1 ? d(i - s1 * width, i) : 0, y + 2 * s1 < height ? d(i + s1 * width, i + 2 * s1 * width) : 0, o.stepMin * 0.25);
          if (s >= o.stepSharpness * nb) out[i] |= 2;
        }
      }
    }
  }
  return out;
}

/** Pixels on straight runs (>= stepRun) of sharp steps: x-steps running vertically, y-steps horizontally. */
export function stepRuns(L, width, height, mask, o = PHYSICAL_DEFAULTS) {
  const s = sharpSteps(L, width, height, mask, o);
  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    let start = -1;
    for (let y = 0; y <= height; y++) {
      const on = y < height && (s[y * width + x] & 1);
      if (on && start < 0) start = y;
      if (!on && start >= 0) { if (y - start >= o.stepRun) for (let k = start; k < y; k++) out[k * width + x] = 1; start = -1; }
    }
  }
  for (let y = 0; y < height; y++) {
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const on = x < width && (s[y * width + x] & 2);
      if (on && start < 0) start = x;
      if (!on && start >= 0) { if (x - start >= o.stepRun) for (let k = start; k < x; k++) out[y * width + k] = 1; start = -1; }
    }
  }
  return out;
}

function dilate(bits, width, height, r) {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!bits[y * width + x]) continue;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < width && yy < height) out[yy * width + xx] = 1;
    }
  }
  return out;
}
