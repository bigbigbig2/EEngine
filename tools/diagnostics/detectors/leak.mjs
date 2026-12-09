// leak detector: regions the oracle proves occluded but the engine lights (light leak), and the converse
// (false shadow / acne). Pixels within `edgeTolerancePx` of a true shadow edge belong to shadow-edge, not here.
// Reports connected components so a 1-px wall-root seam is one finding, not lost in a frame average.
import { connectedComponents, distanceTransform } from "../lib/raster.mjs";
import { binarize, shadowEdgeMap } from "./shadow-edge.mjs";

export const LEAK_DEFAULTS = Object.freeze({ edgeTolerancePx: 3, minArea: 4, maxFindings: 12, threshold: 0.5 });

export function detectLeaks({ surface, truth, engine, dTruth }, options = {}) {
  const o = { ...LEAK_DEFAULTS, ...options };
  const { width, height, evalMask } = surface;
  const n = width * height;
  let dist = dTruth;
  if (!dist) {
    const truthEdge = shadowEdgeMap(binarize(truth, evalMask, o.threshold), surface);
    dist = distanceTransform(truthEdge, width, height);
  }
  const leak = new Uint8Array(n), falseShadow = new Uint8Array(n), err = new Float32Array(n);
  let leakPx = 0, falsePx = 0, occludedPx = 0, litPx = 0;
  for (let i = 0; i < n; i++) {
    if (!evalMask[i]) continue;
    const t = truth[i] >= o.threshold;
    if (t) litPx++; else occludedPx++;
    if (dist[i] <= o.edgeTolerancePx) continue;
    const e = engine[i] >= o.threshold;
    err[i] = Math.abs(engine[i] - truth[i]);
    if (!t && e) { leak[i] = 1; leakPx++; }
    else if (t && !e) { falseShadow[i] = 1; falsePx++; }
  }
  const leakComps = connectedComponents(leak, width, height, { minArea: o.minArea, weight: err });
  const falseComps = connectedComponents(falseShadow, width, height, { minArea: o.minArea, weight: err });
  const toFinding = (kind) => (c) => ({ kind, score: c.area, bbox: c.bbox, detail: { areaPx: c.area, meanError: round(c.sumWeight / c.area), centroid: c.centroid.map((v) => round(v, 1)) } });
  return {
    metrics: {
      occludedPx,
      litPx,
      leakPx,
      leakFractionOfOccluded: round(occludedPx ? leakPx / occludedPx : 0, 5),
      leakComponents: leakComps.length,
      leakMaxComponentPx: leakComps[0]?.area ?? 0,
      falseShadowPx: falsePx,
      falseShadowFractionOfLit: round(litPx ? falsePx / litPx : 0, 5),
      falseShadowComponents: falseComps.length,
      falseShadowMaxComponentPx: falseComps[0]?.area ?? 0
    },
    findings: [
      ...leakComps.slice(0, o.maxFindings).map(toFinding("light-leak")),
      ...falseComps.slice(0, o.maxFindings).map(toFinding("false-shadow"))
    ],
    maps: { leak, falseShadow }
  };
}

function round(v, d = 3) {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
