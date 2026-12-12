import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import {
  compileAppearanceGraph,
  appearanceCoatIsAbsent
} from "../../.test-dist/material/AppearanceGraphCompiler.js";
import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS as defaults,
  resolveScreenSpaceReflectionsSettings as resolve,
  screenSpaceReflectionsHistoryKey as key,
  screenSpaceReflectionsMaxAlpha
} from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import {
  planSssrCapacity,
  resolveSssrMemorySettings,
  SSSR_MIRROR_ITEM_BYTES,
  SSSR_MIRROR_QUEUE_MAX,
  SSSR_UNIFORM_BYTES,
  SSSR_WORK_SURFACE_BYTES,
  SSSR_WORK_SURFACE_WGSL
} from "../../.test-dist/render/reflections/SssrAbi.js";

const limits = {
  maxTextureDimension2D: 16384,
  maxTextureArrayLayers: 256,
  maxBufferSize: 1024 ** 3,
  maxStorageBufferBindingSize: 128 * 1024 ** 2,
  maxComputeWorkgroupsPerDimension: 65535,
  maxStorageTexturesPerShaderStage: 4,
  maxStorageBuffersPerShaderStage: 8,
  maxSampledTexturesPerShaderStage: 16,
  maxUniformBufferBindingSize: 65536,
  maxComputeWorkgroupStorageSize: 16384,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupSizeY: 256
};

test("SSSR coat capability uses immutable graph/range proof and retains live zero parameters", () => {
  const absent = new AppearanceGraphBuilder();
  absent.output("baseColor", absent.constant([1, 1, 1]));
  assert.equal(appearanceCoatIsAbsent(compileAppearanceGraph(absent.build())), true);
  for (const [kind, expected] of [
    ["constant", true],
    ["parameter", false],
    ["bounded", true],
    ["dynamic", false]
  ]) {
    const graph = new AppearanceGraphBuilder();
    const value =
      kind === "constant"
        ? graph.constant(0)
        : kind === "parameter"
          ? graph.parameter("live coat", 0, { low: 0, high: 1 })
          : graph.input("animated coat", 1, "dynamic", { low: 0, high: kind === "bounded" ? 0 : 1 });
    graph.output("coatWeight", value);
    assert.equal(appearanceCoatIsAbsent(compileAppearanceGraph(graph.build())), expected, kind);
  }
});

test("SSSR publication parameter proof switches zero and nonzero coat without assuming unknown inputs", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output(
    "coatWeight",
    graph.operation(
      "multiply",
      graph.parameter("coat weight", 1, { low: 0, high: 1 }),
      graph.input("coat map", 1, "geometry", { low: 0, high: 1 })
    )
  );
  const compiled = compileAppearanceGraph(graph.build());
  assert.equal(appearanceCoatIsAbsent(compiled), false);
  assert.equal(
    appearanceCoatIsAbsent(compiled, () => 0),
    true
  );
  assert.equal(
    appearanceCoatIsAbsent(compiled, () => 0.25),
    false
  );
});

test("SSSR settings are atomic, f32 safe and do not mix strength with signal history", () => {
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.reflectionResolution, "low-rate");
  assert.equal(resolve(defaults, {}), defaults);
  for (const patch of [
    { strength: NaN },
    { varianceThreshold: 0 },
    { reflectionResolution: "adaptive" },
    { maxRoughness: 0 },
    { roughnessFadeEnd: 0 },
    { roughnessFadeEnd: 1.01 },
    { roughnessFadeEnd: NaN },
    { roughnessFadeEnd: 1e-30 },
    { quality: "low" },
    { enabled: 1 },
    { unknown: 0 },
    { thicknessMeters: 1e-40 },
    { metersPerWorldUnit: 1e-40 },
    { maxRoughness: 1e-30 },
    { thicknessMeters: 1e30, metersPerWorldUnit: 1e-30 }
  ]) {
    assert.throws(() => resolve(defaults, patch), RangeError);
  }
  assert.equal(key(defaults), key(resolve(defaults, { strength: 0.5 })));
  assert.notEqual(key(defaults), key(resolve(defaults, { reflectionResolution: "full-rate" })));
  assert.notEqual(key(defaults), key(resolve(defaults, { thicknessMeters: 0.03, metersPerWorldUnit: 2 })));
  const routed = resolve(defaults, { maxRoughness: 0.6 });
  assert.equal(screenSpaceReflectionsMaxAlpha(routed), Math.fround(0.55 ** 2));
  assert.equal(key(routed), key(resolve(routed, { maxRoughness: 0.8 })));
  assert.notEqual(key(routed), key(resolve(routed, { roughnessFadeEnd: 0.5 })));
  assert.equal(screenSpaceReflectionsMaxAlpha(resolve(routed, { roughnessFadeEnd: 1 })), Math.fround(0.6 ** 2));
});

