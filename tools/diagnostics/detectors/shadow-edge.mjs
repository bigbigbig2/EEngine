// shadow-edge detector: compares the engine's shadow boundary with the oracle's true shadow boundary,
// measured locally (32x32 tiles) instead of averaged over the frame.
//   offset  = distance (px) from each engine edge pixel to the nearest true shadow edge, signed
//             (+ engine shadow reaches into truly lit area, - engine shadow stops short of a true shadow)
//   jag     = per-tile standard deviation of the signed offset: a clean edge (even if biased) is ~0,
//             staircase / comb / dither patterns are large
//   missed  = true shadow edges with no engine edge within `searchRadius`
// Only boundaries inside one continuous surface count; geometric silhouettes and creases are not shadow edges.
import { distanceTransform, percentile, mean, stddev } from "../lib/raster.mjs";

export const SHADOW_EDGE_DEFAULTS = Object.freeze({ tile: 32, searchRadius: 12, minTileSamples: 16, maxFindings: 12, threshold: 0.5 });

export function shadowEdgeMap(binary, surface) {
  const { width, height, evalMask, contX, contY } = surface;
  const edge = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!evalMask[i]) continue;
      const b = binary[i];
      if ((x + 1 < width && contX[i] && evalMask[i + 1] && binary[i + 1] !== b) ||
          (x > 0 && contX[i - 1] && evalMask[i - 1] && binary[i - 1] !== b) ||
          (y + 1 < height && contY[i] && evalMask[i + width] && binary[i + width] !== b) ||
          (y > 0 && contY[i - width] && evalMask[i - width] && binary[i - width] !== b)) {
        edge[i] = 1;
      }
    }
  }
  return edge;
}

export function binarize(values, evalMask, threshold = 0.5) {
  const out = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = evalMask[i] && values[i] >= threshold ? 1 : 0;
  return out;
}

/** @param {{ surface:any, truth:Float32Array, engine:Float32Array }} input */
export function detectShadowEdges({ surface, truth, engine }, options = {}) {
  const o = { ...SHADOW_EDGE_DEFAULTS, ...options };
  const { width, height, evalMask } = surface;
  const truthBin = binarize(truth, evalMask, o.threshold);
  const engineBin = binarize(engine, evalMask, o.threshold);
  const truthEdge = shadowEdgeMap(truthBin, surface);
  const engineEdge = shadowEdgeMap(engineBin, surface);
  const dTruth = distanceTransform(truthEdge, width, height);
  const dEngine = distanceTransform(engineEdge, width, height);

  const tilesX = Math.ceil(width / o.tile), tilesY = Math.ceil(height / o.tile);
  const tileSamples = Array.from({ length: tilesX * tilesY }, () => []);
  const all = [];
  let truthEdgeCount = 0, missed = 0, spuriousEdge = 0;
  for (let i = 0; i < width * height; i++) {
    if (truthEdge[i]) {
      truthEdgeCount++;
      if (dEngine[i] > o.searchRadius) missed++;
    }
    if (!engineEdge[i]) continue;
    if (dTruth[i] > o.searchRadius) { spuriousEdge++; continue; }
    const signed = (truthBin[i] ? 1 : -1) * dTruth[i];
    all.push(signed);
    const x = i % width, y = (i - x) / width;
    tileSamples[Math.floor(y / o.tile) * tilesX + Math.floor(x / o.tile)].push(signed);
  }

  const tiles = [];
  for (let t = 0; t < tileSamples.length; t++) {
    const s = tileSamples[t];
    if (s.length < o.minTileSamples) continue;
    const tx = t % tilesX, ty = (t - tx) / tilesX;
    const abs = s.map(Math.abs);
    tiles.push({
      tile: [tx, ty],
      bbox: [tx * o.tile, ty * o.tile, Math.min(width, (tx + 1) * o.tile) - 1, Math.min(height, (ty + 1) * o.tile) - 1],
      samples: s.length,
      meanOffsetPx: round(mean(s)),
      jagPx: round(stddev(s)),
      absP95Px: round(percentile(abs, 95))
    });
  }
  const jags = tiles.map((t) => t.jagPx);
  const absAll = all.map(Math.abs);
  const findings = [...tiles]
    .sort((a, b) => b.jagPx - a.jagPx || b.absP95Px - a.absP95Px)
    .slice(0, o.maxFindings)
    .map((t) => ({ kind: "shadow-edge", score: t.jagPx, bbox: t.bbox, detail: t }));

  return {
    metrics: {
      truthEdgePx: truthEdgeCount,
      engineEdgeSamples: all.length,
      offsetAbsP95Px: round(percentile(absAll, 95)),
      offsetAbsP99Px: round(percentile(absAll, 99)),
      offsetMeanPx: round(mean(all)),
      jagTileMaxPx: round(jags.length ? Math.max(...jags) : 0),
      jagTileP90Px: round(percentile(jags, 90)),
      tilesEvaluated: tiles.length,
      missedEdgeFraction: round(truthEdgeCount ? missed / truthEdgeCount : 0, 4),
      spuriousEdgePx: spuriousEdge
    },
    findings,
    maps: { truthEdge, engineEdge, dTruth }
  };
}

function round(v, d = 3) {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
