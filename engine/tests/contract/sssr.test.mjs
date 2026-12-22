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
  resolveAdaptiveReflectionResolution,
  resolveScreenSpaceReflectionsSettings as resolve,
  screenSpaceReflectionsHistoryKey as key,
  screenSpaceReflectionsMaxAlpha
} from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import {
  planSssrCapacity,
  REFL_TRACE_DIAGNOSTICS,
  REFL_COMPOSITE_DIAGNOSTICS,
  reflectionDiagnosticBits,
  resolveSssrMemorySettings,
  SSSR_MIRROR_ITEM_BYTES,
  SSSR_MIRROR_QUEUE_MAX,
  SSSR_UNIFORM_BYTES,
  SSSR_WORK_SURFACE_BYTES,
  SSSR_WORK_SURFACE_WGSL
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { armCaptureOverrides, clearCaptureOverrides } from "../../.test-dist/devtools/CaptureOverrides.js";
import { opaqueDeferredEnvGiWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { reflClassifyBinHistWgsl } from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import { reflAtrousWgsl, reflSecondaryAtrousWgsl, SSSR_TEMPORAL_WGSL } from "../../.test-dist/shaders/sssr/sssr_temporal.js";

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
  const routed = resolve(defaults, { maxRoughness: 0.65, roughnessFadeEnd: 0.6 });
  assert.equal(screenSpaceReflectionsMaxAlpha(routed), Math.fround(0.6 ** 2));
  assert.equal(key(routed), key(resolve(routed, { maxRoughness: 0.8 })));
  assert.notEqual(key(routed), key(resolve(routed, { roughnessFadeEnd: 0.55 })));
  assert.equal(screenSpaceReflectionsMaxAlpha(resolve(routed, { roughnessFadeEnd: 1 })), Math.fround(0.65 ** 2));
});

