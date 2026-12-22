import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { planWebGpuDevice } from "../../.test-dist/gpu/WebGpuDevicePlan.js";

test("Phase 1 Renderer negotiates visibility capabilities before creating GPU owners", () => {
  const source = readFileSync(new URL("../../src/render/pipeline/RendererCore.ts", import.meta.url), "utf8");
  const request = source.indexOf("adapter.requestDevice(");
  const graphics = source.indexOf("new GraphicsContext(");
  assert.ok(request >= 0 && graphics > request);
  assert.match(source, /planWebGpuDevice/u);
  assert.match(source, /devicePlan.verifyDevice/u);
  assert.match(source, /options\.device && !options\.adapter/u);
  assert.doesNotMatch(source, /subgroup-size-control/u);
});

test("Device negotiation keeps explicit minima and verifies the actual supplied device", () => {
  const gpu = { wgslLanguageFeatures: new Set(["unrestricted_pointer_parameters"]) };
  const limits = { maxStorageBuffersPerShaderStage: 16, maxSampledTexturesPerShaderStage: 24, maxSamplersPerShaderStage: 16,
    maxStorageTexturesPerShaderStage: 4, maxBindGroups: 4, maxTextureDimension3D: 256,
    maxStorageBufferBindingSize: 256 * 1024 ** 2, maxBufferSize: 512 * 1024 ** 2, maxColorAttachmentBytesPerSample: 64 };
  const features = new Set(["core-features-and-limits", "indirect-first-instance", "texture-formats-tier1", "texture-compression-bc", "shader-f16"]);
  const adapter = { limits, features };
  const plan = planWebGpuDevice(gpu, adapter, { requiredLimits: { maxStorageBuffersPerShaderStage: 13, maxColorAttachmentBytesPerSample: 40 } });
  assert.equal(plan.limits.maxStorageBuffersPerShaderStage, 13);
  assert.equal(plan.limits.maxColorAttachmentBytesPerSample, 40);
  const core = { limits: { ...limits, maxStorageBuffersPerShaderStage: 8, maxColorAttachmentBytesPerSample: 32 },
    features: new Set([...features].filter(name => name !== "shader-f16")) };
  assert.equal(planWebGpuDevice(gpu, adapter, {}, core).limits.maxStorageBuffersPerShaderStage, 8);
  const noBc = { ...core, features: new Set(["core-features-and-limits", "texture-formats-tier1"]) };
  const fallback = planWebGpuDevice(gpu, adapter, {}, noBc);
  assert.ok(!fallback.features.includes("texture-compression-bc") && !fallback.features.includes("indirect-first-instance"));
  assert.throws(() => planWebGpuDevice(gpu, adapter, { requiredFeatures: ["texture-compression-bc"] }, noBc), /Caller device lacks/);
  assert.throws(() => plan.verifyDevice(core), /shader-f16|cannot satisfy/);
  assert.throws(() => planWebGpuDevice(gpu, adapter, { requiredLimits: { maxColorAttachmentBytesPerSample: 65 } }), /cannot satisfy/);
  assert.throws(() => planWebGpuDevice(gpu, { limits, features: new Set() }, {}), /lacks/);
  for (const [name, value] of [["maxStorageBuffersPerShaderStage", 7], ["maxSampledTexturesPerShaderStage", 15],
    ["maxSamplersPerShaderStage", 7], ["maxStorageTexturesPerShaderStage", 1], ["maxBindGroups", 3], ["maxTextureDimension3D", 255]]) {
    assert.throws(() => planWebGpuDevice(gpu, { features, limits: { ...limits, [name]: value } }, {}), /requires/);
  }
});
