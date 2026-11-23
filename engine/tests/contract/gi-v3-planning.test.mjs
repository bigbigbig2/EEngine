import assert from "node:assert/strict";
import { test } from "node:test";
import { planGiWorldCapacity } from "../../.test-dist/render/gi/v3/GiV3Capacity.js";
import { GI_V3_DEFAULTS, GI_WORLD_PROFILES, giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { GI_WORLD_STORE_ABI, giWorldVoxelWords } from "../../.test-dist/render/gi/v3/GiV3Abi.js";
import { giV3BrickOrigin, giV3WrapCoordinate } from "../../.test-dist/render/gi/v3/GiV3Math.js";

const limits = {
  maxBufferSize: 256 * 1024 ** 2,
  maxStorageBufferBindingSize: 128 * 1024 ** 2,
  maxStorageBuffersPerShaderStage: 16,
  maxComputeWorkgroupsPerDimension: 65535,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupStorageSize: 16384
};

test("scheme S world store: performance profile bytes match the ABI and stay under the world target", () => {
  const plan = planGiWorldCapacity(limits);
  assert.equal(plan.profile, GI_WORLD_PROFILES.performance);
  assert.equal(plan.profile.faces, 3);
  assert.equal(plan.profile.updatesPerFrame, 8192);
  assert.equal(plan.profile.traceMaxSteps, 48);
  assert.equal(plan.profile.gatherRays, 2);
  assert.equal(plan.voxelWords, giWorldVoxelWords(3));
  assert.equal(plan.voxelWords * 4, 40, "material 8 B + history 16 B + shape 4 B + three RGB9E5 faces");
  assert.equal(GI_WORLD_STORE_ABI.slotWords * 4, 640, "header 64 B + occupancy 64 B + r8 distance 512 B");
  assert.equal(plan.ringCount, 5 * 12 ** 3);
  assert.equal(plan.chunkCapacity, GI_V3_DEFAULTS.voxelCapacity / 64);
  assert.equal(plan.bricksBytes, (plan.ringCount * 4 + plan.chunkCapacity + 4096 * 160) * 4);
  assert.equal(plan.voxelsBytes, GI_V3_DEFAULTS.voxelCapacity * 40);
  assert.equal(plan.cacheBytes, plan.ringCount * 64, "brick radiance cache: 64 B (f32) per ring row");
  assert.equal(plan.cacheAccumulateBytes, plan.ringCount * 64);
  assert.ok(plan.worldBytes < 60 * 1024 ** 2, `performance world ${plan.worldBytes} bytes`);
  const quality = planGiWorldCapacity(limits, { profile: "quality" });
  assert.equal(quality.voxelWords * 4, 52);
  assert.ok(quality.worldBytes > plan.worldBytes);
});

test("scheme S capacity rejects the whole configuration before allocation", () => {
  assert.throws(() => planGiWorldCapacity(limits, { maxWorldBytes: 1024 }), /ceiling/);
  assert.throws(() => planGiWorldCapacity({ ...limits, maxStorageBuffersPerShaderStage: 8 }), /16 storage/);
  assert.throws(() => planGiWorldCapacity({ ...limits, maxStorageBufferBindingSize: 1024 * 1024 }), /binding/);
  assert.throws(() => giV3Settings({ voxelCapacity: 100 }), /64-voxel chunks/);
  assert.throws(() => giV3Settings({ profile: "ultra" }), /profile/);
  assert.throws(() => giV3Settings({ enabled: 1 }), /boolean/);
  assert.throws(() => giV3Settings({ probeRays: 4 }), /Unknown/);
  assert.throws(() => giV3Settings({ baseVoxelSize: 1e-100 }), /f32/);
  assert.throws(() => giV3Settings({ pendingBrickCapacity: 4097 }), /inconsistent/);
});

test("negative clipmap motion keeps floor semantics and rejects identity overflow", () => {
  assert.equal(giV3WrapCoordinate(-1, 12), 11);
  assert.equal(giV3WrapCoordinate(-12, 12), 0);
  assert.equal(giV3BrickOrigin(-0.001, 0.2, 12), -7);
  assert.equal(giV3BrickOrigin(0, 0.2, 12), -6);
  assert.equal(giV3BrickOrigin(1.599, 0.2, 12), -6);
  assert.equal(giV3BrickOrigin(1.6, 0.2, 12), -5);
  assert.throws(() => giV3BrickOrigin(1e20, 0.2, 12), /rebase/);
  assert.throws(() => giV3WrapCoordinate(0.5, 12), RangeError);
});
