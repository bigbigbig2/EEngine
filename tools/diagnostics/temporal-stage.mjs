// D3 temporal stage: captures the lighting decomposition for a frame, compares a live (moving) frame with
// its frozen-settled twin, attributes temporal errors, and runs static flicker / post-cut convergence probes.
//
// 2026-12-11 upgrade:
// - Prefers Capture-only single-frame deferred `term_*` channels (`term_total`, `term_diff_ind`, `term_spec_ind`,
//   `term_local`, `term_sun`) over `pre_taa_hdr` (which reads a recycled post-frame transient ~ linear_hdr).
// - Supports FSR3 / < 1.0x render scale by bilinearly aligning internal-resolution planes onto the display
//   output grid (`width x height`) and scaling pixel-space motion vectors by `[width / srcW, height / srcH]`.
import { join } from "node:path";
import { captureChannels, pick } from "./browser/session.mjs";
import { attributeTemporalRegion, convergenceCurve, detectFlicker, detectMotionShimmer, detectSharpness, detectTemporalError, disocclusionBand } from "./detectors/temporal.mjs";
import { resamplePlane, resampleUint32Nearest } from "./lib/resample.mjs";
import { writeTemporalCrop, writeTemporalOverview } from "./report.mjs";

const TERM_PLANES = ["term_total", "term_diff_ind", "term_spec_ind", "term_local", "term_sun"];
const FALLBACK_PLANES = ["pre_taa_hdr", "indirect_diffuse", "indirect_specular", "local_direct", "velocity"];

/** Lighting decomposition of the CURRENT frame (no frame is rendered). float16 transfer, FSR3 resolution-aligned. */
export async function captureTemporalPlanes(session, width, height) {
  const ch = await captureChannels(session, [...TERM_PLANES, ...FALLBACK_PLANES], { float32: false });
  const resampled = [];
  const takeAligned = (name, comps, { scaleVelocity = false } = {}) => {
    const c = ch[name];
    if (!c?.available) return null;
    const raw = pick(c, comps);
    if (c.width === width && c.height === height) return raw;
    resampled.push(`${name}(${c.width}x${c.height}->${width}x${height})`);
    const scaleValues = scaleVelocity ? [width / c.width, height / c.height] : null;
    return resamplePlane(raw, c.width, c.height, width, height, comps.length, { mode: scaleVelocity ? "nearest" : "bilinear", scaleValues });
  };

  // Use term_total when lighting-terms capture was armed on the rendered frame (non-zero energy or available with
  // matching term_diff_ind); fall back to pre_taa_hdr only for forward-only scenes where deferred terms are absent.
  const hasTerms = !!(ch.term_total?.available && (ch.term_total.stats?.max?.[0] > 0 || ch.term_total.stats?.max?.[1] > 0 || ch.term_total.stats?.max?.[2] > 0));
  const pre = hasTerms ? takeAligned("term_total", [0, 1, 2]) : takeAligned("pre_taa_hdr", [0, 1, 2]);
  const diffuse = hasTerms ? takeAligned("term_diff_ind", [0, 1, 2]) : takeAligned("indirect_diffuse", [0, 1, 2]);
  const specular = hasTerms ? takeAligned("term_spec_ind", [0, 1, 2]) : takeAligned("indirect_specular", [0, 1, 2]);
  const local = hasTerms ? takeAligned("term_local", [0, 1, 2]) : takeAligned("local_direct", [0, 1, 2]);
  const sun = hasTerms ? takeAligned("term_sun", [0, 1, 2]) : null;
  const velocity = takeAligned("velocity", [0, 1], { scaleVelocity: true });
  const activeSet = hasTerms ? [...TERM_PLANES, "velocity"] : FALLBACK_PLANES;
  const missing = activeSet.filter((p) => !ch[p]?.available);

  return {
    pre,
    diffuse,
    specular,
    local,
    sun,
    velocity,
    source: hasTerms ? "lighting_terms" : "legacy_aov",
    resampled,
    missing
  };
}

export async function captureHdr(session) {
  const c = (await captureChannels(session, ["linear_hdr"], { float32: false })).linear_hdr;
  if (!c.available) throw new Error(`linear_hdr unavailable: ${c.reason}`);
  return pick(c, [0, 1, 2]);
}

/**
 * Compare live with settled. Adds metrics.temporal / metrics.sharpness and temporal findings (with owner) to
 * `live`. `baseline` (settled vs settled+1 frame) is the zero-false-alarm control for the same pose.
 */
