// Optional read-only GPU timing and comparison helpers.
import { spawnSync } from "node:child_process";

export const CLOCK_MAX_DEVIATION_PCT = 2;

export function sampleGpuClocks({ exe = "nvidia-smi", run = spawnSync } = {}) {
  const r = run(
    exe,
    ["--query-gpu=name,driver_version,clocks.sm,clocks.mem,clocks.max.sm,clocks_throttle_reasons.active", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 10_000 }
  );
  if (r.error || r.status !== 0) {
    return { available: false, reason: String(r.error?.message ?? r.stderr ?? `exit ${r.status}`).trim() };
  }
  const cols = r.stdout.split(/\r?\n/)[0].split(",").map((s) => s.trim());
  const [name, driverVersion, sm, mem, maxSm, throttle] =
    cols.length >= 6 ? cols : [cols[0], null, cols[1], cols[2], cols[3], cols[4]];
  return {
    available: true,
    name,
    driverVersion: driverVersion || null,
    smMHz: Number(sm),
    memMHz: Number(mem),
    maxSmMHz: Number(maxSm),
    throttle,
    at: Date.now()
  };
}

export function clockInvalidReason(clock, maxDeviationPct = CLOCK_MAX_DEVIATION_PCT) {
  const series =
    Array.isArray(clock?.samples) && clock.samples.length >= 2
      ? clock.samples
      : [clock?.before, clock?.after];
  if (series.length < 2 || series.some((s) => !s?.available)) {
    const missing = series.find((s) => !s?.available);
    return `no GPU clock evidence (${missing?.reason ?? "clock not sampled"})`;
  }
  for (const k of ["smMHz", "memMHz"]) {
    const vals = series.map((s) => s[k]);
    if (vals.some((v) => !(typeof v === "number" && v > 0))) {
      return `GPU clock ${k} unreadable`;
    }
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const dev = ((hi - lo) / lo) * 100;
    if (dev > maxDeviationPct) {
      return series.length > 2
        ? `GPU ${k} moved ${dev.toFixed(1)}% across ${series.length} capture samples (${lo}..${hi} MHz, limit ${maxDeviationPct}%)`
        : `GPU ${k} moved ${dev.toFixed(1)}% during capture (${vals[0]} -> ${vals[1]} MHz, limit ${maxDeviationPct}%)`;
    }
  }
  return null;
}

/** Raw GPU tick GCD at or above this is quantized (Chrome 100 µs, Dawn mask ≈ 65.5 µs); unquantized ticks reach 1 ns. */
export const TIMESTAMP_MAX_RESOLUTION_NS = 1000;
export const TIMESTAMP_MIN_SAMPLES = 16;

/**
 * Timing self-proof (refactoring plan V2 §2.9 R0-5): null when the capture proves unquantized timestamps and stable
 * clocks, else the INVALID reason. A capture without the evidence is not evidence.
 */
function singleTimingInvalidReason(capture) {
  const ts = capture?.timestampResolution;
  if (!ts || !(ts.samples >= TIMESTAMP_MIN_SAMPLES)) {
    return `no timestamp-resolution evidence (needs >= ${TIMESTAMP_MIN_SAMPLES} raw GPU ticks)`;
  }
  if (ts.quantized === true || !(Number(ts.gcdNs) < TIMESTAMP_MAX_RESOLUTION_NS)) {
    return `GPU timestamps are quantized (raw tick GCD ${ts.gcdNs} ns): run with chrome://flags/#enable-webgpu-developer-features`;
  }
  return clockInvalidReason(capture.clock);
}

export function timingInvalidReason(capture) {
  const top = singleTimingInvalidReason(capture);
  if (top) {
    return top;
  }
  if (Array.isArray(capture?.segments) && capture.segments.length > 0) {
    for (let i = 0; i < capture.segments.length; i++) {
      const segBad = singleTimingInvalidReason(capture.segments[i]);
      if (segBad) {
        return `segment ${i}: ${segBad}`;
      }
    }
    const allClockSamples = capture.segments.flatMap((s) => [s?.clock?.before, s?.clock?.after]).filter(Boolean);
    if (allClockSamples.length >= 2) {
      const spanBad = clockInvalidReason({ samples: allClockSamples });
      if (spanBad) {
        return spanBad;
      }
    }
  }
  return null;
}


function round(v, d = 4) {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return null;
  }
  const k = 10 ** d;
  return Math.round(v * k) / k;
}

