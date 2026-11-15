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
  packSssrReceiver,
  sssrReceiverBytes,
  resolveSssrMemorySettings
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

test("SSSR complete viewport capacities include both lobes and skinny mip chains", () => {
  const p = planSssrCapacity(1920, 1080, limits);
  assert.equal(p.receiverBytes, 74649600);
  const base = planSssrCapacity(1920, 1080, limits, {}, false, 1);
  assert.equal(base.receiverBytes, 1920 * 1080 * 28);
  assert.equal(p.activeBytes - base.activeBytes, 8 * p.pixels + 32 * p.workPixels + 544);
  assert.throws(() => planSssrCapacity(16, 16, limits, {}, false, 0), /lobes/);
  assert.equal(p.rayBytes, 4147200);
  assert.equal(p.workWidth, 960);
  assert.equal(p.workHeight, 540);
  const full = planSssrCapacity(1920, 1080, limits, {}, false, 2, false, "full-rate");
  assert.equal(full.workPixels, p.workPixels * 4);
  assert.equal(p.tiles, 8160);
  assert.equal(p.mipCount, 7);
  assert.ok(p.activeBytes <= 143 * p.pixels + 40 * p.tiles + 1048576);
  const narrow = planSssrCapacity(1, 2048, limits);
  assert.equal(narrow.depthBytes, 4 * (1024 + 512 + 256 + 128 + 64 + 32));
  assert.ok(narrow.activeBytes <= 143 * narrow.pixels + 40 * narrow.tiles + 1048576);
  assert.equal(planSssrCapacity(1, 1, limits).mipCount, 1);
  assert.equal(
    planSssrCapacity(17, 19, limits, {}, true).activeBytes - planSssrCapacity(17, 19, limits).activeBytes,
    17 * 19 * 4
  );
  assert.equal(
    planSssrCapacity(17, 19, limits, {}, false, 2, true).activeBytes -
      planSssrCapacity(17, 19, limits).activeBytes,
    9 * 10 * 8
  );
  assert.throws(() => planSssrCapacity(3840, 2160, limits), /binding capacity/);
  const large = planSssrCapacity(
    3840,
    2160,
    { ...limits, maxStorageBufferBindingSize: 512 * 1024 ** 2 },
    { maxBytes: 2 * 1024 ** 3, ownerMaxBytes: 3 * 1024 ** 3 }
  );
  assert.equal(large.receiverBytes, 298598400);
  assert.throws(() => planSssrCapacity(1920, 1080, limits, { maxBytes: 1024 ** 2 }), /memory ceiling/);
  assert.throws(
    () => planSssrCapacity(16, 16, { ...limits, maxStorageTexturesPerShaderStage: 1 }),
    /complete profile/
  );
  assert.throws(() => resolveSssrMemorySettings({ maxBytes: 1024, ownerMaxBytes: 512 }), /owner/);
});

test("SSSR record preserves all normals, responses, baseline and flags; failure does not partially write", () => {
  const values = [1, 0, 0, 0.0016, 0, 1, 0, 0.0625, 0.25, 0.5, 0.75, 0.04, 1, 2, 3, 7];
  const words = new Uint32Array(27).fill(0xdeadbeef);
  packSssrReceiver(values, words, 1);
  // IEEE binary16 independently decoded, not the production half codec.
  const half = (value) => {
    const e = (value >>> 10) & 31,
      f = value & 1023;
    return (value & 0x8000 ? -1 : 1) * (e ? (1 + f / 1024) * 2 ** (e - 15) : f * 2 ** -24);
  };
  const decoded = [];
  const written = new Set([1]);
  for (let region = 0; region < 4; region++) {
    for (let pair = 0; pair < 2; pair++) {
      const index = 3 + 8 + region * 2 + pair;
      const word = words[index];
      written.add(index);
      decoded.push(half(word & 65535), half(word >>> 16));
    }
  }
  decoded.forEach((value, index) =>
    assert.ok(Math.abs(value - values[index]) <= Math.max(2 ** -24, Math.abs(values[index]) / 1024))
  );
  assert.equal(decoded[15], 7);
  assert.equal(words[1], 2, "pixel maps to its exact material sample");
  words.forEach((word, index) => {
    if (!written.has(index)) assert.equal(word, 0xdeadbeef);
  });
  const before = words.slice();
  assert.throws(() => packSssrReceiver([...values.slice(0, 15), Infinity], words, 1));
  assert.deepEqual(words, before);
  assert.throws(() => packSssrReceiver(values, words, 0.5));
  assert.throws(() => packSssrReceiver([...values.slice(0, 15), 8], words, 1));
  assert.deepEqual(words, before);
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


test("indexed receiver capacity admits full exceptions and zero-invalid map separately", () => {
  for (const lobes of [1, 2]) {
    const words = new Uint32Array(sssrReceiverBytes(3, lobes) / 4);
    const values = [1, 0, 0, 0.04, 1, 0, 0, 0.09, 0.2, 0.3, 0.4, 0, 0.1, 0.2, 0.3, 3];
    packSssrReceiver(values, words, 2, lobes);
    assert.deepEqual([...words.subarray(0, 3)], [0, 0, 3]);
    assert.ok(words.subarray(3 + 2 * (4 + 2 * lobes)).some(value => value !== 0));
    const before = words.slice();
    assert.throws(() => packSssrReceiver(values, words, 3, lobes));
    assert.deepEqual(words, before);
  }
  assert.throws(() => sssrReceiverBytes(0, 2));
});
