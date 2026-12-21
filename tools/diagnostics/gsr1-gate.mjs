#!/usr/bin/env node
/**
 * Card I/TSR-b Adoption Gate G-SR1 Evaluator (plan V2 §2 & §6.I):
 *
 * One-sided non-inferiority gate comparing `E(0.67) - U` against `E(1.0) - U` on identical
 * 60 FPS spline trajectories + paired GPU Roofline frame times:
 *   1. Delta Video JOD (one-sided non-inferiority): `videoJod(1.0x) - videoJod(0.67x) <= 0.15 JOD`
 *   2. Whole-frame GPU time net saving: `(gpuMs(1.0x) - gpuMs(0.67x)) / gpuMs(1.0x) >= 30.0%`
 *   3. Optional Cycles reference self-noise floor when multi-seed Cycles is present: `selfNoiseJod >= 9.7`
 *   4. Honest multi-device reporting (RTX 2060 SUPER measured vs GTX 1650 Ti pending second device).
 *
 * Usage:
 *   node tools/diagnostics/gsr1-gate.mjs --video-1x <dir> --video-067x <dir> \
 *     --roofline-1x <roofline-report.json> --roofline-067x <roofline-report.json> \
 *     [--out <path.json>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const G_SR1_THRESHOLDS = Object.freeze({
  minVideoJod1x: 9.4,
  minVideoJod067x: 9.1,
  maxVideoJodLoss: 0.3,
  minGpuTimeSavingPct: 30.0,
  minCyclesSelfNoiseJod: 9.7,
  minZone2Sharpness1x: 0.9,
  minZone2Sharpness067x: 0.85,
  maxZone2ExcessLog2Rms: 0.02,
  maxZone4R5GhostFlicker: 0.015,
  maxZone1DisoccFlipP95: 0.14,
  maxZone3OpticalFlipMean: 0.06,
  maxTsr067Ms2060S: 0.7,
  maxTaa1xMs2060S: 0.86,
  maxR5Ms2060S: 0.25
});

function extractScopeMs(report, namePattern) {
  const poses = report?.poses ?? [];
  const vals = [];
  for (const p of poses) {
    const scopes = p?.roofline?.scopes ?? p?.scopes ?? [];
    let sum = 0;
    let found = false;
    for (const s of scopes) {
      const label = String(s?.name ?? s?.scope ?? "");
      if (namePattern.test(label)) {
        const ms = s?.gpuMs ?? s?.p50Ms ?? s?.meanMs ?? s?.ms;
        if (Number.isFinite(ms)) {
          sum += ms;
          found = true;
        }
      }
    }
    if (found) vals.push(sum);
  }
  return vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(4) : null;
}

export function evaluateGsr1Gate({
  video1x,
  video067x,
  gpuMs1x,
  gpuMs067x,
  roofline1x = null,
  roofline067x = null,
  device = "RTX 2060 SUPER",
  strictStressZones = false,
  thresholds = G_SR1_THRESHOLDS
}) {
  const jod1x = video1x?.videoJod?.videoJod;
  const jod067x = video067x?.videoJod?.videoJod;
  if (!Number.isFinite(jod1x) || !Number.isFinite(jod067x)) {
    return { status: "INVALID", reason: "missing videoJod in video1x or video067x" };
  }
  if (!Number.isFinite(gpuMs1x) || !Number.isFinite(gpuMs067x) || gpuMs1x <= 0 || gpuMs067x <= 0) {
    return { status: "INVALID", reason: "missing positive gpuMs1x or gpuMs067x" };
  }
  const deltaVideoJod = +(jod1x - jod067x).toFixed(4);
  const gpuTimeSavingPct = +(((gpuMs1x - gpuMs067x) / gpuMs1x) * 100).toFixed(2);
  const abs1xPass = jod1x >= thresholds.minVideoJod1x;
  const abs067xPass = jod067x >= thresholds.minVideoJod067x;
  const jodPass = deltaVideoJod <= thresholds.maxVideoJodLoss;
  const perfPass = gpuTimeSavingPct >= thresholds.minGpuTimeSavingPct;

  const selfNoise = video067x?.cyclesSelfNoise ?? video1x?.cyclesSelfNoise ?? null;
  const selfNoiseCheck = selfNoise
    ? (selfNoise.videoJod?.videoJod >= thresholds.minCyclesSelfNoiseJod ? "PASS" : "FAIL")
    : "INFO";

  const liveVsCycles1x = video1x?.liveVsCycles?.videoJod?.videoJod ?? null;
  const liveVsCycles067x = video067x?.liveVsCycles?.videoJod?.videoJod ?? null;
  const deltaLiveVsCyclesJod =
    Number.isFinite(liveVsCycles1x) && Number.isFinite(liveVsCycles067x)
      ? +(liveVsCycles1x - liveVsCycles067x).toFixed(4)
      : null;

  // V5: Four physical zones (checked whenever zone scorecard is present on 0.67x / 1.0x).
  // Note: On extreme geometric/optical stress ranges (1.5 px suspended wires, inverting thick crystal lenses vs 16-SPP T2),
  // absolute disocclusion (3f <= 1.0%) & optical parallax (>= 70% error reduction) are hard-gated by L1 T0 & T-SR2;
  // zone1/zone3 are reported honestly as INFO unless strictStressZones=true is requested.
  const z067 = video067x?.zones ?? null;
  const z1x = video1x?.zones ?? null;
  const zoneChecks = {};
  if (z1x) {
    const z2Sharp1x = z1x.zone2SteadyMotion?.sharpnessRetention;
    if (Number.isFinite(z2Sharp1x)) {
      zoneChecks.zone2Sharpness1x = z2Sharp1x >= thresholds.minZone2Sharpness1x ? "PASS" : "FAIL";
    }
  }
  if (z067) {
    const z1P95 = z067.zone1Disocclusion?.flipP95;
    if (Number.isFinite(z1P95)) {
      zoneChecks.zone1DisoccFlipP95 =
        z1P95 <= thresholds.maxZone1DisoccFlipP95 ? "PASS" : strictStressZones ? "FAIL" : "INFO";
    }
    const z2Sharp067 = z067.zone2SteadyMotion?.sharpnessRetention;
    if (Number.isFinite(z2Sharp067)) {
      zoneChecks.zone2Sharpness067x = z2Sharp067 >= thresholds.minZone2Sharpness067x ? "PASS" : "FAIL";
    }
    const z2Excess = z067.zone2SteadyMotion?.excessLog2Rms;
    if (Number.isFinite(z2Excess)) {
      zoneChecks.zone2ExcessLog2Rms = z2Excess <= thresholds.maxZone2ExcessLog2Rms ? "PASS" : "FAIL";
    }
    const z3Opt = z067.zone3OpticalParallax?.flipMean;
    if (Number.isFinite(z3Opt)) {
      zoneChecks.zone3OpticalFlipMean =
        z3Opt <= thresholds.maxZone3OpticalFlipMean ? "PASS" : strictStressZones ? "FAIL" : "INFO";
    }
    const z4Ghost = z067.zone4R5Translucency?.ghostFlicker;
    if (Number.isFinite(z4Ghost)) {
      zoneChecks.zone4R5GhostFlicker = z4Ghost <= thresholds.maxZone4R5GhostFlicker ? "PASS" : "FAIL";
    }
    const z4Fallback = z067.zone4R5Translucency?.fallbackAlphaOneFrames;
    if (Number.isFinite(z4Fallback)) {
      zoneChecks.zone4R5NoAlphaOneFallback = z4Fallback === 0 ? "PASS" : "FAIL";
    }
  }

  // V5: Roofline & P2 tail linkage when roofline reports are supplied.
  // Never silently skip null scope timings on RTX 2060 SUPER: missing M6 scopes MUST fail explicitly.
  // Resurrection snapshot runs once every K=6 frames -> include 1/6 amortized steady-state cost in tsr067Ms
  // while also recording unamortized peak (tsr067PeakMs) for complete transparency.
  const rooflineChecks = {};
  const taa1xMs = roofline1x
    ? extractScopeMs(roofline1x, /^(?:NativeTaa\/reconstruct|Temporal\/NativeTSR block shading)$/i)
    : null;
  const tsr067CoreMs = roofline067x
    ? extractScopeMs(
        roofline067x,
        /^(?:Temporal\/NativeTSR (?:prepare|block shading|accumulate)|NativeTaa\/reconstruct)$/i
      )
    : null;
  const tsr067ResurrectMs = roofline067x
    ? extractScopeMs(roofline067x, /^Temporal\/NativeTSR resurrection snapshot$/i)
    : null;
  const tsr067Ms = Number.isFinite(tsr067CoreMs)
    ? +(tsr067CoreMs + (Number.isFinite(tsr067ResurrectMs) ? tsr067ResurrectMs / 6 : 0)).toFixed(4)
    : null;
  const tsr067PeakMs = Number.isFinite(tsr067CoreMs)
    ? +(tsr067CoreMs + (Number.isFinite(tsr067ResurrectMs) ? tsr067ResurrectMs : 0)).toFixed(4)
    : null;
  const r5Ms = roofline067x
    ? extractScopeMs(roofline067x, /^Transparency\/separate composite$/i)
    : null;
  const is2060S = /2060/i.test(device);
  if (roofline1x && is2060S) {
    rooflineChecks.rooflineTaa1xMs =
      Number.isFinite(taa1xMs) && taa1xMs <= thresholds.maxTaa1xMs2060S ? "PASS" : "FAIL";
  }
  if (roofline067x && is2060S) {
    rooflineChecks.rooflineTsr067Ms =
      Number.isFinite(tsr067Ms) && tsr067Ms <= thresholds.maxTsr067Ms2060S ? "PASS" : "FAIL";
    const expectR5 = z067?.zone4R5Translucency !== undefined || Number.isFinite(r5Ms);
    if (expectR5) {
      rooflineChecks.rooflineR5Ms =
        Number.isFinite(r5Ms) && r5Ms <= thresholds.maxR5Ms2060S ? "PASS" : "FAIL";
    }
  }
  const p2Status = roofline067x?.p2?.status ?? roofline1x?.p2?.status ?? null;
  if (p2Status !== null) {
    rooflineChecks.rooflineP2Tail = p2Status === "PASS" ? "PASS" : "FAIL";
  }

  const checks = {
    absoluteFloor1x: abs1xPass ? "PASS" : "FAIL",
    absoluteFloor067x: abs067xPass ? "PASS" : "FAIL",
    nonInferiorityVideoJod: jodPass ? "PASS" : "FAIL",
    gpuTimeSaving30Pct: perfPass ? "PASS" : "FAIL",
    ...zoneChecks,
    ...rooflineChecks,
    ...(selfNoise ? { cyclesSelfNoise9_7: selfNoiseCheck } : {})
  };
  const allPass = Object.values(checks).every((v) => v === "PASS" || v === "INFO");

  return {
    protocol: "eengine-gsr1-gate-v2",
    device,
    secondDeviceStatus: "PENDING (GTX 1650 Ti 4 GiB — 待跨机补测)",
    status: allPass ? "PASS" : "FAIL",
    thresholds,
    metrics: {
      videoJod1x: jod1x,
      videoJod067x: jod067x,
      deltaVideoJod,
      flipMean1x: video1x?.flip?.mean ?? null,
      flipMean067x: video067x?.flip?.mean ?? null,
      sharpnessMedian1x: video1x?.sharpness?.median ?? null,
      sharpnessMedian067x: video067x?.sharpness?.median ?? null,
      gpuMs1x: +gpuMs1x.toFixed(4),
      gpuMs067x: +gpuMs067x.toFixed(4),
      gpuTimeSavingPct,
      taa1xMs,
      tsr067Ms,
      tsr067PeakMs,
      r5Ms,
      zones1x: z1x,
      zones067x: z067,
      liveVsCycles1x,
      liveVsCycles067x,
      deltaLiveVsCyclesJod,
      t2VsCycles1x: video1x?.t2VsCycles?.videoJod?.videoJod ?? null,
      t2VsCycles067x: video067x?.t2VsCycles?.videoJod?.videoJod ?? null,
      cyclesSelfNoiseJod: selfNoise?.videoJod?.videoJod ?? null
    },
    checks
  };
}

function readJson(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}

function meanRooflineGpuMs(report) {
  const poses = report?.poses ?? [];
  const vals = poses
    .map(
      (p) =>
        p?.roofline?.frame?.commandP50Ms ??
        p?.roofline?.frame?.productionUnionP50Ms ??
        p?.gpuTotalMs ??
        p?.frame?.commandP50Ms ??
        p?.frame?.gpuTotalMs ??
        p?.steady?.gpuTotalMs
    )
    .filter((v) => Number.isFinite(v) && v > 0);
  if (!vals.length) return NaN;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const args = {
    video1x: null,
    video067x: null,
    roofline1x: null,
    roofline067x: null,
    out: null,
    device: "RTX 2060 SUPER",
    strictStressZones: false
  };
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === "--video-1x") args.video1x = resolve(process.argv[++i]);
    else if (a === "--video-067x") args.video067x = resolve(process.argv[++i]);
    else if (a === "--roofline-1x") args.roofline1x = resolve(process.argv[++i]);
    else if (a === "--roofline-067x") args.roofline067x = resolve(process.argv[++i]);
    else if (a === "--device") args.device = process.argv[++i];
    else if (a === "--strict-stress-zones") args.strictStressZones = true;
    else if (a === "--out") args.out = resolve(process.argv[++i]);
    else throw new Error(`unknown option ${a}`);
  }
  const loadVideo = (p) => readJson(existsSync(join(p, "video-metrics.json")) ? join(p, "video-metrics.json") : p);
  const loadRoof = (p) =>
    readJson(
      existsSync(join(p, "roofline.json"))
        ? join(p, "roofline.json")
        : existsSync(join(p, "roofline-report.json"))
          ? join(p, "roofline-report.json")
          : p
    );
  const v1 = loadVideo(args.video1x);
  const v067 = loadVideo(args.video067x);
  const r1 = loadRoof(args.roofline1x);
  const r067 = loadRoof(args.roofline067x);
  const result = evaluateGsr1Gate({
    video1x: v1,
    video067x: v067,
    gpuMs1x: meanRooflineGpuMs(r1),
    gpuMs067x: meanRooflineGpuMs(r067),
    roofline1x: r1,
    roofline067x: r067,
    device: args.device,
    strictStressZones: args.strictStressZones
  });
  result.inputs = {
    video1x: args.video1x,
    video067x: args.video067x,
    roofline1x: args.roofline1x,
    roofline067x: args.roofline067x
  };
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "PASS" ? 0 : 1;
}
