import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const { planSssrCapacity, resolveReflectionCapacity } = await import("../../.test-dist/render/reflections/SssrAbi.js");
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

test("Reflection rays follow the negotiated work grid and explicit owner ceiling", () => {
  const native = resolveReflectionCapacity(1920, 1080, limits, undefined, "low-rate");
  assert.equal(native.traceMode, 2);
  for (const [width, height] of [[1286, 724], [1114, 626], [960, 540]]) {
    const scaled = resolveReflectionCapacity(width, height, limits, undefined, "low-rate");
    assert.equal(scaled.rate, 1);
    assert.equal(scaled.traceMode, 2);
    assert.ok(Math.abs(scaled.tracePixels / native.tracePixels - (width * height) / (1920 * 1080)) < 0.015);
  }
  const memory = { maxBytes: planSssrCapacity(1920, 1080, limits).activeBytes };
  const admitted = resolveReflectionCapacity(1920, 1080, limits, memory, "low-rate");
  assert.equal(admitted.rate, 2);
  assert.ok(admitted.activeBytes <= memory.maxBytes);
  assert.equal(resolveReflectionCapacity(1286, 724, limits, memory, "low-rate").rate, 1);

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