test("M4 Adaptive Unified Reflections capacity: <=32 MiB @1080p, <=24 MiB @4GB, zero work_surface, zero overflow chunking", () => {
  assert.equal(SSSR_WORK_SURFACE_BYTES, 16);
  assert.equal(SSSR_MIRROR_ITEM_BYTES, 32);
  assert.equal(SSSR_MIRROR_QUEUE_MAX, 4096);
  assert.ok(SSSR_UNIFORM_BYTES >= 672 && SSSR_UNIFORM_BYTES % 16 === 0);

  // 1. 1080p 1.0x on 8 GB+ GPU: adaptive policy promotes "low-rate" -> "full-rate" (1920x1080 output, 960x540 2x2 trace) <= 32 MiB.
  const res1080 = resolveAdaptiveReflectionResolution("low-rate", 1920, 1080, 1920, 1080);
  assert.equal(res1080, "full-rate");
  const p = planSssrCapacity(1920, 1080, limits, {}, false, 1, false, res1080);
  assert.equal(p.lobeCount, 1);
  assert.equal(p.receiverBytes, 0);
  assert.equal(p.depthBytes, 0);
  assert.equal(p.workWidth, 1920);
  assert.equal(p.workHeight, 1080);
  assert.equal(p.traceWidth, 960);
  assert.equal(p.traceHeight, 540);
  assert.equal(p.mipCount, 7);
  assert.equal(p.rayQueueCapacity, p.tracePixels + p.secondaryLayout.maxSecondaryTiles * 64);
  assert.ok(p.ownedBytes <= 32 * 1024 * 1024, `ownedBytes ${(p.ownedBytes / (1024 * 1024)).toFixed(2)} MiB must be <= 32 MiB @1080p`);

  // 2. M6 §2.3: 0.67x (1286x724) on 8 GB+ GPU uses full-rate work surface + 2x2 trace (233k rays = 0.45x of 1.0x, exact s^2).
  const res67_8gb = resolveAdaptiveReflectionResolution("low-rate", 1286, 724, 1920, 1080);
  assert.equal(res67_8gb, "full-rate");
  const p67_8gb = planSssrCapacity(1286, 724, limits, {}, false, 1, false, res67_8gb);
  assert.equal(p67_8gb.workWidth, 1286);
  assert.equal(p67_8gb.workHeight, 724);
  assert.equal(p67_8gb.traceMode, 2);
  assert.equal(p67_8gb.traceWidth, 643);
  assert.equal(p67_8gb.traceHeight, 362);
  assert.ok(p67_8gb.ownedBytes <= 24 * 1024 * 1024, `0.67x 8GB ownedBytes ${(p67_8gb.ownedBytes / (1024 * 1024)).toFixed(2)} MiB must be <= 24 MiB`);

  // 3. 4 GB tier (1650Ti, <= 24 MiB cap) honors 4 GB ceiling at BOTH 1.0x and 0.67x (zero 1.8x sub-native inversion!).
  const res4gb = resolveAdaptiveReflectionResolution("low-rate", 1920, 1080, 1920, 1080, 24 * 1024 * 1024);
  assert.equal(res4gb, "low-rate");
  const p4gb = planSssrCapacity(1920, 1080, limits, { maxBytes: 24 * 1024 * 1024 }, false, 1, false, res4gb);
  assert.equal(p4gb.workWidth, 960);
  assert.equal(p4gb.workHeight, 540);
  assert.ok(p4gb.ownedBytes <= 24 * 1024 * 1024, `4GB 1.0x ownedBytes ${(p4gb.ownedBytes / (1024 * 1024)).toFixed(2)} MiB must be <= 24 MiB`);
  const res67_4gb = resolveAdaptiveReflectionResolution("low-rate", 1286, 724, 1920, 1080, 24 * 1024 * 1024);
  assert.equal(res67_4gb, "low-rate");
  const p67_4gb = planSssrCapacity(1286, 724, limits, { maxBytes: 24 * 1024 * 1024 }, false, 1, false, res67_4gb);
  assert.equal(p67_4gb.workWidth, 643);
  assert.equal(p67_4gb.workHeight, 362);
  assert.ok(p67_4gb.ownedBytes < p4gb.ownedBytes, `4GB 0.67x VRAM must be strictly below 1.0x (${p67_4gb.ownedBytes} vs ${p4gb.ownedBytes})`);

  assert.equal(planSssrCapacity(1, 1, limits).mipCount, 1);
  assert.throws(
    () => planSssrCapacity(3840, 2160, { ...limits, maxStorageBufferBindingSize: 4 * 1024 ** 2 }),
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

test("SSSR A-Trous L3 guards aliased scratch0/1/2 reads with 1-bit-per-tile glossy written bitmask", () => {
  const cap = planSssrCapacity(864, 480, limits);
  assert.equal(cap.glossyBitmaskWords, Math.ceil(cap.tiles / 32));
  const l1 = reflAtrousWgsl(1);
  const l3 = reflAtrousWgsl(3);
  assert.match(l1, /glossy_tiles_out:\s*array<atomic<u32>>/);
  assert.match(l1, /atomicOr\(&glossy_tiles_out\[bm_word\]/);
  assert.match(l3, /active_tiles\[bm_word\]/);
  assert.match(l3, /return REFL_RADIANCE_INVALID;/);
});

test("R0.09: every reflection capture axis owns one bit in one consumer domain", () => {
  const trace = [reflClassifyBinHistWgsl(), SSSR_TEMPORAL_WGSL, reflSecondaryAtrousWgsl(2)].join("\n");
  const composite = opaqueDeferredEnvGiWgsl({ reflections: "base-coat", ambientOcclusion: "off", globalIllumination: false });
  const capacity = () => planSssrCapacity(1920, 1080, limits, {}, false, 1, false, "full-rate");
  const normal = capacity();
  try {
    for (const [domain, layout] of [["trace", REFL_TRACE_DIAGNOSTICS], ["composite", REFL_COMPOSITE_DIAGNOSTICS]]) {
      const occupied = domain === "trace" ? 0x7f : 0xfff003d;
      assert.equal(new Set(Object.values(layout)).size, Object.keys(layout).length);
      for (const [id, bit] of Object.entries(layout)) {
        assert.equal(bit & (bit - 1), 0);
        assert.equal(bit & occupied, 0);
        armCaptureOverrides([id]);
        assert.equal(reflectionDiagnosticBits(domain), bit);
        assert.equal(reflectionDiagnosticBits(domain === "trace" ? "composite" : "trace"), 0);
        assert.deepEqual(capacity(), normal);
        const source = domain === "trace" ? trace : composite;
        const field = domain === "trace" ? "frame.work.z" : "l_flags";
        assert.equal(source.split("(" + field + " & " + bit + "u)").length - 1, 1, id);
      }
    }
    armCaptureOverrides(["sssr.secondary-capacity"]);
    const expanded = capacity();
    assert.equal(expanded.traceMode, normal.traceMode);
    assert.ok(expanded.secondaryLayout.maxSecondaryTiles > normal.secondaryLayout.maxSecondaryTiles);
    armCaptureOverrides(["sssr.checkerboard"]);
    const full = capacity();
    assert.equal(full.traceMode, 0);
    assert.equal(full.secondaryLayout.maxSecondaryTiles, normal.secondaryLayout.maxSecondaryTiles);
    armCaptureOverrides(["sssr.checkerboard", "sssr.secondary-capacity"]);
    assert.ok(capacity().secondaryLayout.maxSecondaryTiles > full.secondaryLayout.maxSecondaryTiles);
  } finally {
    clearCaptureOverrides();
  }
  assert.equal(reflectionDiagnosticBits("trace") | reflectionDiagnosticBits("composite"), 0);
});
