// T3 white-furnace detector (D4 merged card part C; migrated from tools/audit/white-furnace-audit.mjs). Truth is
// analytic: albedo-1 spheres in a uniform L = 1 environment with every secondary effect off must reflect L = 1,
// AND inside a closed cavity with GI + HybridReflections + AO active must conserve L = L_expected across all
// roughness cohorts without double-counting gain (> L_expected) or AO/validRays darkening (< L_expected).
import { luminance } from "./numeric.mjs";

export const FURNACE_DEFAULTS = Object.freeze({ innerRadius: 0.85 });

export const CAVITY_FURNACE_COHORTS = Object.freeze([
  { id: "mirror", minRoughness: 0.0, maxRoughness: 0.15 },
  { id: "glossy", minRoughness: 0.15, maxRoughness: 0.45 },
  { id: "rough", minRoughness: 0.45, maxRoughness: 1.01 }
]);

function project(vp, p, width, height) {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  return [((x / w) * 0.5 + 0.5) * width, (0.5 - (y / w) * 0.5) * height];
}

function round4(v) {
  const out = Math.round(v * 10000) / 10000;
  return Object.is(out, -0) ? 0 : out;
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
    const yMin = Math.max(0, Math.floor(c[1] - rpx));
    const yMax = Math.min(height - 1, Math.ceil(c[1] + rpx));
    const xMin = Math.max(0, Math.floor(c[0] - rpx));
    const xMax = Math.min(width - 1, Math.ceil(c[0] + rpx));
    for (let y = yMin; y <= yMax; y++) {
      for (let x = xMin; x <= xMax; x++) {
        if ((x + 0.5 - c[0]) ** 2 + (y + 0.5 - c[1]) ** 2 > rpx * rpx) {
          continue;
        }
        const i = y * width + x;
        vals.push(luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]));
        if (dist && dist[i] > 0 && Math.abs(dist[i] - (len - s.radius)) <= s.radius) {
          onSurface++;
        }
      }
    }
    vals.sort((a, b) => a - b);
    const mean = vals.reduce((a, b) => a + b, 0) / Math.max(vals.length, 1);
    const p05 = vals[Math.floor(vals.length * 0.05)] ?? NaN;
    const p95 = vals[Math.floor(vals.length * 0.95)] ?? NaN;
    const surfaceFraction = dist ? round4(onSurface / Math.max(vals.length, 1)) : null;
    rows.push({
      name: s.name,
      roughness: s.roughness,
      metallic: s.metallic,
      clearcoat: s.clearcoat,
      px: vals.length,
      surfaceFraction,
      mean: round4(mean),
      p05: round4(p05),
      p95: round4(p95),
      maxAbsError: round4(Math.max(Math.abs(p05 - 1), Math.abs(p95 - 1))),
      meanAbsError: round4(Math.abs(mean - 1))
    });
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

/**
 * Multi-bounce closed-cavity T3 furnace detector (`GI = ON, HybridReflections = ON, AO = ON`).
 * Inside a sealed cavity where analytic steady-state radiance is `expectedRadiance` (`L_emit / (1 - albedo)` or
 * `L_env` at unit albedo), every interior pixel must converge to `expectedRadiance` without specular/probe handoff
 * seams (`mirror [0,0.15)` vs `glossy [0.15,0.45)` vs `rough [0.45,1.0]`), energy gain, or AO double-occlusion loss.
 */
