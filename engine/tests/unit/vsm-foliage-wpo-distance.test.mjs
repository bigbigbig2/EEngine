import test from "node:test";
import assert from "node:assert/strict";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  VSM_WPO_DEFAULT_DISABLE_DISTANCE,
  VSM_WPO_FADE_RATIO,
  VSM_WPO_SEPARATED_DIRTY_BUDGET,
  VSM_PAGE_FLAG_DYNAMIC_ONLY,
  VSM_PAGE_FLAG_STATIC_CACHED,
  resolveVsmEffectivePageBudget,
  packVsmDirtyPageBudgets,
  vsmWpoWeightCpu,
  resolveVsmWpoOriginCpu,
  vsmPageInvalidationNextFlagsCpu,
  vsmPageCommitNextFlagsCpu
} from "../../.test-dist/shaders/vsm/vsm_foliage_wpo.js";
import { VSM_DEFAULT_SETTINGS, resolveVsmSettings } from "../../.test-dist/render/vsm/VsmSettings.js";
import { VsmGeneration } from "../../.test-dist/render/vsm/VsmGeneration.js";
import { VSM_PAGE_FLAGS } from "../../.test-dist/render/vsm/VsmPageState.js";

const WIND_FLAGS = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.WindAnimated;
const STATIC_FLAGS = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow;

test("vsmWpoWeightCpu is strictly 0 for static casters, disabled WPO, and distances >= D_wpo", () => {
  assert.equal(vsmWpoWeightCpu([0, 0, 0], STATIC_FLAGS, [0, 0, 0], 35, 1.5), 0);
  assert.equal(vsmWpoWeightCpu([0, 0, 0], WIND_FLAGS, [0, 0, 0], 0, 1.5), 0);
  assert.equal(vsmWpoWeightCpu([0, 0, 0], WIND_FLAGS, [0, 0, 0], 35, 0), 0);
  assert.equal(vsmWpoWeightCpu([35, 0, 0], WIND_FLAGS, [0, 0, 0], 35, 1.5), 0);
  assert.equal(vsmWpoWeightCpu([35.001, 0, 0], WIND_FLAGS, [0, 0, 0], 35, 1.5), 0);
  assert.equal(vsmWpoWeightCpu([100, 0, 0], WIND_FLAGS, [0, 0, 0], 35, 1.5), 0);
  assert.equal(vsmWpoWeightCpu([NaN, 0, 0], WIND_FLAGS, [0, 0, 0], 35, 1.5), 0);
  assert.equal(vsmWpoWeightCpu([Infinity, 0, 0], WIND_FLAGS, [0, 0, 0], 35, 1.5), 0);
});

test("vsmWpoWeightCpu holds 1.0 inside inner radius and fades monotonically across [0.8*D, D]", () => {
  const D = 40;
  const fade = VSM_WPO_FADE_RATIO; // 0.2 -> fadeStart = 32
  assert.equal(vsmWpoWeightCpu([0, 0, 0], WIND_FLAGS, [0, 0, 0], D, 1.5, fade), 1);
  assert.equal(vsmWpoWeightCpu([31.99, 0, 0], WIND_FLAGS, [0, 0, 0], D, 1.5, fade), 1);
  assert.equal(vsmWpoWeightCpu([32, 0, 0], WIND_FLAGS, [0, 0, 0], D, 1.5, fade), 1);
  const mid = vsmWpoWeightCpu([36, 0, 0], WIND_FLAGS, [0, 0, 0], D, 1.5, fade);
  assert.ok(Math.abs(mid - 0.5) < 1e-6, `Expected midpoint weight 0.5, got ${mid}`);
  let prev = 1.0;
  for (let d = 32.5; d <= 40.0; d += 0.5) {
    const w = vsmWpoWeightCpu([d, 0, 0], WIND_FLAGS, [0, 0, 0], D, 1.5, fade);
    assert.ok(w <= prev + 1e-12, `Weight must decrease monotonically at d=${d}: ${w} > ${prev}`);
    assert.ok(w >= 0 && w <= 1, `Weight out of [0,1] at d=${d}: ${w}`);
    prev = w;
  }
  assert.equal(prev, 0);
});

