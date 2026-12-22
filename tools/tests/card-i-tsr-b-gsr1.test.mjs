import assert from "node:assert/strict";
import test from "node:test";
import "../../engine/tests/webgpu-test-globals.mjs";
import { evaluateGsr1Gate, G_SR1_THRESHOLDS } from "../diagnostics/gsr1-gate.mjs";
import { evaluateCameraTrajectory, parseVideoArgs } from "../diagnostics/video-parity.mjs";
import {
  NATIVE_TSR_1X_FUSED_WGSL,
  NATIVE_TSR_PREPARE_WGSL,
  NATIVE_TSR_ACCUMULATE_WGSL
} from "../../engine/.test-dist/render/temporal/NativeTaaRuntime.js";
import { SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL } from "../../engine/.test-dist/shaders/native/native_transparency.js";
import { RENDER_QUALITY_PRESETS } from "../../engine/.test-dist/render/RendererConfig.js";

test("V5 M6 G-SR1 gate enforces calibrated stress-range floors (9.40 / 9.10), delta <= 0.30, saving >= 30%, linear sharpness, excessLog2Rms <= 0.02, R5 RGB L1 <= 1.5%, Roofline & self-noise >= 9.7", () => {
  assert.equal(G_SR1_THRESHOLDS.minVideoJod1x, 9.4);
  assert.equal(G_SR1_THRESHOLDS.minVideoJod067x, 9.1);
  assert.equal(G_SR1_THRESHOLDS.maxVideoJodLoss, 0.3);
  assert.equal(G_SR1_THRESHOLDS.minGpuTimeSavingPct, 30.0);
  assert.equal(G_SR1_THRESHOLDS.minCyclesSelfNoiseJod, 9.7);
  assert.equal(G_SR1_THRESHOLDS.minZone2Sharpness1x, 0.9);
  assert.equal(G_SR1_THRESHOLDS.minZone2Sharpness067x, 0.85);
  assert.equal(G_SR1_THRESHOLDS.maxZone2ExcessLog2Rms, 0.02);
  assert.equal(G_SR1_THRESHOLDS.maxZone4R5GhostFlicker, 0.015);
  assert.ok(!Object.keys(G_SR1_THRESHOLDS).some((key) => /2060|1650/.test(key)));

  const cleanZones1x = {
    zone1Disocclusion: { flipP95: 0.11 },
    zone2SteadyMotion: { sharpnessRetention: 0.94, excessLog2Rms: 0.005 },
    zone3OpticalParallax: { flipMean: 0.04 },
    zone4R5Translucency: { ghostFlicker: 0.005, fallbackAlphaOneFrames: 0 }
  };
  const cleanZones067x = {
    zone1Disocclusion: { flipP95: 0.11 },
    zone2SteadyMotion: { sharpnessRetention: 0.87, excessLog2Rms: -0.003 },
    zone3OpticalParallax: { flipMean: 0.04 },
    zone4R5Translucency: { ghostFlicker: 0.007, fallbackAlphaOneFrames: 0 }
  };

  const pass = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.45 }, flip: { mean: 0.047 }, sharpness: { median: 0.94 }, zones: cleanZones1x },
    video067x: {
      videoJod: { videoJod: 9.16 },
      flip: { mean: 0.059 },
      sharpness: { median: 0.87 },
      zones: cleanZones067x,
      cyclesSelfNoise: { videoJod: { videoJod: 9.84 }, passes9_7: true }
    },
    gpuMs1x: 21.63,
    gpuMs067x: 13.43
  });
  assert.equal(pass.status, "PASS");
  assert.equal(pass.decision.status, "FAIL");
  assert.equal(pass.required.sharpness067x, "FAIL");
  assert.equal(pass.required.motion067x, "UNCOVERED");
  assert.equal(pass.checks.absoluteFloor1x, "PASS");
  assert.equal(pass.checks.absoluteFloor067x, "PASS");
  assert.equal(pass.checks.nonInferiorityVideoJod, "PASS");
  assert.equal(pass.checks.gpuTimeSaving30Pct, "PASS");
  assert.equal(pass.checks.cyclesSelfNoise9_7, "PASS");
  assert.equal(pass.checks.zone1DisoccFlipP95, "PASS");
  assert.equal(pass.checks.zone2Sharpness1x, "PASS");
  assert.equal(pass.checks.zone2Sharpness067x, "PASS");
  assert.equal(pass.checks.zone2ExcessLog2Rms, "PASS");
  assert.equal(pass.checks.zone4R5GhostFlicker, "PASS");
  assert.equal(pass.checks.zone4R5NoAlphaOneFallback, "PASS");
  assert.ok(pass.metrics.deltaVideoJod <= 0.3);
  assert.ok(pass.metrics.gpuTimeSavingPct >= 30.0);

  // V5 Negative control 0: both 1.0x and 0.67x equally bad (delta=0) MUST FAIL absolute floor!
  const failAbs = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 8.5 } },
    video067x: { videoJod: { videoJod: 8.5 } },
    gpuMs1x: 16.5,
    gpuMs067x: 10.5
  });
  assert.equal(failAbs.status, "FAIL");
  assert.equal(failAbs.checks.absoluteFloor1x, "FAIL");
  assert.equal(failAbs.checks.absoluteFloor067x, "FAIL");

  // Negative control 1: JOD regression > 0.30 JOD must FAIL.
  const failJod = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.6 } },
    video067x: { videoJod: { videoJod: 9.2 } },
    gpuMs1x: 16.5,
    gpuMs067x: 10.5
  });
  assert.equal(failJod.status, "FAIL");
  assert.equal(failJod.checks.nonInferiorityVideoJod, "FAIL");

  // Negative control 2: GPU time saving < 30% must FAIL.
  const failPerf = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.5 } },
    video067x: { videoJod: { videoJod: 9.3 } },
    gpuMs1x: 16.0,
    gpuMs067x: 12.0
  });
  assert.equal(failPerf.status, "FAIL");
  assert.equal(failPerf.checks.gpuTimeSaving30Pct, "FAIL");

  // Negative control 3: Reference self-noise < 9.7 JOD must FAIL.
  const failNoise = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.5 } },
    video067x: {
      videoJod: { videoJod: 9.3 },
      cyclesSelfNoise: { videoJod: { videoJod: 9.2 }, passes9_7: false }
    },
    gpuMs1x: 16.0,
    gpuMs067x: 10.0
  });
  assert.equal(failNoise.status, "FAIL");
  assert.equal(failNoise.checks.cyclesSelfNoise9_7, "FAIL");

  // V5 Negative control 4: R5 alphaBlend=1 fallback & excess shimmer > 0.02 must FAIL.
  const failZone4 = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.5 }, zones: cleanZones1x },
    video067x: {
      videoJod: { videoJod: 9.3 },
      zones: {
        ...cleanZones067x,
        zone2SteadyMotion: { sharpnessRetention: 0.87, excessLog2Rms: 0.035 },
        zone4R5Translucency: { ghostFlicker: 0.008, fallbackAlphaOneFrames: 12 }
      }
    },
    gpuMs1x: 16.0,
    gpuMs067x: 10.0
  });
  assert.equal(failZone4.status, "FAIL");
  assert.equal(failZone4.checks.zone2ExcessLog2Rms, "FAIL");
  assert.equal(failZone4.checks.zone4R5NoAlphaOneFallback, "FAIL");

  // V5 Negative control 5: supplied Roofline reports missing taa1xMs / tsr067Ms / r5Ms MUST FAIL (never skip null).
  const emptyRoof = { poses: [{ roofline: { scopes: [] } }] };
  const failMissingRoof = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.5 }, zones: cleanZones1x },
    video067x: { videoJod: { videoJod: 9.3 }, zones: cleanZones067x },
    gpuMs1x: 21.63,
    gpuMs067x: 13.43,
    roofline1x: emptyRoof,
    roofline067x: emptyRoof
  });
  assert.equal(failMissingRoof.status, "FAIL");
  assert.equal(failMissingRoof.metrics.taa1xMs, null);
  assert.equal(failMissingRoof.metrics.tsr067Ms, null);
  assert.equal(failMissingRoof.metrics.r5Ms, null);
  assert.equal(failMissingRoof.checks.rooflineTaa1xMs, "FAIL");
  assert.equal(failMissingRoof.checks.rooflineTsr067Ms, "FAIL");
  assert.equal(failMissingRoof.checks.rooflineR5Ms, "FAIL");
});

