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
  reflectionContinuationChunkCount,
  resolveReflectionCapacity,
  REFL_HITLIGHT_CHUNK_SIZE,
  selectReflectionWorldRoute,
  REFL_RAY_ENTRY_BYTES,
  REFL_TRACE_DIAGNOSTICS,
  REFL_COMPOSITE_DIAGNOSTICS,
  reflectionDiagnosticBits,
  resolveSssrMemorySettings,
  SSSR_MIRROR_ITEM_BYTES,
  SSSR_MIRROR_QUEUE_MAX,
  SSSR_UNIFORM_BYTES,
  SSSR_NOISE_BYTES, SSSR_COUNT_BYTES, SSSR_INDIRECT_ARGS_BYTES, REFL_CWBVH_GEO_MAT_BYTES, reflectionMirrorArgsOffset,
  SSSR_WORK_SURFACE_BYTES,
  SSSR_WORK_SURFACE_WGSL
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { GI_SCENE_HIT_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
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

// Independent sum of actual owned allocation shapes: count both banks,
// all sparse trace planes, both queues, scratch and exact dispatch records.
function assertReflectionAllocation(p){
  const tr=p.traceWidth*p.traceHeight,wp=p.workWidth*p.workHeight,hs=Math.ceil(p.halfWidth/2)*p.halfHeight;
  const l=p.secondaryLayout,tiles=p.traceTiles,maxSec=l.maxSecondaryTiles;
  const secondaryWords=4+2*tiles+2*maxSec*64+Math.ceil(p.traceWidth/4)*p.traceHeight+2*tr+tiles+2*tr+2*tr+2*tr+tr;
  assert.equal(l.totalBytes,secondaryWords*4);
  assert.equal(l.primaryMetaOffsetWords,hs);
  assert.equal(l.primaryMetaBankWords,wp);
  const rayCap=tr+maxSec*64,chunkCap=Math.min(rayCap,REFL_HITLIGHT_CHUNK_SIZE);
  const rayBytes=rayCap*REFL_RAY_ENTRY_BYTES;
  // One current endpoint/identity receipt; the shared owner holds original rays/materials.
  const hitWork=Math.max(rayBytes,chunkCap*32);
  const scratch=48;
  const expected=8*wp+2*(hs+wp)*4+8*p.halfPixels+8*tr+rayBytes+hitWork+scratch+secondaryWords*4+
    tiles*4+(p.tiles+Math.ceil(p.tiles/32))*4+(reflectionMirrorArgsOffset(p.ordinaryChunks)+p.ordinaryChunks*16)+
    SSSR_NOISE_BYTES+SSSR_UNIFORM_BYTES+SSSR_COUNT_BYTES+SSSR_INDIRECT_ARGS_BYTES+
    (p.ordinaryChunks+p.secondaryContinuationCount)*p.chunkUniformStride;
  assert.equal(p.ownedBytes,expected);
  for(const bytes of [secondaryWords*4,(hs+wp)*4,8*tr,rayBytes,hitWork,scratch])assert.ok(bytes<=limits.maxStorageBufferBindingSize);
}
test("Adaptive reflection grids account for all buffers and honor the requested ceiling", () => {
  assert.equal(SSSR_WORK_SURFACE_BYTES, 16);
  assert.equal(SSSR_MIRROR_ITEM_BYTES, 32);
  assert.equal(SSSR_MIRROR_QUEUE_MAX, 4096);
  assert.ok(SSSR_UNIFORM_BYTES >= 672 && SSSR_UNIFORM_BYTES % 16 === 0);

  const p = resolveReflectionCapacity(1920, 1080, limits, undefined, "low-rate");
  assert.equal(p.lobeCount, 1);
  assert.equal(p.receiverBytes, 0);
  assert.equal(p.depthBytes, 0);
  assert.equal(p.workWidth, 1920);
  assert.equal(p.workHeight, 1080);
  assert.equal(p.traceWidth, 960);
  assert.equal(p.traceHeight, 540);
  assert.equal(p.mipCount, 7);
  assert.equal(p.rayQueueCapacity, p.tracePixels + p.secondaryLayout.maxSecondaryTiles * 64);
  assert.ok(p.ownedBytes >= p.rayBytes + p.workPixels * 8);

  const scaledFull = resolveReflectionCapacity(1286, 724, limits, undefined, "low-rate");
  assert.equal(scaledFull.workWidth, 1286);
  assert.equal(scaledFull.workHeight, 724);
  assert.equal(scaledFull.traceMode, 2);
  assert.equal(scaledFull.traceWidth, 643);
  assert.equal(scaledFull.traceHeight, 362);
  // The old bounded tile list is gone; the full request list is shared across trace and spatial passes.
  assert.equal(p.secondaryContinuationCount, 7);
  assert.equal(scaledFull.secondaryContinuationCount, 3);
  assertReflectionAllocation(scaledFull);
  assertReflectionAllocation(p);

  const nativeLow = planSssrCapacity(1920, 1080, limits);
  assertReflectionAllocation(nativeLow);
  const ceiling = { maxBytes: nativeLow.activeBytes };
  const atNative = resolveReflectionCapacity(1920, 1080, limits, ceiling, "low-rate");
  const scaled = resolveReflectionCapacity(1286, 724, limits, ceiling, "low-rate");
  assert.equal(atNative.rate, 2);
  assert.equal(scaled.rate, 1);
  assert.ok(atNative.activeBytes <= ceiling.maxBytes && scaled.activeBytes <= ceiling.maxBytes);
  assert.throws(() => resolveReflectionCapacity(1920, 1080, limits, { maxBytes: ceiling.maxBytes - 1 }, "low-rate"), /memory ceiling/);
  assert.throws(() => resolveReflectionCapacity(1920, 1080, limits, ceiling, "full-rate"), /memory ceiling/);
  assert.throws(() => resolveReflectionCapacity(3840, 2160, limits, { maxBytes: 4 * 1024 ** 2 }, "low-rate"), /memory ceiling/);

  assert.equal(planSssrCapacity(1, 1, limits).mipCount, 1);
  assert.equal(planSssrCapacity(1, 1, limits).secondaryContinuationCount, 0);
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

test("Secondary-only continuation command chunks cover the entire admitted tile batch", () => {
  for (const [width, height] of [[1, 1], [1280, 720], [1920, 1080], [1921, 1081], [3840, 2160]]) {
    const capacity = planSssrCapacity(width, height, limits);
    const maxTiles = capacity.secondaryLayout.maxSecondaryTiles;
    for (let index = 0; index < capacity.secondaryContinuationCount; index++) {
      const tiles = Math.min(maxTiles, capacity.traceTiles - (index + 1) * maxTiles);
      const chunks = reflectionContinuationChunkCount(capacity, index);
      assert.ok(chunks * REFL_HITLIGHT_CHUNK_SIZE >= tiles * 64);
      assert.ok((chunks - 1) * REFL_HITLIGHT_CHUNK_SIZE < tiles * 64);
      assert.ok(chunks <= capacity.ordinaryChunks);
    }
    assert.equal(reflectionContinuationChunkCount(capacity, capacity.secondaryContinuationCount), 0);
  }
  const native = planSssrCapacity(1920, 1080, limits);
  assert.equal(native.ordinaryChunks, 24);
  assert.deepEqual(Array.from({length: native.secondaryContinuationCount}, (_, i) =>
    reflectionContinuationChunkCount(native, i)), [3, 3, 3, 3, 3, 3, 3]);
  const first=native.secondaryLayout.maxSecondaryTiles;
  assert.equal(reflectionContinuationChunkCount(native,0,REFL_HITLIGHT_CHUNK_SIZE,first),0);
  assert.equal(reflectionContinuationChunkCount(native,0,REFL_HITLIGHT_CHUNK_SIZE,first+1),1);
  assert.equal(reflectionContinuationChunkCount(native,1,REFL_HITLIGHT_CHUNK_SIZE,first+1),0);
});

test("Wide reflection entries cover every admitted ray", () => {
  const full = planSssrCapacity(3840, 2160, limits, {}, false, 1, false, "full-rate");
  assert.equal(full.rate,1);
  assert.equal(full.workWidth,3840);
  assert.equal(full.workHeight,2160);
  assertReflectionAllocation(full);
  assert.ok(full.ordinaryChunks > 72);
  assert.ok(full.ordinaryChunks * REFL_HITLIGHT_CHUNK_SIZE >= full.rayQueueCapacity);
  assert.ok(full.rayBytes >= full.rayQueueCapacity * REFL_RAY_ENTRY_BYTES * 2);
});

test("Reflection world flags admit only routes with a consumer in this frame", () => {
  const select = (geometry, virtual, feedback, sdf) => selectReflectionWorldRoute(geometry, virtual, feedback, sdf);
  assert.deepEqual(select(true, true, false, true), { cwbvh: false, sdf: true, flags: 1 });
  assert.deepEqual(select(true, true, true, true), { cwbvh: true, sdf: false, flags: 2 });
  assert.deepEqual(select(true, false, false, true), { cwbvh: true, sdf: false, flags: 2 });
  assert.deepEqual(select(false, false, false, false), { cwbvh: false, sdf: false, flags: 0 });
});


test("Source-height reflection profile admits only the true logical hit tail and exact chunk gates",async()=>{
  const base=planSssrCapacity(864,480,limits),height=planSssrCapacity(864,480,limits,{},false,1,false,"low-rate",true);
  assert.equal(base.sourceHeight,false);assert.equal(height.sourceHeight,true);
  const hitCap=Math.min(base.rayQueueCapacity,REFL_HITLIGHT_CHUNK_SIZE);
  const rayBytes=base.rayQueueCapacity*REFL_RAY_ENTRY_BYTES;
  assert.equal(height.ownedBytes,base.ownedBytes,"source height is charged to Shared, no redundant reflection-owned allocation");
  assert.equal(base.bounceArgsBytes,reflectionMirrorArgsOffset(base.ordinaryChunks)+base.ordinaryChunks*16);
  const {reflCwbvhResolveAttrsWgsl}=await import("../oracle/reference/reflection-legacy-hit-light.mjs");
  assert.doesNotMatch(reflCwbvhResolveAttrsWgsl(1),/gi_source_height_context\(/);
  assert.match(reflCwbvhResolveAttrsWgsl(1,false,true),/let tail_i=chunk.info.z\+out_i\/2u;/);
  assert.match(reflCwbvhResolveAttrsWgsl(1,false,true),/out_i >= chunk.info.z/);
  assert.match(reflCwbvhResolveAttrsWgsl(1,false,true),/gi_clear_source_height\(chunk.info.z,out_i\)/);
  assert.match(reflCwbvhResolveAttrsWgsl(1,false,true),/gi_write_source_height\(chunk.info.z,out_i,gi_source_height_context/);
});