test("resolveVsmWpoOriginCpu enforces 1m deadzone hysteresis against micro-jitter", () => {
  const first = resolveVsmWpoOriginCpu(null, [10, 2, -5]);
  assert.equal(first.changed, true);
  assert.deepEqual(first.origin, [10, 2, -5]);

  const jitter = resolveVsmWpoOriginCpu(first.origin, [10.4, 2.2, -5.3]);
  assert.equal(jitter.changed, false);
  assert.equal(jitter.origin, first.origin);

  const moved = resolveVsmWpoOriginCpu(first.origin, [11.1, 2, -5]);
  assert.equal(moved.changed, true);
  assert.deepEqual(moved.origin, [11.1, 2, -5]);

  const forced = resolveVsmWpoOriginCpu(first.origin, [10.01, 2, -5], true);
  assert.equal(forced.changed, true);
  assert.deepEqual(forced.origin, [10.01, 2, -5]);
});

test("2-bit static/dynamic physical page flag state machine preserves backward compatibility and caching invariants", () => {
  const CLEAN = VSM_PAGE_FLAGS.allocated | VSM_PAGE_FLAGS.generationValid; // 9
  const DIRTY_STATIC = CLEAN | VSM_PAGE_FLAGS.dirty; // 11
  const CLEAN_CACHED = CLEAN | VSM_PAGE_FLAG_STATIC_CACHED; // 73
  const DIRTY_DYNAMIC_ONLY = DIRTY_STATIC | VSM_PAGE_FLAG_DYNAMIC_ONLY | VSM_PAGE_FLAG_STATIC_CACHED; // 107

  // 1. Non-separated mode stays bit-exact 11 (dirty) and 9 (committed)
  assert.equal(vsmPageInvalidationNextFlagsCpu(CLEAN, true, false, false), DIRTY_STATIC);
  assert.equal(vsmPageInvalidationNextFlagsCpu(CLEAN, false, true, false), DIRTY_STATIC);
  assert.equal(vsmPageCommitNextFlagsCpu(DIRTY_STATIC | VSM_PAGE_FLAGS.inFlight, false), CLEAN);

  // 2. Separated mode: uncached clean page hit by dynamic-only promotes once to static-dirty
  assert.equal(vsmPageInvalidationNextFlagsCpu(CLEAN, false, true, true), DIRTY_STATIC);
  // Commit in separated mode sets STATIC_CACHED and clears DIRTY/IN_FLIGHT/DYNAMIC_ONLY
  assert.equal(vsmPageCommitNextFlagsCpu(DIRTY_STATIC | VSM_PAGE_FLAGS.inFlight, true), CLEAN_CACHED);

  // 3. Cached clean page hit ONLY by dynamic WPO sets DYNAMIC_ONLY while preserving STATIC_CACHED
  assert.equal(vsmPageInvalidationNextFlagsCpu(CLEAN_CACHED, false, true, true), DIRTY_DYNAMIC_ONLY);
  assert.equal(vsmPageCommitNextFlagsCpu(DIRTY_DYNAMIC_ONLY | VSM_PAGE_FLAGS.inFlight, true), CLEAN_CACHED);

  // 4. Cached page (or dynamic-only dirty page) hit by static damage drops DYNAMIC_ONLY & STATIC_CACHED
  assert.equal(vsmPageInvalidationNextFlagsCpu(CLEAN_CACHED, true, false, true), DIRTY_STATIC);
  assert.equal(vsmPageInvalidationNextFlagsCpu(DIRTY_DYNAMIC_ONLY, true, true, true), DIRTY_STATIC);

  // 5. Already static-dirty page hit by dynamic damage NEVER downgrades to dynamic-only
  assert.equal(vsmPageInvalidationNextFlagsCpu(DIRTY_STATIC, false, true, true), DIRTY_STATIC);
});

test("VsmSettings validates wpoDisableDistance and separateStaticDynamicCache bounds", () => {
  assert.equal(VSM_DEFAULT_SETTINGS.wpoDisableDistance, VSM_WPO_DEFAULT_DISABLE_DISTANCE);
  assert.equal(VSM_DEFAULT_SETTINGS.separateStaticDynamicCache, true);

  const disabled = resolveVsmSettings(VSM_DEFAULT_SETTINGS, {
    wpoDisableDistance: 0,
    separateStaticDynamicCache: false
  });
  assert.equal(disabled.wpoDisableDistance, 0);
  assert.equal(disabled.separateStaticDynamicCache, false);

  const far = resolveVsmSettings(VSM_DEFAULT_SETTINGS, { wpoDisableDistance: 512 });
  assert.equal(far.wpoDisableDistance, 512);

  for (const bad of [
    { wpoDisableDistance: -0.1 },
    { wpoDisableDistance: 513 },
    { wpoDisableDistance: NaN },
    { wpoDisableDistance: Infinity },
    { separateStaticDynamicCache: "true" }
  ]) {
    assert.throws(() => resolveVsmSettings(VSM_DEFAULT_SETTINGS, bad), RangeError);
  }
});

