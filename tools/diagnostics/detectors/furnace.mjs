// T3 white-furnace detector (D4 merged card part C; migrated from tools/audit/white-furnace-audit.mjs). Truth is
// analytic: albedo-1 spheres in a uniform L = 1 environment with every secondary effect off must reflect L = 1.
// Per sphere: projected disc ROI (inner 85 % radius, avoids the anti-aliased rim), mean / p05 / p95 of
// luminance, and the worst |L - 1|. Gate value: maxAbsError over spheres (design gate 0.02).
import { luminance } from "./numeric.mjs";

export const FURNACE_DEFAULTS = Object.freeze({ innerRadius: 0.85 });

function project(vp, p, width, height) {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  return [((x / w) * 0.5 + 0.5) * width, (0.5 - (y / w) * 0.5) * height];
}

/**
 * spheres: [{ name, center, radius, ... }]; camera: { viewMatrix, projectionMatrix, position } (column-major).
 * dist (optional): per-pixel linear camera distance; ROI pixels must lie on the sphere's front cap
 * (|dist - (|c - cam| - r)| <= r), otherwise the ROI is sampling the L = 1 background and the sphere is invalid.
 */
export function detectFurnace({ width, height, hdr, spheres, camera, mul, dist = null }, options = {}) {
  const o = { ...FURNACE_DEFAULTS, ...options };
  const vp = mul(camera.projectionMatrix, camera.viewMatrix);
  const rows = [];
  for (const s of spheres) {
    const c = project(vp, s.center, width, height);
    // Screen radius from the silhouette: project a point offset perpendicular to the view ray.
    const toCam = [camera.position[0] - s.center[0], camera.position[1] - s.center[1], camera.position[2] - s.center[2]];
    const len = Math.hypot(...toCam);
    const up = [0, 1, 0];
    const side = [up[1] * toCam[2] - up[2] * toCam[1], up[2] * toCam[0] - up[0] * toCam[2], up[0] * toCam[1] - up[1] * toCam[0]];
    const sl = Math.hypot(...side) || 1;
    const edge = project(vp, [s.center[0] + (side[0] / sl) * s.radius, s.center[1] + (side[1] / sl) * s.radius, s.center[2] + (side[2] / sl) * s.radius], width, height);
    const rpx = Math.hypot(edge[0] - c[0], edge[1] - c[1]) * o.innerRadius * (len / Math.sqrt(Math.max(len * len - s.radius * s.radius, 1e-6)));
    const vals = [];
    let onSurface = 0;
    for (let y = Math.max(0, Math.floor(c[1] - rpx)); y <= Math.min(height - 1, Math.ceil(c[1] + rpx)); y++) {
      for (let x = Math.max(0, Math.floor(c[0] - rpx)); x <= Math.min(width - 1, Math.ceil(c[0] + rpx)); x++) {
        if ((x + 0.5 - c[0]) ** 2 + (y + 0.5 - c[1]) ** 2 > rpx * rpx) continue;
        const i = y * width + x;
        vals.push(luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]));
        if (dist && dist[i] > 0 && Math.abs(dist[i] - (len - s.radius)) <= s.radius) onSurface++;
      }
    }
    vals.sort((a, b) => a - b);
    const mean = vals.reduce((a, b) => a + b, 0) / Math.max(vals.length, 1);
    const p05 = vals[Math.floor(vals.length * 0.05)] ?? NaN, p95 = vals[Math.floor(vals.length * 0.95)] ?? NaN;
    const r = (v) => Math.round(v * 10000) / 10000;
    const surfaceFraction = dist ? r(onSurface / Math.max(vals.length, 1)) : null;
    rows.push({ name: s.name, roughness: s.roughness, metallic: s.metallic, clearcoat: s.clearcoat, px: vals.length, surfaceFraction, mean: r(mean), p05: r(p05), p95: r(p95), maxAbsError: r(Math.max(Math.abs(p05 - 1), Math.abs(p95 - 1))), meanAbsError: r(Math.abs(mean - 1)) });
  }
  const valid = rows.filter((s) => s.px > 50 && (s.surfaceFraction === null || s.surfaceFraction >= 0.95));
  return {
    metrics: {
      spheres: valid.length,
      meanAbsErrorMax: valid.length ? Math.max(...valid.map((s) => s.meanAbsError)) : NaN,
      maxAbsError: valid.length ? Math.max(...valid.map((s) => s.maxAbsError)) : NaN,
      maxEnergyGain: valid.length ? Math.max(0, ...valid.map((s) => s.mean - 1)) : NaN
    },
    spheres: rows
  };
}
