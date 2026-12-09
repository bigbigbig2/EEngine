// numeric detector: NaN / Inf / negative radiance, and fireflies measured RELATIVE to the local 3x3 median
// (an absolute luminance cutoff such as 100 misses fireflies in normally exposed scenes).
import { connectedComponents, percentile } from "../lib/raster.mjs";

export const NUMERIC_DEFAULTS = Object.freeze({ fireflyLocalRatio: 8, fireflyGlobalPercentile: 99.9, maxFindings: 12 });

export function luminance(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** @param {{ width:number, height:number, hdr:Float32Array }} input hdr: 3 floats per pixel, linear */
export function detectNumeric({ width, height, hdr }, options = {}) {
  const o = { ...NUMERIC_DEFAULTS, ...options };
  const n = width * height;
  const lum = new Float32Array(n);
  const bad = new Uint8Array(n);
  let nan = 0, inf = 0, neg = 0;
  for (let i = 0; i < n; i++) {
    const r = hdr[i * 3], g = hdr[i * 3 + 1], b = hdr[i * 3 + 2];
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) { nan++; bad[i] = 1; continue; }
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) { inf++; bad[i] = 1; continue; }
    if (r < -1e-6 || g < -1e-6 || b < -1e-6) { neg++; bad[i] = 1; }
    lum[i] = Math.max(0, luminance(r, g, b));
  }
  const sample = [];
  for (let i = 0; i < n; i += 7) sample.push(lum[i]);
  const globalCut = percentile(sample, o.fireflyGlobalPercentile);
  const firefly = new Uint8Array(n);
  const win = new Float32Array(9);
  let fireflies = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const l = lum[i];
      if (!(l > globalCut)) continue;
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) win[k++] = lum[i + dy * width + dx];
      win.sort();
      if (l > o.fireflyLocalRatio * Math.max(win[4], 1e-6)) { firefly[i] = 1; fireflies++; }
    }
  }
  const comps = [
    ...connectedComponents(bad, width, height, { minArea: 1 }).slice(0, o.maxFindings).map((c) => ({ kind: "non-finite-or-negative", score: c.area, bbox: c.bbox, detail: { areaPx: c.area } })),
    ...connectedComponents(firefly, width, height, { minArea: 1 }).slice(0, o.maxFindings).map((c) => ({ kind: "firefly", score: c.area, bbox: c.bbox, detail: { areaPx: c.area } }))
  ];
  return { metrics: { nan, inf, negative: neg, fireflies, fireflyGlobalCut: Math.round(globalCut * 1000) / 1000 }, findings: comps, maps: { firefly, bad } };
}