test("Wave 3 Unified Reflections capacity: single-lobe 74 B/workPx, zero receiver buffer, bounded mirror queue", () => {
  assert.equal(SSSR_WORK_SURFACE_BYTES, 16);
  assert.equal(SSSR_MIRROR_ITEM_BYTES, 32);
  assert.equal(SSSR_MIRROR_QUEUE_MAX, 4096);
  assert.equal(SSSR_UNIFORM_BYTES, 608);

  const p = planSssrCapacity(1920, 1080, limits);
  assert.equal(p.lobeCount, 1);
  assert.equal(p.receiverBytes, 0);
  assert.equal(p.depthBytes, 0);
  assert.equal(p.mirrorQueueCapacity, Math.min(Math.max(SSSR_MIRROR_QUEUE_MAX, Math.floor(p.tiles * 10.5)), 85680));
  assert.equal(p.rayBytes, p.mirrorQueueCapacity * SSSR_MIRROR_ITEM_BYTES);
  assert.equal(p.workWidth, 960);
  assert.equal(p.workHeight, 540);
  assert.equal(p.tiles, 8160);
  assert.equal(p.mipCount, 7);
  // Half-res 1080p single-lobe owned footprint is ~37.6 MiB (down from ~115 MiB pre-Wave 3).
  assert.ok(p.ownedBytes < 42 * 1024 * 1024, `ownedBytes ${p.ownedBytes} must be < 42 MiB @1080p`);

  const full = planSssrCapacity(1920, 1080, limits, {}, false, 1, false, "full-rate");
  assert.equal(full.workPixels, p.workPixels * 4);
  assert.equal(planSssrCapacity(1, 1, limits).mipCount, 1);
  assert.equal(
    planSssrCapacity(17, 19, limits, {}, true).activeBytes - planSssrCapacity(17, 19, limits).activeBytes,
    9 * 10 * 4
  );
  assert.equal(
    planSssrCapacity(17, 19, limits, {}, false, 1, true).activeBytes -
      planSssrCapacity(17, 19, limits).activeBytes,
    9 * 10 * 8
  );
  assert.throws(
    () => planSssrCapacity(3840, 2160, { ...limits, maxStorageBufferBindingSize: 16 * 1024 ** 2 }),
    /binding capacity/
  );
  assert.throws(() => planSssrCapacity(1920, 1080, limits, { maxBytes: 1024 ** 2 }), /memory ceiling/);
  assert.throws(
    () => planSssrCapacity(16, 16, { ...limits, maxStorageTexturesPerShaderStage: 1 }),
    /four storage textures/
  );
  assert.throws(() => resolveSssrMemorySettings({ maxBytes: 1024, ownerMaxBytes: 512 }), /owner/);
});

test("Wave 3 16 B SssrWorkSurface WGSL codec packs f16 alpha, lobe, motion_valid and eligible flags", () => {
  assert.match(SSSR_WORK_SURFACE_WGSL, /struct SssrWorkSurface/);
  assert.match(SSSR_WORK_SURFACE_WGSL, /fn sssr_pack_work_meta\(/);
  assert.match(SSSR_WORK_SURFACE_WGSL, /fn sssr_work_eligible\(/);
  assert.match(SSSR_WORK_SURFACE_WGSL, /fn sssr_work_lobe\(/);
  assert.match(SSSR_WORK_SURFACE_WGSL, /fn sssr_work_motion_valid\(/);
  assert.match(SSSR_WORK_SURFACE_WGSL, /fn sssr_work_alpha\(/);
  assert.match(SSSR_WORK_SURFACE_WGSL, /fn sssr_work_normal\(/);
});

test("SSSR consumes exactly the pinned 1spp Sobol/scrambling data", async () => {
  const bytes = await readFile(new URL("../../src/render/assets/sssr/blue-noise.bin", import.meta.url));
  assert.equal(bytes.length, 786432);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "11b613c467f85e4ad558dc7d3e5b046f0fc3207c607dbb289623fdff922cf612"
  );
  assert.equal(bytes.readUInt32LE(0), 32);
  assert.equal(bytes.readUInt32LE(65536 * 4), 162);
});
