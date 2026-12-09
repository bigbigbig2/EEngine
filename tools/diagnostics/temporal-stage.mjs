// D3 temporal stage: captures the lighting decomposition for a frame, compares a live (moving) frame with
// its frozen-settled twin, attributes temporal errors, and runs static flicker / post-cut convergence probes.
import { join } from "node:path";
import { captureChannels, pick } from "./browser/session.mjs";
import { attributeTemporalRegion, convergenceCurve, detectFlicker, detectSharpness, detectTemporalError, disocclusionBand } from "./detectors/temporal.mjs";
import { writeTemporalCrop, writeTemporalOverview } from "./report.mjs";

const PLANES = ["pre_taa_hdr", "indirect_diffuse", "indirect_specular", "local_direct", "velocity"];

/** Lighting decomposition of the CURRENT frame (no frame is rendered). float16 transfer. */
export async function captureTemporalPlanes(session, width, height) {
  const ch = await captureChannels(session, PLANES, { float32: false });
  const take = (name, comps) => {
    const c = ch[name];
    if (!c?.available || c.width !== width || c.height !== height) return null;
    return pick(c, comps);
  };
  return {
    pre: take("pre_taa_hdr", [0, 1, 2]),
    diffuse: take("indirect_diffuse", [0, 1, 2]),
    specular: take("indirect_specular", [0, 1, 2]),
    local: take("local_direct", [0, 1, 2]),
    velocity: take("velocity", [0, 1]),
    missing: PLANES.filter((p) => !ch[p]?.available).concat(PLANES.filter((p) => ch[p]?.available && (ch[p].width !== width || ch[p].height !== height)).map((p) => `${p}(resolution)`))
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
  const { band, maxVelocityPx } = disocclusionBand(width, height, L.dist, L.temporal.velocity, options);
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
  live.temporal = { status: "VALID", maxVelocityPx, missingPlanes: L.temporal.missing, owners, dominant };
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