export function detectClosedCavityFurnace(
  { width, height, hdr, evalMask = null, roughness = null, expectedRadiance = 1.0 },
  options = {}
) {
  const minCohortPx = options.minCohortPx ?? 16;
  const maxRelError = options.maxRelError ?? 0.03;
  const maxSeamStepRel = options.maxSeamStepRel ?? 0.025;
  const target = expectedRadiance;
  if (!(typeof target === "number" && Number.isFinite(target) && target > 0)) {
    return { status: "INVALID", reason: `expectedRadiance must be positive finite (got ${target})` };
  }

  const n = width * height;
  const all = [];
  const buckets = new Map(CAVITY_FURNACE_COHORTS.map((c) => [c.id, []]));
  let nonFinitePx = 0;

  for (let i = 0; i < n; i++) {
    if (evalMask && !evalMask[i]) {
      continue;
    }
    const lum = luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]);
    if (!Number.isFinite(lum)) {
      nonFinitePx += 1;
      continue;
    }
    const ratio = lum / target;
    all.push(ratio);
    if (roughness) {
      const rVal = roughness[i];
      for (const cohort of CAVITY_FURNACE_COHORTS) {
        if (rVal >= cohort.minRoughness && rVal < cohort.maxRoughness) {
          buckets.get(cohort.id).push(ratio);
          break;
        }
      }
    }
  }

  if (nonFinitePx > 0 || all.length < minCohortPx) {
    return {
      status: "INVALID",
      reason: nonFinitePx > 0 ? `${nonFinitePx} non-finite pixels in closed-cavity furnace` : `insufficient evaluated pixels (${all.length} < ${minCohortPx})`
    };
  }

  const summarizeBucket = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b);
    const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    const p05 = sorted[Math.floor(sorted.length * 0.05)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    return {
      px: sorted.length,
      meanRatio: round4(mean),
      p05Ratio: round4(p05),
      p95Ratio: round4(p95),
      signedRelBias: round4(mean - 1),
      maxRelError: round4(Math.max(Math.abs(p05 - 1), Math.abs(p95 - 1), Math.abs(mean - 1)))
    };
  };

  const overall = summarizeBucket(all);
  const cohorts = {};
  const activeCohortMeans = [];
  for (const cohort of CAVITY_FURNACE_COHORTS) {
    const vals = buckets.get(cohort.id);
    if (vals.length >= minCohortPx) {
      cohorts[cohort.id] = summarizeBucket(vals);
      activeCohortMeans.push(cohorts[cohort.id].meanRatio);
    }
  }

  let maxSeamStep = 0;
  for (let i = 1; i < activeCohortMeans.length; i++) {
    maxSeamStep = Math.max(maxSeamStep, Math.abs(activeCohortMeans[i] - activeCohortMeans[i - 1]));
  }

  const worstCohortRelError = Object.values(cohorts).length > 0
    ? Math.max(...Object.values(cohorts).map((c) => Math.abs(c.signedRelBias)))
    : Math.abs(overall.signedRelBias);
  const worstCohortTailError = Object.values(cohorts).length > 0
    ? Math.max(...Object.values(cohorts).map((c) => c.maxRelError))
    : overall.maxRelError;
  const maxTailRelError = options.maxTailRelError ?? Math.max(maxRelError * 2.5, 0.08);

  // Enforce both mean bias and p05/p95 tail bounds so +20% / -20% spatial cancellation cannot slip through as PASS.
  const pass =
    Math.abs(overall.signedRelBias) <= maxRelError &&
    worstCohortRelError <= maxRelError &&
    overall.maxRelError <= maxTailRelError &&
    worstCohortTailError <= maxTailRelError &&
    maxSeamStep <= maxSeamStepRel;

  return {
    status: pass ? "PASS" : "FAIL",
    metrics: {
      px: overall.px,
      expectedRadiance: target,
      meanRatio: overall.meanRatio,
      p05Ratio: overall.p05Ratio,
      p95Ratio: overall.p95Ratio,
      signedRelBias: overall.signedRelBias,
      overallMaxRelError: overall.maxRelError,
      maxEnergyGainRel: round4(Math.max(0, overall.p95Ratio - 1, overall.meanRatio - 1)),
      maxEnergyLossRel: round4(Math.max(0, 1 - overall.p05Ratio, 1 - overall.meanRatio)),
      worstCohortRelError: round4(worstCohortRelError),
      worstCohortTailError: round4(worstCohortTailError),
      maxTailRelError: round4(maxTailRelError),
      maxRoughnessSeamStepRel: round4(maxSeamStep)
    },
    cohorts
  };
}
