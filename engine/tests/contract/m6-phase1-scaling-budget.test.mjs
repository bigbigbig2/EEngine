import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const { resolveAdaptiveReflectionResolution } = await import("../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js");
const { planSssrCapacity } = await import("../../.test-dist/render/reflections/SssrAbi.js");
const { CAPTURE_OVERRIDE_IDS, armCaptureOverrides, clearCaptureOverrides } = await import("../../.test-dist/devtools/CaptureOverrides.js");
const { NATIVE_TEMPORAL_MIP_DISOCCLUSION_WGSL } = await import("../../.test-dist/shaders/native/native_temporal_seed.js");
const { nativeSurfaceBindingGroups } = await import("../../.test-dist/shaders/native/native_surface.js");

const limits = {
  maxTextureDimension2D: 8192,
  maxTextureArrayLayers: 256,
  maxBufferSize: 1024 ** 3,
  maxStorageBufferBindingSize: 128 * 1024 ** 2,
  maxUniformBufferBindingSize: 65536,
  maxComputeWorkgroupsPerDimension: 65535,
  maxStorageTexturesPerShaderStage: 4,
  maxStorageBuffersPerShaderStage: 8,
  maxSampledTexturesPerShaderStage: 16,
  maxComputeWorkgroupStorageSize: 16384,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupSizeY: 256
};

test("M6 Phase 1: HybridReflections strictly scales rays & denoise pixels by s^2 on 8 GB and obeys 4 GB cap", () => {
  const res1x = resolveAdaptiveReflectionResolution("low-rate", 1920, 1080, 1920, 1080);
  const p1x = planSssrCapacity(1920, 1080, limits, {}, false, 1, false, res1x);
  assert.equal(p1x.traceMode, 2);

  for (const [scale, w, h] of [
    [0.67, 1286, 724],
    [0.58, 1114, 626],
    [0.50, 960, 540]
  ]) {
    const res8 = resolveAdaptiveReflectionResolution("low-rate", w, h, 1920, 1080);
    assert.equal(res8, "full-rate", `8GB scale ${scale} uses full-rate work surface`);
    const p8 = planSssrCapacity(w, h, limits, {}, false, 1, false, res8);
    assert.equal(p8.traceMode, 2, `8GB scale ${scale} must use 2x2 traceMode=2 (not 2x1 leak)`);
    const expectedRatio = (w * h) / (1920 * 1080);
    const actualRayRatio = p8.tracePixels / p1x.tracePixels;
    assert.ok(
      Math.abs(actualRayRatio - expectedRatio) <= 0.015,
      `scale ${scale} ray ratio ${actualRayRatio.toFixed(4)} must match s^2=${expectedRatio.toFixed(4)}`
    );

    const res4 = resolveAdaptiveReflectionResolution("low-rate", w, h, 1920, 1080, 24 * 1024 * 1024);
    assert.equal(res4, "low-rate", `4GB scale ${scale} must stay low-rate (no 1.8x inversion)`);
    const p4 = planSssrCapacity(w, h, limits, { maxBytes: 24 * 1024 * 1024 }, false, 1, false, res4);
    const p4_1x = planSssrCapacity(
      1920,
      1080,
      limits,
      { maxBytes: 24 * 1024 * 1024 },
      false,
      1,
      false,
      resolveAdaptiveReflectionResolution("low-rate", 1920, 1080, 1920, 1080, 24 * 1024 * 1024)
    );
    assert.ok(p4.workPixels < p4_1x.workPixels, `4GB scale ${scale} work pixels must be < 1.0x`);
    assert.ok(p4.ownedBytes < p4_1x.ownedBytes, `4GB scale ${scale} VRAM must be < 1.0x`);
    assert.ok(p4.ownedBytes <= 24 * 1024 * 1024, `4GB scale ${scale} VRAM must stay <= 24 MiB`);
  }

  // T2 override disables checkerboard on >= 96 MiB tier
  armCaptureOverrides(["sssr.checkerboard"]);
  try {
    const pT2 = planSssrCapacity(1920, 1080, limits, {}, false, 1, false, "full-rate");
    assert.equal(pT2.traceMode, 0, "sssr.checkerboard off must restore 1x1 full-rate trace for T2");
  } finally {
    clearCaptureOverrides();
  }
});

test("M6 Phase 1: CloudView internal sizing, LOD SSE outputHeight, MIP bias + d_safe, Impostor mipBias, syncDepth edge", () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const loweringSrc = readFileSync(resolve(repoRoot, "engine/src/render/program/FrameProgramLowering.ts"), "utf8");
  const zeroEnvSrc = readFileSync(resolve(repoRoot, "engine/src/render/program/ZeroGeometryEnvironment.ts"), "utf8");
  const rendererSrc = readFileSync(resolve(repoRoot, "engine/src/render/pipeline/RendererCore.ts"), "utf8");

  assert.doesNotMatch(loweringSrc, /cloudTargetW\s*=\s*Math\.max/);
  assert.doesNotMatch(zeroEnvSrc, /cloudTargetW\s*=\s*Math\.max/);
  assert.match(zeroEnvSrc, /rcasSharpness:\s*policy === "upscale"/);
  assert.match(rendererSrc, /createPackedHierarchyView\(camera,\s*state\.outputHeight\)/);
  assert.match(loweringSrc, /return baseBias - 0\.25 \* converged;/);
  assert.match(loweringSrc, /t2\.mip-bias-zero/);
  assert.match(loweringSrc, /mipBias:\s*resolveTsrMipBias\(frame\)/);
  assert.match(loweringSrc, /addMipDisocclusionToGraph/);
  assert.match(loweringSrc, /postTaaDepth = syncDepthNode\.write\(result\.frame\.depth\)/);
  assert.match(loweringSrc, /precipNode\.read\(postTaaDepth\)/);
  assert.match(loweringSrc, /boltNode\.read\(postTaaDepth\)/);

  assert.match(NATIVE_TEMPORAL_MIP_DISOCCLUSION_WGSL, /mip_safety_out:\s*texture_storage_2d<r8unorm,\s*write>/);
  const deferredGroups = nativeSurfaceBindingGroups([], {
    compact: true,
    unlit: false,
    reactive: true,
    finalPixel: true,
    deferredLighting: true
  });
  assert.ok(
    deferredGroups[0].some((e) => e.binding === 18 && e.texture?.sampleType === "unfilterable-float"),
    "Deferred NativeSurface group 0 must bind mip_safety at @binding(18)"
  );
  // Also assert zero duplicate bindings in group 0!
  const g0Bindings = deferredGroups[0].map((e) => e.binding);
  assert.equal(new Set(g0Bindings).size, g0Bindings.length, "Deferred NativeSurface group 0 must have unique bindings");

  for (const id of [
    "t2.mip-bias-zero",
    "t2.taa-passthrough",
    "revert.m6-unified-tsr",
    "revert.m6-resurrection-history",
    "revert.m6-optical-vmotion",
    "revert.m6-edge-rcas",
    "revert.m6-r5-motion-reproj"
  ]) {
    assert.ok(CAPTURE_OVERRIDE_IDS.includes(id), `CaptureOverrides missing M6 switch '${id}'`);
  }
});