test("VsmGeneration triggers local rebuildDepth (not fullInvalidate) on wind phase and rolls back on abort", () => {
  const gen = new VsmGeneration();
  const base = {
    deviceEpoch: 1,
    scene: {},
    sceneRevision: 1,
    casterRevision: 1,
    instanceRevision: 1,
    sourceRevision: 1,
    sunDirection: [0, 1, 0],
    cameraCut: false,
    clipOriginExtent: [[-32, -32, 64, 1], [-64, -64, 128, 2]],
    width: 64,
    height: 64,
    windWpoActive: true,
    windGeneration: 1,
    windMaxDisplacement: 1.5,
    wpoDisableDistance: 35,
    separateStaticDynamicCache: true,
    wpoOriginKey: "0.00,0.00,0.00"
  };
  const s0 = gen.prepare(base);
  gen.commit(s0);

  // Same windGeneration -> 0 rebuild
  const idle = gen.prepare(base);
  assert.equal(idle.fullInvalidate, false);
  assert.equal(idle.rebuildDepth, false);
  assert.equal(idle.wpoConfigChanged, false);
  gen.commit(idle);

  // Wind ticks -> rebuildDepth = true, fullInvalidate = false, wpoConfigChanged = false
  const tick = gen.prepare({ ...base, windGeneration: 2 });
  assert.equal(tick.fullInvalidate, false);
  assert.equal(tick.temporalInvalidate, false);
  assert.equal(tick.rebuildDepth, true);
  assert.equal(tick.rebuildDepthRange, false);
  assert.equal(tick.wpoConfigChanged, false);

  // Abort must roll back cleanly
  gen.abort();
  const retry = gen.prepare({ ...base, windGeneration: 2 });
  assert.deepEqual(retry, tick);
  gen.commit(retry);

  // Wind stops -> single wpoConfigChanged rebuildDepth, then steady 0 rebuild
  const stop = gen.prepare({
    ...base,
    windWpoActive: false,
    windGeneration: 3,
    windMaxDisplacement: 0,
    wpoDisableDistance: 0,
    separateStaticDynamicCache: false,
    wpoOriginKey: ""
  });
  assert.equal(stop.fullInvalidate, false);
  assert.equal(stop.rebuildDepth, true);
  assert.equal(stop.wpoConfigChanged, true);
  gen.commit(stop);

  const afterStop = gen.prepare({
    ...base,
    windWpoActive: false,
    windGeneration: 3,
    windMaxDisplacement: 0,
    wpoDisableDistance: 0,
    separateStaticDynamicCache: false,
    wpoOriginKey: ""
  });
  assert.equal(afterStop.rebuildDepth, false);
  assert.equal(afterStop.wpoConfigChanged, false);
  gen.commit(afterStop);
});

test("packVsmDirtyPageBudgets separates static-dirty and dynamic-only dirty budgets without changing legacy ABI", () => {
  // Unified mode: bit-exact legacy ABI pass-through
  assert.equal(packVsmDirtyPageBudgets(4096, 64, false), 64);
  assert.equal(packVsmDirtyPageBudgets(4096, 32, false), 32);
  assert.equal(packVsmDirtyPageBudgets(4096, 0, false), 0);
  assert.equal(resolveVsmEffectivePageBudget(4096, 64, false), 64);
  assert.equal(resolveVsmEffectivePageBudget(4096, 0, false), 4096);

  // Separated mode: low16 = static dirty cap, high16 = total dirty cap (VSM 2.0 DeferredInvalidationBudget = 48)
  const packed32 = packVsmDirtyPageBudgets(4096, 32, true);
  assert.equal(packed32 & 0xffff, 32);
  assert.equal(packed32 >>> 16, VSM_WPO_SEPARATED_DIRTY_BUDGET);

  const packed64 = packVsmDirtyPageBudgets(4096, 64, true);
  assert.equal(packed64, 64);

  // Clamps totalBudget to residentSlots when residentSlots < VSM_WPO_SEPARATED_DIRTY_BUDGET
  const packedSmallPool = packVsmDirtyPageBudgets(40, 16, true);
  assert.equal(packedSmallPool & 0xffff, 16);
  assert.equal(packedSmallPool >>> 16, 40);

  // Unlimited (0) or static budget already >= 256 passes through unchanged
  assert.equal(packVsmDirtyPageBudgets(4096, 0, true), 0);
  assert.equal(packVsmDirtyPageBudgets(4096, 300, true), 300);
  assert.equal(packVsmDirtyPageBudgets(16, 32, true), 32);
});

