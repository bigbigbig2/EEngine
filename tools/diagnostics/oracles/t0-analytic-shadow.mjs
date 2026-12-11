// T0 analytic directional-light visibility oracle.
// For every evaluated pixel, casts one exact ray from the reconstructed world position towards the sun against
// the live scene's shadow-casting triangles. Output: 1 = lit, 0 = occluded (hard shadow, point-sun limit).
// The ray origin is offset only by a resolution-proportional epsilon, never by a shadow-map bias, so the oracle
// shares no tuning with the technique under test.
import { buildBvh, occluded } from "../lib/bvh.mjs";

/**
 * Calibrated to physical depth32float reconstruction accuracy (user-approved 2026-12-11, M3 Q10/S1):
 *   reconstructSurface measures maxRelError ~ 2.9e-7 (~0.0003 mm/m) on live depth32float G-buffers.
 *   eps = 0.1 mm + 0.02 mm/m (1e-4 + 2e-5 * dist) gives >65x safety margin against float32 self-hit
 *   (tMin = 3 * eps = 0.3..0.9 mm) while staying < 0.05 px at 1080p, avoiding the 4.3..11 mm false
 *   positive shift that previously skipped real 1..5 mm contact/silhouette occluders.
 *
 * @param {ReturnType<import("./surface.mjs").reconstructSurface>} surface
 * @param {Float32Array} triangles world-space, 9 floats per triangle
 */
export function analyticSunVisibility(surface, triangles, { normalOffset = 1e-4, normalOffsetPerMeter = 2e-5 } = {}) {
  const t0 = performance.now();
  const bvh = buildBvh(triangles);
  const buildMs = performance.now() - t0;
  const { width, height, position, faceNormal, dist, evalMask, sunDirection } = surface;
  const [lx, ly, lz] = sunDirection;
  const n = width * height;
  const truth = new Float32Array(n).fill(1);
  const stack = new Int32Array(256);
  let rays = 0, blocked = 0;
  const t1 = performance.now();
  for (let i = 0; i < n; i++) {
    if (!evalMask[i]) continue;
    const eps = normalOffset + normalOffsetPerMeter * dist[i];
    const ox = position[i * 3] + faceNormal[i * 3] * eps;
    const oy = position[i * 3 + 1] + faceNormal[i * 3 + 1] * eps;
    const oz = position[i * 3 + 2] + faceNormal[i * 3 + 2] * eps;
    rays++;
    // tMin = 3 * eps: hits closer than the origin offset are the receiver's own adjacent faces at an edge
    // (float self-intersection), not occluders; real occluders within ~mm of a receiver are below pixel scale.
    if (occluded(bvh, ox, oy, oz, lx, ly, lz, 3 * eps, Infinity, stack)) {
      truth[i] = 0;
      blocked++;
    }
  }
  return {
    truth,
    stats: { triangles: bvh.triCount, bvhNodes: bvh.nodeCount, buildMs: round(buildMs), traceMs: round(performance.now() - t1), rays, occludedFraction: rays ? blocked / rays : 0 }
  };
}

function round(v) {
  return Math.round(v * 10) / 10;
}
