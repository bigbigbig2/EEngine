import assert from "node:assert/strict";
import test from "node:test";
import "../../engine/tests/webgpu-test-globals.mjs";
import { evaluateGsr1Gate, G_SR1_THRESHOLDS } from "../diagnostics/gsr1-gate.mjs";
import { evaluateCameraTrajectory, parseVideoArgs } from "../diagnostics/video-parity.mjs";
import {
  NATIVE_TAA_WGSL,
  NATIVE_TSR_PREPARE_WGSL,
  NATIVE_TSR_ACCUMULATE_WGSL
} from "../../engine/.test-dist/render/temporal/NativeTaaRuntime.js";
import { SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL } from "../../engine/.test-dist/shaders/native/native_transparency.js";
import { RENDER_QUALITY_PRESETS } from "../../engine/.test-dist/render/RendererConfig.js";

test("Card I/TSR-b: G-SR1 gate enforces non-inferiority <= 0.15 JOD, GPU time saving >= 30%, and self-noise >= 9.7", () => {
  assert.equal(G_SR1_THRESHOLDS.maxVideoJodLoss, 0.15);
  assert.equal(G_SR1_THRESHOLDS.minGpuTimeSavingPct, 30.0);
  assert.equal(G_SR1_THRESHOLDS.minCyclesSelfNoiseJod, 9.7);

  const pass = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.42 }, flip: { mean: 0.031 }, sharpness: { median: 0.99 } },
    video067x: {
      videoJod: { videoJod: 9.31 },
      flip: { mean: 0.035 },
      sharpness: { median: 0.96 },
      cyclesSelfNoise: { videoJod: { videoJod: 9.84 }, passes9_7: true }
    },
    gpuMs1x: 16.58,
    gpuMs067x: 10.49
  });
  assert.equal(pass.status, "PASS");
  assert.equal(pass.checks.nonInferiorityVideoJod, "PASS");
  assert.equal(pass.checks.gpuTimeSaving30Pct, "PASS");
  assert.equal(pass.checks.cyclesSelfNoise9_7, "PASS");
  assert.ok(pass.metrics.deltaVideoJod <= 0.15);
  assert.ok(pass.metrics.gpuTimeSavingPct >= 30.0);

  // Negative control 1: JOD regression > 0.15 JOD must FAIL.
  const failJod = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.5 } },
    video067x: { videoJod: { videoJod: 9.2 } },
    gpuMs1x: 16.5,
    gpuMs067x: 10.5
  });
  assert.equal(failJod.status, "FAIL");
  assert.equal(failJod.checks.nonInferiorityVideoJod, "FAIL");

  // Negative control 2: GPU time saving < 30% must FAIL.
  const failPerf = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.4 } },
    video067x: { videoJod: { videoJod: 9.4 } },
    gpuMs1x: 16.0,
    gpuMs067x: 12.0
  });
  assert.equal(failPerf.status, "FAIL");
  assert.equal(failPerf.checks.gpuTimeSaving30Pct, "FAIL");

  // Negative control 3: Reference self-noise < 9.7 JOD must FAIL.
  const failNoise = evaluateGsr1Gate({
    video1x: { videoJod: { videoJod: 9.4 } },
    video067x: {
      videoJod: { videoJod: 9.4 },
      cyclesSelfNoise: { videoJod: { videoJod: 9.2 }, passes9_7: false }
    },
    gpuMs1x: 16.0,
    gpuMs067x: 10.0
  });
  assert.equal(failNoise.status, "FAIL");
  assert.equal(failNoise.checks.cyclesSelfNoise9_7, "FAIL");
});

test("Card I/TSR-b: R9/R4 virtual motion, R5 Separate Translucency Lanczos2+temporal, and balanced LOD contracts", () => {
  // R9 + R4 wired in both 1.0x TAA and <1.0x TSR Prepare within WebGPU Core limits.
  assert.match(NATIVE_TAA_WGSL, /reflection_virtual_motion: texture_2d<f32>/);
  assert.match(NATIVE_TAA_WGSL, /params\.has_reflection_vmotion != 0u/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /reflection_virtual_motion: texture_2d<f32>/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /params\.has_reflection_vmotion != 0u/);
  assert.ok((NATIVE_TSR_PREPARE_WGSL.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? []).length <= 4);
  assert.ok((NATIVE_TSR_ACCUMULATE_WGSL.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? []).length <= 4);

  // R5 Separate Translucency uses deringed Lanczos2 + temporal history clamping (<= 4 storage textures).
  assert.match(SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL, /sep_lanczos2_sq/);
  assert.match(SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL, /prev_separate_history/);
  assert.match(SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL, /next_separate_history/);
  assert.equal((SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? []).length, 2);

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
