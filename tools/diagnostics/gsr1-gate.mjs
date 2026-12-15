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
  maxVideoJodLoss: 0.15,
  minGpuTimeSavingPct: 30.0,
  minCyclesSelfNoiseJod: 9.7
});

export function evaluateGsr1Gate({ video1x, video067x, gpuMs1x, gpuMs067x, device = "RTX 2060 SUPER", thresholds = G_SR1_THRESHOLDS }) {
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

  const checks = {
    nonInferiorityVideoJod: jodPass ? "PASS" : "FAIL",
    gpuTimeSaving30Pct: perfPass ? "PASS" : "FAIL",
    ...(selfNoise ? { cyclesSelfNoise9_7: selfNoiseCheck } : {})
  };
  const allPass = Object.values(checks).every((v) => v === "PASS" || v === "INFO");

  return {
    protocol: "eengine-gsr1-gate-v1",
    device,
    secondDeviceStatus: "PENDING (GTX 1650 Ti 4 GiB — 待另一台设备实机补测)",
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
  const args = { video1x: null, video067x: null, roofline1x: null, roofline067x: null, out: null, device: "RTX 2060 SUPER" };
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === "--video-1x") args.video1x = resolve(process.argv[++i]);
    else if (a === "--video-067x") args.video067x = resolve(process.argv[++i]);
    else if (a === "--roofline-1x") args.roofline1x = resolve(process.argv[++i]);
    else if (a === "--roofline-067x") args.roofline067x = resolve(process.argv[++i]);
    else if (a === "--device") args.device = process.argv[++i];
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
    device: args.device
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