test("G-SR1: pressure zones never become optional and labels cannot waive evidence", () => {
  const video = {
    caseId: "pg-range-temporal-tsr", domain: "post-translucency", fps: 60, videoJod: { videoJod: 9.8 },
    zones: {
      zone1Disocclusion: { flipP95: 0.05, pixels: 300 },
      zone2SteadyMotion: { sharpnessRetention: 0.99, excessLog2Rms: 0, movingPairs: 80, flickerP99: 0.01 },
      zone3OpticalParallax: { flipMean: 0.02, pixels: 50 },
      zone4R5Translucency: { pixels: 60, ghostFlicker: 0, fallbackAlphaOneFrames: 0 }
    }
  };
  const evaluate = (overrides) => evaluateGsr1Gate({ video1x: video, video067x: video, gpuMs1x: 10, gpuMs067x: 6, ...overrides });
  for (const arm of ["video1x", "video067x"]) {
    const failed = structuredClone(video);
    failed.zones.zone1Disocclusion.flipP95 = 0.8;
    assert.equal(evaluate({ [arm]: failed, strictStressZones: false }).decision.status, "FAIL");
    const gap = structuredClone(video);
    gap.frames = [{ frame: 0 }, { frame: 2 }, { frame: 3 }];
    gap.submittedViews = [10, 11, 13];
    gap.zones.zone4R5Translucency.telemetryFrames = [0, 1, 1];
    const gate = evaluate({ [arm]: gap });
    for (const kind of ["cadence", "submittedViews", "transparentTimeline"]) {
      assert.ok(gate.decision.issues.some(issue => issue.key.startsWith(kind) && issue.status === "INVALID"));
    }
    const optical = structuredClone(video);
    optical.zones.zone3OpticalParallax.flipMean = 0.9;
    assert.equal(evaluate({ [arm]: optical }).status, "FAIL");
    delete optical.zones.zone3OpticalParallax;
    assert.equal(evaluate({ [arm]: optical }).status, "UNCOVERED");
    const empty = structuredClone(video);
    empty.zones.zone2SteadyMotion.movingPairs = 0;
    assert.ok(evaluate({ [arm]: empty }).decision.issues.some((issue) => issue.key.startsWith("motion")));
  }
  const emptyRoof = { poses: [{ roofline: { scopes: [] } }] };
  const checks = (device) => evaluate({ roofline1x: emptyRoof, roofline067x: emptyRoof, device }).checks;
  assert.deepEqual(checks("unknown"), checks("RTX 2060 SUPER"));
  assert.equal(checks("unknown").rooflineR5Ms, "FAIL");
  assert.equal(evaluate({ gpuMs067x: 7.0001 }).checks.gpuTimeSaving30Pct, "FAIL");
});