test("R3 VsmSettings validates alphaTestedShadowMaxDistance and alphaTestedLodErrorScale bounds", () => {
  assert.equal(VSM_DEFAULT_SETTINGS.alphaTestedShadowMaxDistance, 0);
  assert.equal(VSM_DEFAULT_SETTINGS.alphaTestedLodErrorScale, 1);

  const tiered = resolveVsmSettings(VSM_DEFAULT_SETTINGS, {
    alphaTestedShadowMaxDistance: 85,
    alphaTestedLodErrorScale: 3.5
  });
  assert.equal(tiered.alphaTestedShadowMaxDistance, 85);
  assert.equal(tiered.alphaTestedLodErrorScale, 3.5);

  for (const bad of [
    { alphaTestedShadowMaxDistance: -1 },
    { alphaTestedShadowMaxDistance: 2049 },
    { alphaTestedShadowMaxDistance: NaN },
    { alphaTestedLodErrorScale: 0.9 },
    { alphaTestedLodErrorScale: 16.5 },
    { alphaTestedLodErrorScale: Infinity }
  ]) {
    assert.throws(() => resolveVsmSettings(VSM_DEFAULT_SETTINGS, bad), RangeError);
  }
});

test("R3 vsmPreparedRasterShader emits vertex-interpolated fast path for UV-only foliage coverage", async () => {
  const { vsmPreparedRasterShader, vsmCoverageAttributes, vsmAttributeLayout } = await import(
    "../../.test-dist/shaders/vsm/vsm_prepared_raster.js"
  );
  const uvOnlyProgram = {
    source: "fn eval_alpha(uv: vec2f) -> f32 { return 1.0; }",
    inputs: [{ name: "uv0", domain: "vertex" }],
    inputCount: 1,
    constants: [],
    instanceInputs: false,
    outputs: { alpha: ["a"] },
    cutoff: 0.5
  };
  const mask = vsmCoverageAttributes(uvOnlyProgram, false);
  const attrs = vsmAttributeLayout(mask);
  const fastShader = vsmPreparedRasterShader(uvOnlyProgram, [], attrs, 2, true, false, false);
  const fragSplit = fastShader.source.split("@fragment");
  assert.equal(fragSplit.length, 2);
  assert.ok(
    !fragSplit[1].includes("vsm_light_vertex"),
    "R3 fast VSM coverage fragment must not re-fetch vertices or recompute light positions"
  );
  assert.ok(fragSplit[1].includes("fragment.uv01.xy"));
  assert.equal(fastShader.groups[0][0].visibility, 1, "Group 0 bindings must be Vertex-only on fast path");

  const normalProgram = {
    ...uvOnlyProgram,
    inputs: [{ name: "uv0", domain: "vertex" }, { name: "worldNormal", domain: "vertex" }],
    inputCount: 2
  };
  const normMask = vsmCoverageAttributes(normalProgram, false);
  const normAttrs = vsmAttributeLayout(normMask);
  const fullShader = vsmPreparedRasterShader(normalProgram, [], normAttrs, 2, true, false, false);
  assert.ok(fullShader.source.split("@fragment")[1].includes("vsm_light_vertex"));
  assert.equal(fullShader.groups[0][0].visibility, 3);
});

test("R3 planVsmCompactGeometryChunks packs 1M shadow sources across 40 bins into <= 2 chunks within 48 MiB", async () => {
  const { planVsmCompactGeometryChunks } = await import("../../.test-dist/gpu/GpuVsmGeometryAbi.js");
  const { vsmTriangleStreamWgsl } = await import("../../.test-dist/shaders/vsm/vsm_geometry.js");
  const compact = planVsmCompactGeometryChunks(1048576, 48, 46 * 1024 * 1024, 1, 40, 524288);
  assert.equal(compact.chunkSize, 524288);
  assert.equal(compact.chunkCount, 2);
  assert.equal(compact.indexBytes, 524288 * 16);
  const wgsl = vsmTriangleStreamWgsl(1, 2, true, false);
  assert.ok(wgsl.includes("fn prefix_bins("), "R3 VSM geometry shader must include prefix_bins pass");
  assert.ok(wgsl.includes("@workgroup_size(256)\nfn build_bins("), "R3 build_bins should scan 256 meshlets per workgroup");
});