export function analyzeTemporalPair(live, settled, outDir, { baselineHdr = null, options = {} } = {}) {
  const L = live._data, S = settled._data;
  if (!L?.hdr || !S?.hdr || !L.temporal || !S.temporal) {
    live.temporal = { status: "INVALID", reason: "missing live or settled temporal capture" };
    return;
  }
  const { width, height } = L;
  const { band, maxVelocityPx, mode } = disocclusionBand(width, height, L.dist, L.temporal.velocity, options);
  const te = detectTemporalError({ width, height, live: L.hdr, settled: S.hdr, band }, options);
  const sharp = detectSharpness({ width, height, live: L.hdr, settled: S.hdr, band, exposure: te.exposure }, options);
  live.metrics.temporal = te.metrics;
  live.metrics.sharpness = sharp.metrics;
  const liveParts = { post: L.hdr, ...L.temporal };
  const settledParts = { post: S.hdr, ...S.temporal };
  const findings = te.findings.map((f) => ({ ...f, attribution: attributeTemporalRegion(te.maps.mask, width, f.bbox, liveParts, settledParts) }));
  const owners = {};
  for (const f of findings) owners[f.attribution.owner] = (owners[f.attribution.owner] ?? 0) + f.score;
  const dominant = Object.entries(owners).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  live.temporal = {
    status: te.metrics.evalPx ? "VALID" : "UNCOVERED",
    reprojection: mode,
    source: L.temporal.source,
    resampledPlanes: L.temporal.resampled,
    maxVelocityPx,
    missingPlanes: L.temporal.missing,
    owners,
    dominant
  };
  if (baselineHdr) {
    const b = detectTemporalError({ width, height, live: baselineHdr, settled: S.hdr, band, exposure: te.exposure }, options).metrics;
    live.temporal.baseline = { errAreaFraction: b.errAreaFraction, maxComponentPx: b.maxComponentPx, smearMaxComponentPx: b.smearMaxComponentPx };
  }
  const crops = [...findings.slice(0, 6), ...sharp.findings.slice(0, 2)];
  const ov = `${live.id}-temporal-overview.png`;
  writeTemporalOverview(join(outDir, ov), { width, height, live: L.hdr, settled: S.hdr, maps: te.maps, band, exposure: te.exposure });
  live.temporal.overview = ov;
  live.temporalFindings = crops.map((f, k) => {
    const crop = `${live.id}-t${String(k).padStart(2, "0")}-${f.kind}.png`;
    writeTemporalCrop(join(outDir, crop), { width, height, live: L.hdr, settled: S.hdr, maps: te.maps, band, exposure: te.exposure }, f.bbox);
    return { ...f, crop };
  });
}

/** Static pose: K consecutive frozen frames (jitter continues) of a converged view. */
export async function runFlicker(session, adapter, base, frames) {
  if (!base._data?.hdr) return;
  const list = [base._data.hdr];
  for (let k = 1; k < frames; k++) {
    await adapter.step(session, 1, 0);
    list.push(await captureHdr(session));
  }
  const f = detectFlicker({ width: base._data.width, height: base._data.height, frames: list });
  base.metrics.flicker = f.metrics;
  base.flickerFindings = f.findings.slice(0, 6);
}

/**
 * Dynamic motion shimmer probe: steps K continuous real-time frames (dt = 1/60) while capturing output HDR,
 * resampled linear depth, and pixel-space velocity to quantify motion-compensated temporal boiling / FSR3 fizzle.
 */
export async function runMotionShimmer(session, adapter, { width, height, frames = 16, driver = {}, options = {} }) {
  const seq = [];
  for (let k = 0; k < frames; k++) {
    await adapter.stepRealtime(session, 1, driver, 1 / 60);
    const ch = await captureChannels(session, ["linear_hdr", "depth_linear", "velocity", "instance_id"], { float32: false });
    if (!ch.linear_hdr?.available || !ch.depth_linear?.available || !ch.velocity?.available || !ch.instance_id?.words ||
        ch.linear_hdr.width !== width || ch.linear_hdr.height !== height || ch.velocity.stride < 3) throw new Error("missing temporal channels at frame " + k);
    const hdr = pick(ch.linear_hdr, [0, 1, 2]);
    const { velocity: motion, depth_linear: depth, instance_id: ids } = ch;
    const dist = resamplePlane(pick(depth, [0]), depth.width, depth.height, width, height, 1, { mode: "nearest" });
    const velocity = resamplePlane(pick(motion, [0, 1]), motion.width, motion.height, width, height, 2,
      { mode: "nearest", scaleValues: [width / motion.width, height / motion.height] });
    const velocityValid = resamplePlane(pick(motion, [2]), motion.width, motion.height, width, height, 1, { mode: "nearest" });
    const instanceId = resampleUint32Nearest(ids.words, ids.width, ids.height, width, height);
    seq.push({ frame: k, hdr, dist, velocity, velocityValid, instanceId });
  }
  if (seq.length < 3) return null;
  return detectMotionShimmer({ width, height, frames: seq }, options);
}

/** Post-cut convergence: capture checkpoints after a history cut; reference = the settled frame (base). */
export async function runConvergence(session, adapter, base, pose, checkpoints) {
  if (!base._data?.hdr) return;
  await adapter.setPose(session, pose); // cut = true -> temporal history invalidated
  const cps = [];
  let done = 0;
  for (const frame of checkpoints) {
    await adapter.step(session, frame - done, 0);
    done = frame;
    cps.push({ frame, hdr: await captureHdr(session) });
  }
  const c = convergenceCurve(cps, base._data.hdr, base._data.width, base._data.height);
  base.metrics.convergence = c.metrics;
  base.convergenceCurve = c.curve;
}