test("Card I/TSR-b: R9/R4 virtual motion, R5 Separate Translucency Lanczos2+temporal, and balanced LOD contracts", () => {
  // R9 + R4 + M5 optical virtual motion wired in both 1.0x unified fused and <1.0x TSR Prepare within WebGPU Core limits.
  assert.match(NATIVE_TSR_1X_FUSED_WGSL, /reflection_virtual_motion: texture_2d<f32>/);
  assert.match(NATIVE_TSR_1X_FUSED_WGSL, /params\.has_reflection_vmotion != 0u/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /reflection_virtual_motion: texture_2d<f32>/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /params\.has_reflection_vmotion != 0u/);
  assert.ok((NATIVE_TSR_PREPARE_WGSL.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? []).length <= 4);
  assert.ok((NATIVE_TSR_ACCUMULATE_WGSL.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? []).length <= 4);

  // R5 Separate Translucency uses 3D MV reprojection + depth occlusion + conflict guard (<= 4 storage textures).
  assert.match(SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL, /sep_lanczos2_sq|sep_sample_history_cr5/);
  assert.match(SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL, /prev_separate_history/);
  assert.match(SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL, /next_separate_history/);
  assert.ok((SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? []).length <= 4);

  // Balanced preset decouples geometry LOD from renderScale 0.67.
  assert.equal(RENDER_QUALITY_PRESETS.balanced.renderScale, 0.67);
  assert.equal(RENDER_QUALITY_PRESETS.balanced.sseThreshold, RENDER_QUALITY_PRESETS.quality.sseThreshold);
  assert.equal(RENDER_QUALITY_PRESETS.balanced.motionSseScale, RENDER_QUALITY_PRESETS.quality.motionSseScale);
  assert.equal(RENDER_QUALITY_PRESETS.balanced.peripherySseBoost, RENDER_QUALITY_PRESETS.quality.peripherySseBoost);

  // video-parity CLI parses Cycles multi-seed and resolution-switch options.
  const parsed = parseVideoArgs(["--cycles-every", "1", "--cycles-samples", "64", "--cycles-seed-count", "2", "--render-scale-switch"]);
  assert.equal(parsed.cyclesEvery, 1);
  assert.equal(parsed.cyclesSamples, 64);
  assert.equal(parsed.cyclesSeedCount, 2);
  assert.equal(parsed.renderScaleSwitch, true);

  // Continuous 60 FPS spline trajectory interpolates endpoints cleanly.
  const kfs = [
    { position: [0, 2, 0], target: [0, 1, -5] },
    { position: [4, 2, 0], target: [2, 1, -5] }
  ];
  assert.deepEqual(evaluateCameraTrajectory(kfs, 0, 10).position, [0, 2, 0]);
  assert.deepEqual(evaluateCameraTrajectory(kfs, 9, 10).position, [4, 2, 0]);
});