export function abbaNetWin({ A1, B1, B2, A2 }, { blockFrames = 8, minBlocks = 6, tLeg = 4.303, tBlock = 2.0, nullResidualMs = null } = {}) {
  const series = [A1, A2, B1, B2].map((l) => (Array.isArray(l?.frameSamplesMs) ? l.frameSamplesMs : null));
  if (!series.every(Array.isArray)) {
    return { status: "UNCOVERED", reason: "legs carry no raw frameSamplesMs" };
  }
  const mean = (x) => x.reduce((p, q) => p + q, 0) / x.length;
  const blocks = (s) => {
    const out = [];
    for (let i = 0; i + blockFrames <= s.length; i += blockFrames) {
      out.push(mean(s.slice(i, i + blockFrames)));
    }
    return out;
  };
  const [ba1, ba2, bb1, bb2] = series.map(blocks);
  const A = [...ba1, ...ba2];
  const B = [...bb1, ...bb2];
  if (A.length < minBlocks || B.length < minBlocks) {
    return { status: "UNCOVERED", reason: `blocks A=${A.length} B=${B.length} < ${minBlocks}` };
  }
  const [a1, a2, b1, b2] = series.map(mean);
  const diff = 0.5 * (b1 + b2) - 0.5 * (a1 + a2);
  const legSe = Math.sqrt(((a1 - a2) ** 2 + (b1 - b2) ** 2) / 4);
  const varOf = (x, m) => x.reduce((p, q) => p + (q - m) ** 2, 0) / (x.length - 1);
  const mA = mean(A);
  const mB = mean(B);
  const blockSe = Math.sqrt(varOf(A, mA) / A.length + varOf(B, mB) / B.length);
  const calibrated = Number.isFinite(nullResidualMs);
  const half = Math.max(tLeg * legSe, tBlock * blockSe, calibrated ? 2 * Math.abs(nullResidualMs) : 0);
  const upper = diff + half;
  const lower = diff - half;
  const status = !calibrated ? "UNCOVERED" : upper < 0 ? "PASS" : lower > 0 ? "FAIL" : "UNCOVERED";
  return {
    status,
    claim: !calibrated ? "no identical-arms calibration on this host: no claim" : status === "PASS" ? "net win" : status === "FAIL" ? "regression" : "unresolved (inside the calibrated null band)",
    nullResidualMs: calibrated ? round(nullResidualMs, 5) : null,
    diffMs: round(diff, 5),
    upperMs: round(upper, 5),
    lowerMs: round(lower, 5),
    legSeMs: round(legSe, 5),
    blockSeMs: round(blockSe, 5),
    legMeansMs: [a1, b1, b2, a2].map((v) => round(v, 4)),
    blocks: { A: A.length, B: B.length, blockFrames }
  };
}

export function evaluateAbba({ A1, B1, B2, A2 }, options = {}) {
  const maxDriftPct = options.maxDriftPct ?? 5.0;
  for (const [label, leg] of [["A1", A1], ["B1", B1], ["B2", B2], ["A2", A2]]) {
    if (!leg || leg.hasTimestampQuery !== true) {
      return { status: "INVALID", reason: `Leg ${label} lacks hardware GPU timestamp-query.` };
    }
    const timingBad = timingInvalidReason(leg);
    if (timingBad) {
      return { status: "INVALID", reason: `Leg ${label}: ${timingBad}` };
    }
  }
  const valOf = (leg) => leg.gpuCommandMs?.p50 ?? leg.gpuProductionUnionMs?.p50 ?? null;
  const a1 = valOf(A1);
  const b1 = valOf(B1);
  const b2 = valOf(B2);
  const a2 = valOf(A2);
  if (![a1, b1, b2, a2].every((x) => typeof x === "number" && x > 0)) {
    return { status: "INVALID", reason: "One or more ABBA legs reported missing/zero GPU P50." };
  }

  const aDriftPct = (Math.abs(a2 - a1) / Math.min(a1, a2)) * 100;
  const bDriftPct = (Math.abs(b2 - b1) / Math.min(b1, b2)) * 100;
  if (aDriftPct > maxDriftPct || bDriftPct > maxDriftPct) {
    return {
      status: "INVALID",
      reason: `Thermal/clock drift exceeded ${maxDriftPct}% (aDrift=${aDriftPct.toFixed(2)}%, bDrift=${bDriftPct.toFixed(2)}%)`,
      aDriftPct: round(aDriftPct, 2),
      bDriftPct: round(bDriftPct, 2),
      legsMs: { a1: round(a1), b1: round(b1), b2: round(b2), a2: round(a2) }
    };
  }

  const meanA = 0.5 * (a1 + a2);
  const meanB = 0.5 * (b1 + b2);
  const deltaMs = meanB - meanA;
  const deltaPct = (deltaMs / meanA) * 100;

  // Per-scope interleaved ABBA deltas
  const collect = (leg) => {
    const m = new Map();
    for (const s of leg.allScopes ?? leg.topScopes ?? []) {
      const k = s.owner && !s.name.startsWith(`${s.owner}/`) ? `${s.owner}/${s.name}` : s.name;
      m.set(k, s.p50Ms ?? s.p50 ?? 0);
    }
    return m;
  };
  const mA1 = collect(A1);
  const mA2 = collect(A2);
  const mB1 = collect(B1);
  const mB2 = collect(B2);
  const keys = new Set([...mA1.keys(), ...mA2.keys(), ...mB1.keys(), ...mB2.keys()]);
  const scopeDeltas = [];
  for (const k of keys) {
    const sa = 0.5 * ((mA1.get(k) ?? 0) + (mA2.get(k) ?? 0));
    const sb = 0.5 * ((mB1.get(k) ?? 0) + (mB2.get(k) ?? 0));
    const d = sb - sa;
    if (Math.max(sa, sb) < 0.01) {
      continue;
    }
    scopeDeltas.push({
      scope: k,
      aMs: round(sa),
      bMs: round(sb),
      deltaMs: round(d),
      deltaPct: sa > 1e-4 ? round((d / sa) * 100, 2) : null
    });
  }
  scopeDeltas.sort((x, y) => Math.abs(y.deltaMs) - Math.abs(x.deltaMs));

  const maxRegressionPct = options.maxRegressionPct ?? 2.0;
  return {
    // Regression screen only (≤ +2 % by default): PASS here never means "faster". Optimisation claims use netWin.
    status: deltaPct <= maxRegressionPct ? "PASS" : "FAIL",
    netWin: abbaNetWin({ A1, B1, B2, A2 }, { nullResidualMs: options.nullResidualMs ?? null }),
    legsMs: { a1: round(a1), b1: round(b1), b2: round(b2), a2: round(a2) },
    aDriftPct: round(aDriftPct, 2),
    bDriftPct: round(bDriftPct, 2),
    aMeanMs: round(meanA),
    bMeanMs: round(meanB),
    deltaMs: round(deltaMs),
    deltaPct: round(deltaPct, 2),
    scopeDeltas: scopeDeltas.slice(0, 25)
  };
}
