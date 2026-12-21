import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  STREAMING_CAMERA_WORDS,
  STREAMING_CUT_ROTATION,
  streamingCameraMotionIntensity,
  streamingCameraState
} from "../../.test-dist/render/pipeline/StreamingCamera.js";
import {
  giScreenProbeScreenTraceWgsl,
  giEdgeStabilizeWgsl
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { SSSR_TEMPORAL_WGSL } from "../../.test-dist/shaders/sssr/sssr_temporal.js";
import {
  NATIVE_TSR_1X_FUSED_WGSL,
  NATIVE_TSR_ACCUMULATE_WGSL,
  NATIVE_TSR_BLOCK_SHADING_WGSL,
  NATIVE_TSR_PREPARE_WGSL
} from "../../.test-dist/render/temporal/NativeTaaRuntime.js";

function makeCamera(yawRad, x = 0, y = 0, z = 0) {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  const worldMatrix = new Float32Array([
    c, 0, -s, 0,
    0, 1, 0, 0,
    s, 0, c, 0,
    x, y, z, 1
  ]);
  const projectionMatrix = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0, -1,
    0, 0, 0.1, 0
  ]);
  return { worldMatrix, projectionMatrix };
}

test("StreamingCamera treats fast 45-deg whips as moving without cancelling requests and deadzones micro-nudges", () => {
  assert.ok(STREAMING_CUT_ROTATION >= (70 * Math.PI) / 180);
  const prev = new Float32Array(STREAMING_CAMERA_WORDS);
  const baseCam = makeCamera(0);
  assert.equal(streamingCameraState(undefined, baseCam, prev), "cut");

  // Micro-nudge (0.05 deg) stays inside SSE motion deadzone.
  const microCam = makeCamera((0.05 * Math.PI) / 180);
  assert.equal(streamingCameraMotionIntensity(prev, microCam), 0);

  // Fast 45-deg mouse whip stays "moving" (does NOT fire "cut" that cancels geometry streaming).
  const whipCam = makeCamera((45 * Math.PI) / 180);
  assert.equal(streamingCameraMotionIntensity(prev, whipCam), 1);
  const out = new Float32Array(prev);
  assert.equal(streamingCameraState(prev, whipCam, out), "moving");

  // True 90-deg teleport snap still triggers "cut".
  const snapCam = makeCamera((90 * Math.PI) / 180);
  const out2 = new Float32Array(prev);
  assert.equal(streamingCameraState(prev, snapCam, out2), "cut");
});

test("Whip-motion shader invariants guard GI, SSSR, and NativeTSR/TAA against regressions", () => {
  const traceWgsl = giScreenProbeScreenTraceWgsl(false, 4);
  assert.ok(traceWgsl.includes("wg_top_blocks"));

  const edgeWgsl = giEdgeStabilizeWgsl();
  assert.ok(!edgeWgsl.includes("let worldN = outCoord + vec2i(dx, dy);"));
  assert.ok(edgeWgsl.includes("worldIrr.coverage"));
  assert.ok(
    edgeWgsl.indexOf("relDc * invR") < edgeWgsl.indexOf("gi_world_irradiance(worldPos, geoN)"),
    "on-screen co-depth relief gather must run before 3D SurfaceCache blind-spot fallback"
  );
  assert.ok(
    !edgeWgsl.includes("curHistNorm < 0.08 || curConf < 0.40"),
    "Stage 2 must never overwrite probe-covered moving walls with coarse SurfaceCache voxels"
  );

  assert.ok(SSSR_TEMPORAL_WGSL.includes("clamp(selected.color, mean - extent, mean + extent)"));
  assert.ok(SSSR_TEMPORAL_WGSL.includes("slow_refl_react"));
  assert.ok(SSSR_TEMPORAL_WGSL.includes("v_clip.w > 0.05"));

  // M6 Unified Native TSR v2 (3-Pass <1.0x + 2-Pass fused 1.0x, zero divergence):
  // - Perspective-adaptive depthPrevious disocclusion (R10)
  // - 5-tap HW bilinear Catmull-Rom with 1-tap static fast path & convex-hull anti-ringing clamp
  // - Independent 8-frame block shading-change detector decoupled from geometric lock (R1-R3)
  // - Piecewise-linear knee tonemap on [0, K] with full FP16 65504 preservation (Q12/R12)
  assert.ok(NATIVE_TSR_PREPARE_WGSL.includes("compute_depth_disocclusion("));
  assert.ok(NATIVE_TSR_BLOCK_SHADING_WGSL.includes("block_memory_out"));
  assert.ok(NATIVE_TSR_ACCUMULATE_WGSL.includes("let vel_px = clamp_render_pixel(input_position);"));
  assert.ok(NATIVE_TSR_ACCUMULATE_WGSL.includes("textureLoad(dilated_velocity, vel_px, 0)"));
  assert.ok(NATIVE_TSR_ACCUMULATE_WGSL.includes("sample_history_catmull_rom_5tap("));
  assert.ok(NATIVE_TSR_ACCUMULATE_WGSL.includes("knee_tonemap("));
  assert.ok(NATIVE_TSR_ACCUMULATE_WGSL.includes("min(1.99"));
  assert.ok(NATIVE_TSR_1X_FUSED_WGSL.includes("compute_depth_disocclusion("));
  assert.ok(NATIVE_TSR_1X_FUSED_WGSL.includes("sample_history_catmull_rom_5tap("));
  assert.ok(NATIVE_TSR_1X_FUSED_WGSL.includes("knee_tonemap("));
  assert.ok(!NATIVE_TSR_1X_FUSED_WGSL.includes("static_lock"), "1.0x unified TAA must not re-introduce static_lock ghosting");
  assert.ok(!NATIVE_TSR_ACCUMULATE_WGSL.includes("min(y, 0.9990)"), "TSR must not clip specular radiance via 0.9990 Reinhard");
});
