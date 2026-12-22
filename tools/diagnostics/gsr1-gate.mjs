#!/usr/bin/env node
/**
 * Card I/TSR-b Adoption Gate G-SR1 Evaluator (plan V2 §2 & §6.I):
 *
 * One-sided non-inferiority gate comparing `E(0.67) - U` against `E(1.0) - U` on identical
 * 60 FPS spline trajectories + paired GPU Roofline frame times:
 * Raw scores are retained separately from product coverage. Device labels never select budgets.
 * Usage:
 *   node tools/diagnostics/gsr1-gate.mjs --video-1x <dir> --video-067x <dir> \
 *     --roofline-1x <roofline-report.json> --roofline-067x <roofline-report.json> \
 *     [--out <path.json>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { combine, DECISION_PROTOCOL, exitCodeFor } from "./verdict.mjs";

const temporalCase = JSON.parse(readFileSync(new URL("../../validation/labs/proving-ground/pg-range-temporal-tsr/thresholds.json", import.meta.url), "utf8"));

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
  maxZone3OpticalFlipMean: 0.06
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
        const ms = s?.p50Ms;
        if (Number.isFinite(ms) && ms >= 0) {
          sum += ms;
          found = true;
        }
      }
    }
    if (!found) return null;
    vals.push(sum);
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
  device = null,
  budgets = {},
  thresholds = G_SR1_THRESHOLDS
}) {
  const invalid = (reason) => ({
    status: "INVALID", reason, raw: { status: "INVALID", exitCode: 2 },
    decision: { protocol: DECISION_PROTOCOL, status: "INVALID", issues: [{ status: "INVALID", reason }] }
  });
  const jod1x = video1x?.videoJod?.videoJod;
  const jod067x = video067x?.videoJod?.videoJod;
  if (!Number.isFinite(jod1x) || !Number.isFinite(jod067x)) {
    return invalid("missing videoJod in video1x or video067x");
  }
  if (!Number.isFinite(gpuMs1x) || !Number.isFinite(gpuMs067x) || gpuMs1x <= 0 || gpuMs067x <= 0) {
    return invalid("missing positive gpuMs1x or gpuMs067x");
  }
  const deltaVideoJod = jod1x - jod067x;
  const gpuTimeSavingPct = (gpuMs1x - gpuMs067x) / gpuMs1x * 100;
  const abs1xPass = jod1x >= thresholds.minVideoJod1x;
  const abs067xPass = jod067x >= thresholds.minVideoJod067x;
  const jodPass = jod1x <= jod067x + thresholds.maxVideoJodLoss;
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

  const z067 = video067x?.zones ?? null;
  const z1x = video1x?.zones ?? null;
  const zoneChecks = {};
  const required = {};
  if (!video1x.keys?.frozen || !video067x.keys?.frozen || !video1x.referenceDomain || !video067x.referenceDomain ||
      !Number.isFinite(video1x.lockedExposure) || !Number.isFinite(video067x.lockedExposure)) {
    required.referencePair = "UNCOVERED";
  } else {
    required.referencePair = video1x.keys.frozen === video067x.keys.frozen &&
      video1x.referenceDomain === "T2" && video067x.referenceDomain === "T2" &&
      video1x.renderScale === 1 && video067x.renderScale === 0.67 &&
      video1x.lockedExposure > 0 && video1x.lockedExposure === video067x.lockedExposure &&
      video1x.frames?.length > 0 && video1x.frames.length === video067x.frames?.length &&
      video1x.frames.every((row, index) => row.frame === index && video067x.frames[index].frame === index)
        ? "PASS" : "INVALID";
  }
  const limits = temporalCase.dynamic;
  for (const [suffix, zones] of [["1x", z1x], ["067x", z067]]) {
    const video = suffix === "1x" ? video1x : video067x;
    if (video.liveVsCycles || video.t2VsCycles || video.cyclesSelfNoise) {
      required["cyclesSequence" + suffix] = video.cyclesFrames > 0 && video.cyclesFrames === video.frames?.length ? "PASS" : "INVALID";
    }
    const disocc = zones?.zone1Disocclusion;
    const steady = zones?.zone2SteadyMotion;
    const optical = zones?.zone3OpticalParallax;
    const transparent = zones?.zone4R5Translucency;
    const count = video.frames?.length;
    required["cadence" + suffix] = !Number.isSafeInteger(count) || count < 3 ? "UNCOVERED" :
      video.fps === 60 && video.frames.every((row, index) => row.frame === index) ? "PASS" : "INVALID";
    required["submittedViews" + suffix] = !count || !Array.isArray(video.submittedViews) || video.submittedViews.length !== count ? "UNCOVERED" :
      video.submittedViews.every((view, index) => Number.isSafeInteger(view) && view > 0 &&
        (!index || view === video.submittedViews[index - 1] + 1)) ? "PASS" : "INVALID";
    required["display" + suffix] = !video.displayMode ? "UNCOVERED" : video.displayMode === "engine-lut" ? "PASS" : "INVALID";
    required["maskTimeline" + suffix] = count > 1 && disocc?.maskFrames === count - 1 ? "PASS" : "UNCOVERED";
    required["sharpnessTimeline" + suffix] = count > 1 && Number.isInteger(steady?.sharpnessFrames) &&
      steady.sharpnessFrames > 0 && steady.sharpnessFrames < count ? "PASS" : "UNCOVERED";
    required["transparentTimeline" + suffix] = !Array.isArray(transparent?.telemetryFrames) || !count ||
      transparent.telemetryFrames.length !== count ? "UNCOVERED" :
      transparent.telemetryFrames.every((frame, index) => frame === index) ? "PASS" : "INVALID";
    const tag = suffix === "1x" ? suffix : "";
    const check = (key, value, ok) => {
      zoneChecks[key] = !Number.isFinite(value) ? "UNCOVERED" : ok(value) ? "PASS" : "FAIL";
    };
    check("zone1DisoccFlipP95" + tag, disocc?.flipP95, (value) => value <= thresholds.maxZone1DisoccFlipP95);
    const sharpness = suffix === "1x" ? thresholds.minZone2Sharpness1x : thresholds.minZone2Sharpness067x;
    check("zone2Sharpness" + suffix, steady?.sharpnessRetention, (value) => value >= sharpness);
    check("zone2ExcessLog2Rms" + tag, steady?.excessLog2Rms, (value) => value <= thresholds.maxZone2ExcessLog2Rms);
    check("zone3OpticalFlipMean" + tag, optical?.flipMean, (value) => value <= thresholds.maxZone3OpticalFlipMean);
    check("zone4R5GhostFlicker" + tag, transparent?.ghostFlicker, (value) => value <= thresholds.maxZone4R5GhostFlicker);
    check("zone4R5NoAlphaOneFallback" + tag, transparent?.fallbackAlphaOneFrames, (value) => value === 0);
    for (const [name, zone] of [["disocclusion", disocc], ["optical", optical], ["transparent", transparent]]) {
      required[name + suffix] = Number.isSafeInteger(zone?.pixels) && zone.pixels > 0 ? "PASS" : "UNCOVERED";
    }
    required["motion" + suffix] = Number.isSafeInteger(steady?.movingPairs) && steady.movingPairs > 0 ? "PASS" : "UNCOVERED";
    required["sharpness" + suffix] = !Number.isFinite(steady?.sharpnessRetention) ? "UNCOVERED" : steady.sharpnessRetention >= limits.zone2SharpnessMin ? "PASS" : "FAIL";
    required["flicker" + suffix] = !Number.isFinite(steady?.flickerP99) ? "UNCOVERED" : steady.flickerP99 <= limits.zone2FlickerP99Max ? "PASS" : "FAIL";
  }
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
  const r5Ms = roofline067x ? extractScopeMs(roofline067x, /^Transparency\/separate composite$/i) : null;
  const rcasMs = roofline067x ? extractScopeMs(roofline067x, /^Temporal\/NativeTSR edge rcas$/i) : null;
  const tsr067Ms = roofline067x?.temporal?.frameAlignedMs ?? null;
  for (const [key, report, value] of [["Taa1xMs", roofline1x, taa1xMs], ["Tsr067Ms", roofline067x, tsr067CoreMs], ["R5Ms", roofline067x, r5Ms]]) {
    if (!report) continue;
    const cap = budgets[key];
    rooflineChecks["roofline" + key] = Number.isFinite(value) && value >= 0 &&
      (cap === undefined || (Number.isFinite(cap) && cap > 0 && value <= cap)) ? "PASS" : "FAIL";
  }
  for (const [key, report] of [["native", roofline1x], ["scaled", roofline067x]]) {
    const tails = report?.poses?.map((pose) => pose.tail?.status) ?? [];
    if (report?.p2) tails.push(report.p2.status);
    required["tail:" + key] = tails.includes("FAIL") ? "FAIL" : tails.length && tails.every((status) => status === "PASS") ? "PASS" : "UNCOVERED";
  }
  if (!Number.isFinite(tsr067Ms) || tsr067Ms <= 0) required.frameAlignedTsr = "UNCOVERED";
  const checks = {
    absoluteFloor1x: abs1xPass ? "PASS" : "FAIL",
    absoluteFloor067x: abs067xPass ? "PASS" : "FAIL",
    nonInferiorityVideoJod: jodPass ? "PASS" : "FAIL",
    gpuTimeSaving30Pct: perfPass ? "PASS" : "FAIL",
    ...zoneChecks,
    ...rooflineChecks,
    ...(selfNoise ? { cyclesSelfNoise9_7: selfNoiseCheck } : {})
  };
  const status = combine(Object.values(checks));
  const issues = [];
  const scoreKeys = new Set(["absoluteFloor1x", "absoluteFloor067x", "nonInferiorityVideoJod"]);
  for (const [key, result] of Object.entries({ ...checks, ...required })) {
    if (result !== "PASS") issues.push({ key, status: result === "FAIL" && scoreKeys.has(key) ? "PENDING" : result });
  }
  if (jod1x < limits.videoJod1xMin || jod067x < limits.videoJod067xMin || deltaVideoJod > limits.deltaVideoJodMax) {
    issues.push({ key: "caseVideoScores", status: "PENDING" });
  }
  if (!video1x?.caseId || !video067x?.caseId || !video1x?.domain || !video067x?.domain) {
    issues.push({ key: "inputIdentity", status: "UNCOVERED" });
  } else if (video1x.caseId !== video067x.caseId || video1x.domain !== video067x.domain || video1x.fps !== video067x.fps) {
    issues.push({ key: "inputIdentity", status: "INVALID" });
  }

  return {
    protocol: "eengine-gsr1-gate-v3",
    device,
    status,
    raw: { status, exitCode: exitCodeFor(status) },
    decision: { protocol: DECISION_PROTOCOL, status: issues.length ? combine(issues.map((issue) => issue.status)) : "PASS", issues },
    required,
    budgets,
    caseThresholds: limits,
    domains: { primary: "live/T2", independent: [video1x.cyclesTier ?? null, video067x.cyclesTier ?? null],
      selfNoise: [video1x.cyclesSelfNoise ?? null, video067x.cyclesSelfNoise ?? null] },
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
      tsr067CoreMs,
      tsr067ResurrectMs,
      rcasMs,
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
  const vals = poses.map((pose) => pose?.roofline?.frame?.commandP50Ms);
  if (!vals.length || !vals.every((value) => Number.isFinite(value) && value > 0)) return NaN;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const args = {
    video1x: null,
    video067x: null,
    roofline1x: null,
    roofline067x: null,
    out: null,
    device: null
  };
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === "--video-1x") args.video1x = resolve(process.argv[++i]);
    else if (a === "--video-067x") args.video067x = resolve(process.argv[++i]);
    else if (a === "--roofline-1x") args.roofline1x = resolve(process.argv[++i]);
    else if (a === "--roofline-067x") args.roofline067x = resolve(process.argv[++i]);
    else if (a === "--device") args.device = process.argv[++i];
    else if (a === "--strict-stress-zones") continue;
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
  process.exitCode = exitCodeFor(result.status);
}
