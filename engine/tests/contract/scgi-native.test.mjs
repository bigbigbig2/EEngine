import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { planFinalPixelLightingDirectory } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { planNativeExecutionBins } from "../../.test-dist/render/surface/NativeExecutionBins.js";
import { scgiFieldCopies } from "../../.test-dist/render/gi/ScgiLightingWindow.js";
import {
  surfaceCacheGiSettings,
  surfaceCacheGiUpdateCapacity,
  SURFACE_CACHE_GI_PRESETS,
  surfaceCacheGiFilter
} from "../../.test-dist/render/gi/SurfaceCacheGiSettings.js";
const limits = {
  minStorageBufferOffsetAlignment: 256,
  maxBufferSize: 256 * 1024 ** 2,
  maxStorageBufferBindingSize: 128 * 1024 ** 2,
  maxComputeWorkgroupsPerDimension: 65535,
  maxComputeWorkgroupSizeX: 256,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupStorageSize: 32768,
  maxStorageBuffersPerShaderStage: 16,
  maxTextureDimension2D: 16384
};

test("GI directory admits full, 4K stripe and near-full producer remapping without dropping domains", () => {
  const full = planFinalPixelLightingDirectory(limits, 1, 1, 0, [1920, 1080]);
  assert.equal(full.windowRows, 1080);
  assert.equal(full.giBytes, 960 * 540 * 64);
  const stripe = planFinalPixelLightingDirectory(
    { ...limits, maxStorageBufferBindingSize: 64 * 1024 ** 2 },
    1,
    1,
    0,
    [3840, 2160]
  );
  assert.ok(stripe.windowRows < 2160 && stripe.windowRows % 8 === 0);
  assert.ok(stripe.bytes <= limits.maxStorageBufferBindingSize);
  const descriptors = Math.floor((128 * 1024 ** 2 - 256 * 1024) / 16);
  const remap = planFinalPixelLightingDirectory(limits, 1, descriptors, 0, [3840, 2160]);
  assert.equal(remap.remapped, true);
  assert.equal(remap.descriptorCount, descriptors);
  assert.ok(remap.nativeBytes <= limits.maxStorageBufferBindingSize);
  assert.throws(() => planFinalPixelLightingDirectory(limits, 1, 1, 0, [0xffffffff, 2]), /u32/);
});

test("window partition allocates one classification with complete stripe/bin ranges", () => {
  const plan = planNativeExecutionBins(limits, {
    width: 65,
    height: 49,
    window: [32, 16],
    bins: [
      { programIndex: 0, bindingSet: 0 },
      { programIndex: 1, bindingSet: 0 }
    ]
  });
  assert.equal(plan.windows, 12);
  assert.equal(plan.bankCapacity, 8);
  assert.equal(plan.queueBytes, 12 * 2 * (32 + 8 * 12));
  assert.equal(plan.dispatches, 2);
});

test("segmented window copy preserves every 64-byte record across odd row boundaries", () => {
  const buffers = [{ size: 64 * 5 }, { size: 64 * 7 }];
  const publication = {
    status: "encoded",
    fieldComplete: true,
    receiverSnapshot: { valid: true },
    generation: 3,
    halfExtent: [4, 3],
    radianceDomain: "linear-rec709-unexposed",
    coefficientScale: 1,
    candidateWorldField: {
      segments: buffers.map((buffer, i) => ({
        buffer,
        plan: {
          ranges: {
            worldField: { offset: 0, count: i === 0 ? 5 : 7, stride: 64, bytes: buffer.size }
          }
        }
      }))
    }
  };
  const copies = scgiFieldCopies(publication, 3, 7, 256);
  assert.deepEqual(
    copies.map((copy) => [copy.sourceOffset, copy.destinationOffset, copy.bytes]),
    [
      [192, 256, 128],
      [0, 384, 320]
    ]
  );
  assert.throws(() => scgiFieldCopies(publication, 11, 2, 0), /interval/);
});

test("GI settings reject invalid capacities without guessing physical VRAM", () => {
  assert.equal(surfaceCacheGiSettings({ enabled: true }).enabled, true);
  assert.throws(() => surfaceCacheGiSettings({ updates: 20, patches: 10 }), /quality/);
  assert.throws(() => surfaceCacheGiSettings({ voxelSize: Infinity }), /quality/);
});

test("source-derived all-active admission and explicit diagnostic budget remain distinct", () => {
  const source = surfaceCacheGiSettings({ enabled: true, patches: 1024 });
  assert.equal(source.updateMode, "all-active");
  assert.equal(surfaceCacheGiUpdateCapacity(source), 1024);
  assert.equal(source.hemisphereSamples, 2);
  assert.equal("lightSamples" in source, false);
  assert.equal("spatialTaps" in source, false);
  const diagnostic = surfaceCacheGiSettings(SURFACE_CACHE_GI_PRESETS.diagnostic);
  assert.equal(surfaceCacheGiUpdateCapacity(diagnostic), 128);
  assert.equal(diagnostic.hemisphereSamples, 16);
  assert.equal("connectionSamples" in diagnostic, false);

  assert.equal("lookupTaps" in diagnostic, false, "retired stochastic reconstruction control");
  assert.throws(() => surfaceCacheGiSettings({ updateMode: "automatic" }), /quality/);
  const filter = surfaceCacheGiFilter(source, 1, 1);
  assert.equal(filter.shortHysteresis, 0.91);
  assert.equal(filter.longHysteresis, 0.995);
  assert.equal(filter.spatialRadius, 2);
});

test("cache focus is explicit, immutable and independent of caller-owned tuples", () => {
  const focus = [1, 2, 3];
  const settings = surfaceCacheGiSettings({ cacheFocus: focus });
  focus[0] = 100;
  assert.deepEqual(settings.cacheFocus, [1, 2, 3]);
  assert.ok(Object.isFrozen(settings.cacheFocus));
  assert.equal(surfaceCacheGiSettings({}).cacheFocus, null);
  assert.equal(surfaceCacheGiSettings({ cacheFocus: null }, settings).cacheFocus, null);
  for (const cacheFocus of [
    [1, 2],
    [1, 2, 3, 4],
    [1, NaN, 3],
    [1, Infinity, 3],
    [1, 1e50, 3],
    [1, "2", 3],
    Array(3),
    undefined
  ]) {
    assert.throws(() => surfaceCacheGiSettings({ cacheFocus }), /cache focus/);
  }
});