test("R2.08 sparse dynamic overlay ABI, composite freeing, and DynamicShadowCaster propagation", async () => {
  const {
    VSM_RASTER_STATUS_BYTES,
    VSM_RASTER_STATUS_WGSL,
    VSM_RASTER_COMPLETION_WGSL
  } = await import("../../.test-dist/gpu/GpuVsmGeometryAbi.js");
  const { VSM_PAGE_COMMIT_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_page_commit.js");
  const { GPU_INSTANCE_FLAGS, packGpuInstanceRecords } = await import("../../.test-dist/gpu/GpuInstanceAbi.js");
  const { packWorldDerivedInstanceSlot } = await import("../../.test-dist/gpu/GpuFrameInstanceAbi.js");
  const { buildInstanceGroupIndexCpu, GPU_INSTANCE_GROUP_RECORD_STRIDE } = await import(
    "../../.test-dist/gpu/GpuInstanceGroups.js"
  );
  const { viewGeometryCullGroupsWgsl, viewGeometryCullInstancesWgsl } = await import(
    "../../.test-dist/shaders/view_geometry_cull.js"
  );

  // 1. VsmRasterStatus holds 1024-bit dynamic_page_mask inside existing 256 B ABI (+0 VRAM).
  assert.equal(VSM_RASTER_STATUS_BYTES, 256);
  assert.ok(VSM_RASTER_STATUS_WGSL.includes("dynamic_page_mask: array<atomic<u32>, 32>"));
  assert.ok(VSM_RASTER_COMPLETION_WGSL.includes("dynamic_page_mask: array<u32, 32>"));
  assert.ok(VSM_PAGE_COMMIT_WGSL.includes("raster.dynamic_page_mask"));
  assert.ok(VSM_PAGE_COMMIT_WGSL.includes("metas[old_comp].flags = 0u"));

  // 2. DynamicShadowCaster propagates from moving rigid caster into BOTH WorldInstanceBounds and InstanceGroup flags_union.
  const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1];
  const packed = packGpuInstanceRecords([
    {
      geometryRecordIndex: 1,
      geometryGeneration: 1,
      productTableSlot: 0,
      materialHandle: 1,
      flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow,
      debugId: 0,
      boundsSphere: [0, 0, 0, 1],
      boundsMin: [-0.5, -0.5, -0.5],
      boundsMax: [0.5, 0.5, 0.5],
      currentObjectToWorld: id,
      previousObjectToWorld: id
    },
    {
      geometryRecordIndex: 1,
      geometryGeneration: 1,
      productTableSlot: 0,
      materialHandle: 1,
      flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow,
      debugId: 0,
      boundsSphere: [0, 0, 0, 1],
      boundsMin: [-0.5, -0.5, -0.5],
      boundsMax: [0.5, 0.5, 0.5],
      currentObjectToWorld: moved,
      previousObjectToWorld: id
    }
  ]);
  const srcView = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const hotBuf = new ArrayBuffer(128);
  const boundsBuf = new ArrayBuffer(128);
  const hotView = new DataView(hotBuf);
  const boundsView = new DataView(boundsBuf);
  packWorldDerivedInstanceSlot(srcView, 0, hotView, 0, boundsView, 0, 1);
  packWorldDerivedInstanceSlot(srcView, 176, hotView, 64, boundsView, 64, 1);
  assert.equal(boundsView.getUint32(12, true) & GPU_INSTANCE_FLAGS.DynamicShadowCaster, 0);
  assert.notEqual(boundsView.getUint32(64 + 12, true) & GPU_INSTANCE_FLAGS.DynamicShadowCaster, 0);

  const groups = buildInstanceGroupIndexCpu(new Uint32Array([0, 1]), packed, 2);
  const gView = new DataView(groups.groupBytes.buffer);
  let unionAll = 0;
  for (let g = 0; g < groups.groupCount; g++) {
    unionAll |= gView.getUint32(g * GPU_INSTANCE_GROUP_RECORD_STRIDE + 28, true);
  }
  assert.notEqual(unionAll & GPU_INSTANCE_FLAGS.DynamicShadowCaster, 0);

  // 3. Shadow pre-cull shaders exempt DynamicShadowCaster from static-only Pyramid 1.
  assert.ok(viewGeometryCullGroupsWgsl().includes(`${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u`));
  assert.ok(viewGeometryCullInstancesWgsl().includes(`${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u`));
});
