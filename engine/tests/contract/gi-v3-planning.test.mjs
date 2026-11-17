import assert from "node:assert/strict";
import { test } from "node:test";
import { planGiV3Capacity, admitGiV3OwnerBytes } from "../../.test-dist/render/gi/v3/GiV3Capacity.js";
import { GI_V3_DEFAULTS, GI_V3_PROFILE, GI_V3_SPONZA_PLANNING, giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { giV3BrickOrigin, giV3WrapCoordinate } from "../../.test-dist/render/gi/v3/GiV3Math.js";

const limits = {
  maxBufferSize: 256 * 1024 ** 2,
  maxStorageBufferBindingSize: 128 * 1024 ** 2,
  maxStorageBuffersPerShaderStage: 8,
  maxComputeWorkgroupsPerDimension: 65535,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupStorageSize: 16384,
  maxTextureDimension2D: 8192
};

test("M0 complete 1080p planning includes exceptional surfaces, source pins and temporal identity", () => {
  const plan = planGiV3Capacity(1920, 1080, limits);
  assert.equal(plan.probes, 8160);
  assert.equal(plan.screenRays, 293760);
  assert.equal(GI_V3_PROFILE.worldGatherRays, 3);
  assert.equal(plan.world.find((part) => part.name === "exception-surfaces").bytes, 96 * 1024 ** 2);
  assert.equal(plan.view.find((part) => part.name === "history-identity").bytes, 1920 * 1080 * 128);
  assert.equal(plan.world.find((part) => part.name === "exact-source-and-build").bytes, 128 * 1024 ** 2);
  const sponza = planGiV3Capacity(1920, 1080, limits, GI_V3_SPONZA_PLANNING);
  assert.equal(sponza.world.find((part) => part.name === "exception-surfaces").banks, 4);
  assert.equal(sponza.world.find((part) => part.name === "exception-surfaces").bytes, 384 * 1024 ** 2);
  assert.ok(sponza.worldBytes + sponza.viewBytes < sponza.settings.maxOwnerBytes);
  assert.ok(plan.worldBytes <= GI_V3_DEFAULTS.maxWorldBytes);
  assert.ok(plan.viewBytes <= GI_V3_DEFAULTS.maxViewBytes);
  // Retired and candidate allocations are included before replacement succeeds.
  const one = plan.worldBytes + plan.viewBytes;
  assert.equal(admitGiV3OwnerBytes(plan, one, plan.viewBytes), one + plan.viewBytes);
  assert.throws(() => admitGiV3OwnerBytes(plan, plan.settings.maxOwnerBytes, 4), RangeError);
});

test("M0 capacity rejects whole configuration before allocating rather than clamping work", () => {
  assert.throws(() => planGiV3Capacity(1920, 1080, limits, { exceptionCapacity: 4194305 }), /binding/);
  assert.throws(() => planGiV3Capacity(1920, 1080, limits, { maxViewBytes: 1 }), /ceiling/);
  assert.throws(() => planGiV3Capacity(16384, 1080, limits), /viewport/);
  assert.throws(() => planGiV3Capacity(1920, 1080, { ...limits, maxComputeWorkgroupStorageSize: 1024 }), /scratch/);
  assert.throws(() => planGiV3Capacity(1920, 1080, limits, { sourceReferenceCapacity: Number.MAX_SAFE_INTEGER }), /overflow/);
  assert.throws(() => giV3Settings({ enabled: 1 }), /boolean/);
  assert.throws(() => giV3Settings({ probeRays: 4 }), /Unknown/);
  assert.throws(() => giV3Settings({ baseVoxelSize: 1e-100 }), /f32/);
  assert.throws(() => giV3Settings({ pendingBrickCapacity: 4097 }), /inconsistent/);
});

test("M0 negative clipmap motion keeps floor semantics and rejects identity overflow", () => {
  assert.equal(giV3WrapCoordinate(-1, 12), 11);
  assert.equal(giV3WrapCoordinate(-12, 12), 0);
  assert.equal(giV3BrickOrigin(-0.001, 0.2, 12), -7);
  assert.equal(giV3BrickOrigin(0, 0.2, 12), -6);
  assert.equal(giV3BrickOrigin(1.599, 0.2, 12), -6);
  assert.equal(giV3BrickOrigin(1.6, 0.2, 12), -5);
  assert.throws(() => giV3BrickOrigin(1e20, 0.2, 12), /rebase/);
  assert.throws(() => giV3WrapCoordinate(0.5, 12), RangeError);
});
