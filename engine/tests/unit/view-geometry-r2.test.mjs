import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  DEFAULT_VIEW_GEOMETRY_MAX_BYTES,
  SW_SURVIVING_TRI_BYTES,
  VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET,
  VIEW_GEOMETRY_BIN_HEADER_WORDS,
  VIEW_GEOMETRY_BIN_WORDS,
  viewGeometryCapacity
} from "../../.test-dist/gpu/ViewGeometryAbi.js";
import {
  detectWebGpuGeometryCapabilities,
  geometryCapabilityKey
} from "../../.test-dist/shaders/subgroup_primitives.js";
import { viewGeometryRouteWgsl } from "../../.test-dist/shaders/view_geometry_route.js";
import {
  SW_RASTER_CLEAR_WGSL,
  swRasterMergeWgsl,
  swRasterSpecAWgsl,
  swRasterSpecBWgsl
} from "../../.test-dist/shaders/view_geometry_sw_raster.js";
import { ViewGeometryExecution } from "../../.test-dist/render/ViewGeometryExecution.js";
import { PrecipitationOcclusionPass } from "../../.test-dist/render/environment/PrecipitationOcclusionPass.js";
import { LocalVsmPass } from "../../.test-dist/render/vsm/LocalVsmPass.js";
import {
  viewGeometrySelectionPrepareWgsl,
  viewGeometrySelectionWgsl
} from "../../.test-dist/shaders/view_geometry_selection.js";
import { SHADOW_TILE_QUERY_WGSL } from "../../.test-dist/shaders/shadow_tile_domain.js";
import {
  VIEW_GEOMETRY_CULL_PREPARE_WGSL,
  viewGeometryCullGroupsWgsl,
  viewGeometryCullInstancesWgsl
} from "../../.test-dist/shaders/view_geometry_cull.js";
import { VIEW_GEOMETRY_INSTANCE_REVS_WGSL } from "../../.test-dist/shaders/view_geometry_instances.js";
import {
  GPU_FRAME_INSTANCE_OFFSETS,
  GPU_FRAME_INSTANCE_STRIDE,
  GPU_WORLD_INSTANCE_BOUNDS_OFFSETS,
  GPU_WORLD_INSTANCE_BOUNDS_STRIDE,
  packWorldDerivedInstanceSlot,
  worldHotInstanceGeneration
} from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_STRIDE,
  packGpuInstanceRecord
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  nativePacketVisibilityShader,
  nativeWindVelocityShader
} from "../../.test-dist/shaders/native/native_packet_visibility.js";
import { vsmTriangleStreamWgsl } from "../../.test-dist/shaders/vsm/vsm_geometry.js";
import { resolveRendererGeometryProductsConfig } from "../../.test-dist/render/RendererConfig.js";
import { selectGeometryProductResidencyProfileV1 } from "../../.test-dist/gpu/GeometryProductResidencyProfile.js";

function mockCaps(overrides = {}) {
  return detectWebGpuGeometryCapabilities(
    { features: new Set(), limits: {} },
    {
      subgroups: false,
      subgroupId: false,
      subgroupUniformity: false,
      atomicVec2uMinMax: false,
      primitiveIndex: false,
      indirectFirstInstance: false,
      fragmentDepth: false,
      immediateData: false,
      ...overrides
    }
  );
}

test("Wave 4 cluster queue ABI replaces 128 MiB indexed packet payload with compact cluster refs", () => {
  assert.equal(DEFAULT_VIEW_GEOMETRY_MAX_BYTES, 128 * 1024 * 1024);
  assert.equal(SW_SURVIVING_TRI_BYTES, 32);
  assert.equal(VIEW_GEOMETRY_BIN_HEADER_WORDS, 16);
  assert.equal(VIEW_GEOMETRY_BIN_WORDS, 12);
  assert.equal(VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET, 4);
  const cap = viewGeometryCapacity(65536, 32);
  assert.equal(cap.hwClustersBytes, 65536 * 8);
  assert.equal(cap.swClustersBytes, 65536 * 8);
  assert.equal(cap.binTagsBytes, 65536 * 4);
  assert.ok(cap.controlBytes >= (16 + 32 * 12) * 4 && cap.controlBytes % 256 === 0);
});

test("Wave 4 capability specialization matrix covers subgroups, atomic-vec2u-min-max, primitive-index, indirect-first-instance, fragment_depth and immediates", () => {
  const keys = new Set();
  for (const subgroups of [false, true]) {
    for (const atomicVec2uMinMax of [false, true]) {
      for (const primitiveIndex of [false, true]) {
        for (const indirectFirstInstance of [false, true]) {
          for (const fragmentDepth of [false, true]) {
            for (const immediateData of [false, true]) {
              const caps = mockCaps({
                subgroups,
                subgroupId: subgroups,
                subgroupUniformity: subgroups,
                atomicVec2uMinMax,
                primitiveIndex,
                indirectFirstInstance,
                fragmentDepth,
                immediateData
              });
              keys.add(geometryCapabilityKey(caps));

              const route = viewGeometryRouteWgsl(caps);
              assert.ok(!route.includes("subgroup-size-control"), "must never depend on subgroup-size-control");
              assert.equal(route.includes("enable subgroups;"), subgroups);
              assert.equal(route.includes("subgroupExclusiveAdd"), subgroups);
              assert.ok(route.includes("SW_CLUSTER_MAX_EXTENT_PX"), "route shader owns Zeux AABB SW/HW cutoff");

              const sel = viewGeometrySelectionWgsl(1, caps);
              assert.ok(sel.includes("traverse_level1_bvh") && sel.includes("traverse_level2_bvh"));
              assert.ok(sel.includes("var<workgroup> wg_queue: array<vec4u, 256>"), "bounded 2-level LDS BVH8 queue");
              assert.equal(sel.includes("enable subgroups;"), subgroups);

              const cullG = viewGeometryCullGroupsWgsl(caps);
              const cullI = viewGeometryCullInstancesWgsl(caps);
              assert.equal(cullG.includes("subgroupBallot"), subgroups);
              assert.equal(cullI.includes("subgroupBallot"), subgroups);

              const merge = swRasterMergeWgsl(atomicVec2uMinMax, fragmentDepth);
              assert.equal(merge.includes("requires fragment_depth;"), fragmentDepth);
              assert.equal(merge.includes("@builtin(frag_depth, greater)"), fragmentDepth);
              assert.equal(merge.includes("sw_target: array<vec2u>"), atomicVec2uMinMax);
              assert.equal(merge.includes("sw_target: array<u32>"), !atomicVec2uMinMax);

              const vis = nativePacketVisibilityShader(null, [], 4, {
                primitiveIndex,
                indirectFirstInstance,
                immediateData
              }).source;
              assert.ok(vis.includes("vertex_index") && vis.includes("instance_index"), "non-indexed instanced VS");
              assert.ok(vis.includes("0x7fc00000u | (vertex_index & 0u)"), "runtime NaN vertex discard avoids const-eval rejection");
              assert.equal(vis.includes("@builtin(primitive_index)"), primitiveIndex);
              assert.equal(vis.includes("@interpolate(flat, first) primitive: u32"), !primitiveIndex);
              assert.equal(vis.includes("var<immediate> route: vec4u;"), !indirectFirstInstance && immediateData);

              const depthId = nativePacketVisibilityShader(
                null, [], 4, { primitiveIndex, indirectFirstInstance, immediateData },
                undefined, false, "stratified", "instance", false, "depth-id"
              ).source;
              assert.ok(depthId.includes("vertex_index") && depthId.includes("instance_index"));
              assert.equal(depthId.includes("var<immediate> route: vec4u;"), !indirectFirstInstance && immediateData);

              const windVel = nativeWindVelocityShader(4, { indirectFirstInstance, immediateData }).source;
              assert.ok(windVel.includes("vertex_index") && windVel.includes("instance_index"));

              const vsm = vsmTriangleStreamWgsl(16, 4096, false, false, 4);
              assert.ok(!vsm.includes("enable subgroups;"), "VSM prefix_bins stays subgroup-independent (R0.12)");
              assert.ok(vsm.includes("@workgroup_size(64)"), "VSM prefix_bins upgraded off @workgroup_size(1)");
            }
          }
        }
      }
    }
  }
  assert.equal(keys.size, 64, "all 2^6 capability combinations have distinct cache keys");

  const specA = swRasterSpecAWgsl(4);
  assert.ok(specA.includes("enable atomic_vec2u_min_max;"));
  assert.ok(specA.includes("atomicStoreMax(&sw_vis_depth["));
  const specB = swRasterSpecBWgsl(4, mockCaps({ subgroups: true, subgroupId: true, subgroupUniformity: true }));
  assert.ok(specB.includes("sw_raster_depth_32") && specB.includes("sw_raster_vis_32") && specB.includes("sw_raster_vis_overflow_32"));
  assert.ok(SW_RASTER_CLEAR_WGSL.includes("fn clear_sw_target") && SW_RASTER_CLEAR_WGSL.includes("array<vec4u>"));
});

test("R2 resolveRendererGeometryProductsConfig preserves explicit ceilings across binding limits", () => {
  const MiB = 1024 * 1024;
  const desktopLimits = { maxBufferSize: 1024 * MiB, maxStorageBufferBindingSize: 512 * MiB, maxStorageBuffersPerShaderStage: 16 };
  const portableLimits = { maxBufferSize: 256 * MiB, maxStorageBufferBindingSize: 128 * MiB, maxStorageBuffersPerShaderStage: 16 };

  // 1. Explicit geometryProducts.residency wins untouched
  const explicit = resolveRendererGeometryProductsConfig(desktopLimits, {
    geometryProducts: { residency: { configuredCapacityBytes: 512 * MiB, configuredBankBytes: 128 * MiB } },
    geometryResidency: { maxResidentBytes: 256 * MiB }
  });
  assert.equal(explicit?.residency?.configuredCapacityBytes, 512 * MiB);
  assert.equal(explicit?.residency?.configuredBankBytes, 128 * MiB);

  // 2. Legacy geometryResidency.maxResidentBytes bridges cleanly into geometryProducts
  const bridged = resolveRendererGeometryProductsConfig(desktopLimits, {
    geometryResidency: { maxResidentBytes: 256 * MiB }
  });
  assert.equal(bridged?.residency?.configuredCapacityBytes, 256 * MiB);
  const bridgedPlan = selectGeometryProductResidencyProfileV1(desktopLimits, bridged?.residency);
  assert.equal(bridgedPlan.capacityBytes, 256 * MiB);

  const autoDesktop = resolveRendererGeometryProductsConfig(desktopLimits, {});
  const desktopPlan = selectGeometryProductResidencyProfileV1(desktopLimits, autoDesktop?.residency);
  assert.equal(desktopPlan.capacityBytes, 128 * MiB);

  // 4. Low-limit device stays on Portable 128 MiB ceiling
  const autoPortable = resolveRendererGeometryProductsConfig(portableLimits, {});
  const portablePlan = selectGeometryProductResidencyProfileV1(portableLimits, autoPortable?.residency);
  assert.equal(portablePlan.capacityBytes, 128 * MiB);
});

test("R1.03 selection shader eliminates duplicate traverse_level1_bvh expansion, shadow loops, and unused deep fallback", async () => {
  const caps = mockCaps({ subgroups: true, subgroupId: true, subgroupUniformity: true });
  const prod = viewGeometrySelectionWgsl(1, caps, {
    includeDeepFallback: false,
    includePrepareEntries: false
  });
  const l1Start = prod.indexOf("fn traverse_level1_bvh(");
  const l2Start = prod.indexOf("fn traverse_level2_bvh(");
  assert.ok(l1Start > 0 && l2Start > l1Start, "must contain both traverse_level1_bvh and traverse_level2_bvh");
  const l1Body = prod.slice(l1Start, l2Start);

  // Single evaluate_bvh_node_resolved call site, single resolve_asset call site, zero r0_asset live struct, single push loop.
  assert.equal(l1Body.split("evaluate_bvh_node_resolved(").length - 1, 1, "traverse_level1_bvh must inline evaluate_bvh_node_resolved once");
  assert.equal(l1Body.split("evaluate_bvh_node(").length - 1, 0, "traverse_level1_bvh must not duplicate evaluate_bvh_node");
  assert.equal(l1Body.split("eengine_geometry_product_resolve_asset_v1(").length - 1, 1, "traverse_level1_bvh must resolve asset once");
  assert.ok(!l1Body.includes("r0_asset"), "r0_asset 15-word live struct must be removed");
  assert.equal(l1Body.split("wg_queue[(cur_tail + pos) & 255u]").length - 1, 1, "children and extra roots share one queue push loop");

  // Single selection_demand CAS call site inside evaluate_bvh_node_resolved.
  const evalStart = prod.indexOf("fn evaluate_bvh_node_resolved(");
  const evalEnd = prod.indexOf("fn evaluate_bvh_node(", evalStart);
  const evalBody = prod.slice(evalStart, evalEnd);
  assert.equal(evalBody.split("selection_demand(").length - 1, 1, "evaluate_bvh_node_resolved must call selection_demand once");

  // Production normal-depth module omits deep fallback and prepare entries; deep module includes traverse_deep_bvh_fallback.
  assert.ok(!prod.includes("fn traverse_deep_bvh_fallback("), "normal-depth selection module omits traverse_deep_bvh_fallback");
  assert.ok(!prod.includes("fn prepare_level1_traversal("), "production selection module separates @workgroup_size(1) prep kernels");
  const deep = viewGeometrySelectionWgsl(1, caps, { includeDeepFallback: true, includePrepareEntries: false });
  assert.ok(deep.includes("fn traverse_deep_bvh_fallback("), "deep module includes traverse_deep_bvh_fallback");
  const prep = viewGeometrySelectionPrepareWgsl(true);
  for (const entry of [
    "fn prepare_level1_traversal(",
    "fn prepare_level2_traversal(",
    "fn prepare_deep_bvh_fallback(",
    "fn prepare_select_groups(",
    "fn finish_groups("
  ]) {
    assert.ok(prep.includes(entry), `standalone prepare module must define ${entry}`);
  }
  assert.ok(!prep.includes("SHADOW_TILE") && !prep.includes("hzb_footprint_min_depth"), "prepare module must stay lightweight");

  // Closed-form shadow_pyramid_offset matches sum_{l=0}^{mip-1} (64 >> l)^2 for every mip 0..8 and shadow tile query uses runtime clip_count.
  assert.ok(!SHADOW_TILE_QUERY_WGSL.includes("for (var level = 0u; level < mip;"), "shadow_pyramid_offset must be loop-free closed form");
  assert.ok(SHADOW_TILE_QUERY_WGSL.includes("shadow_domain_clip_count()"), "shadow domain loops must be runtime clip-count bounded");
  for (let mip = 0; mip <= 8; mip++) {
    let ref = 0;
    for (let l = 0; l < mip; l++) ref += (64 >>> l) * (64 >>> l);
    const closed = mip < 7 ? 5461 - (5461 >>> (mip * 2)) : 5461;
    assert.equal(closed, ref, `shadow_pyramid_offset(${mip}) closed form must match loop sum`);
  }

  // Positive + negative control for lazy deepFallback across ViewGeometryExecution, PrecipitationOcclusionPass, and LocalVsmPass.
  const makeMockGraphics = () => {
    const compiled = [];
    const device = {
      features: new Set(),
      limits: {
        maxStorageBuffersPerShaderStage: 16,
        maxStorageBufferBindingSize: 128 * 1024 * 1024,
        maxBufferSize: 256 * 1024 * 1024,
        maxBindGroups: 4,
        maxComputeInvocationsPerWorkgroup: 256,
        maxComputeWorkgroupStorageSize: 32768
      },
      createBindGroupLayout: (desc) => ({ desc }),
      createPipelineLayout: (desc) => ({ desc }),
      createShaderModule: (desc) => ({
        label: desc.label,
        code: desc.code,
        getCompilationInfo: async () => ({ messages: [] })
      }),
      createComputePipelineAsync: async (desc) => {
        compiled.push(desc.label);
        return { label: desc.label, getBindGroupLayout: () => ({}) };
      },
      createRenderPipelineAsync: async (desc) => {
        compiled.push(desc.label);
        return { label: desc.label, getBindGroupLayout: () => ({}) };
      }
    };
    return { graphics: { device }, compiled };
  };

  // 1. Normal depth (<= 12) skips deep fallback; subsequent deep depth (> 12) lazily compiles both once.
  const m1 = makeMockGraphics();
  await ViewGeometryExecution.preparePipelines(m1.graphics, 1, { includeDeepFallback: false });
  assert.ok(!m1.compiled.includes("Geometry/traverse_deep_bvh_fallback"), "hierarchyMaxDepth <= 12 skips traverse_deep_bvh_fallback");
  assert.ok(!m1.compiled.includes("Geometry/prepare_deep_bvh_fallback"), "hierarchyMaxDepth <= 12 skips prepare_deep_bvh_fallback");
  await ViewGeometryExecution.preparePipelines(m1.graphics, 1, { includeDeepFallback: true });
  assert.equal(m1.compiled.filter((x) => x === "Geometry/prepare_deep_bvh_fallback").length, 1, "deep depth compiles prepare_deep_bvh_fallback once");
  assert.equal(m1.compiled.filter((x) => x === "Geometry/traverse_deep_bvh_fallback").length, 1, "deep depth compiles traverse_deep_bvh_fallback once");
  await ViewGeometryExecution.preparePipelines(m1.graphics, 1, { includeDeepFallback: true });
  assert.equal(m1.compiled.filter((x) => x === "Geometry/traverse_deep_bvh_fallback").length, 1, "repeated deep prepare hits cache");

  // 2. PrecipitationOcclusionPass forwards runtime.hierarchyMaxDepth > 12 into ViewGeometryExecution.preparePipelines.
  const m2 = makeMockGraphics();
  const precip = new PrecipitationOcclusionPass(m2.graphics);
  await precip.preparePipelines({ hierarchyMaxDepth: 8, banks: 1 });
  assert.ok(!m2.compiled.includes("Geometry/traverse_deep_bvh_fallback"), "PrecipitationOcclusionPass depth <= 12 skips deep fallback");
  await precip.preparePipelines({ hierarchyMaxDepth: 15, banks: 1 });
  assert.ok(m2.compiled.includes("Geometry/traverse_deep_bvh_fallback"), "PrecipitationOcclusionPass depth > 12 prepares deep fallback");

  // 3. LocalVsmPass forwards runtime.hierarchyMaxDepth > 12 even after initial pipelinesPrepared = true.
  const m3 = makeMockGraphics();
  const localVsm = new LocalVsmPass(m3.graphics);
  await localVsm.preparePipelines({ hierarchyMaxDepth: 8, banks: 1 });
  assert.ok(!m3.compiled.includes("Geometry/traverse_deep_bvh_fallback"), "LocalVsmPass depth <= 12 skips deep fallback");
  await localVsm.preparePipelines({ hierarchyMaxDepth: 15, banks: 1 });
  assert.ok(m3.compiled.includes("Geometry/traverse_deep_bvh_fallback"), "LocalVsmPass depth > 12 prepares deep fallback after initial ready");
});

test("R2.04 world-scoped InstanceDelta publication: derived hotInstances + worldBounds updated once per delta with abort rollback", async () => {
  globalThis.GPUBufferUsage ??= {
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256,
    QUERY_RESOLVE: 512
  };
  const { GpuScene } = await import("../../.test-dist/gpu/GpuScene.js");
  const { GpuAssetStore } = await import("../../.test-dist/gpu/GpuAssetStore.js");
  // 1. Shader contract: pre-cull reads 64 B EEngineWorldInstanceBounds (zero mat4 world transforms or sphere transforms)
  const caps = mockCaps({ subgroups: true, subgroupId: true, subgroupUniformity: true });
  for (const shadowAware of [false, true]) {
    const cullWgsl = viewGeometryCullInstancesWgsl(caps, shadowAware);
    const cullBody = cullWgsl.slice(cullWgsl.indexOf("fn cull_instances("));
    assert.ok(cullWgsl.includes("array<EEngineWorldInstanceBounds>"), "cull_instances reads 64 B worldBounds");
    assert.ok(!cullBody.includes("eengine_instance_current_object_to_world"), "cull_instances must not unpack mat4 transforms");
    assert.ok(!cullBody.includes("hierarchy_transform_sphere("), "cull_instances must not recompute world spheres");
    assert.ok(!cullWgsl.includes("cull_instance_bounds_visible("), "cull_instances must not recompute world AABBs");
    assert.ok(cullBody.includes("if ((cull.counts.w & 4u) != 0u)"), "impostor compaction must be gated on impostor mode");
  }
  assert.ok(!VIEW_GEOMETRY_CULL_PREPARE_WGSL.includes("prepare_snapshot_dispatch"), "per-view snapshot dispatch must be removed");
  assert.ok(VIEW_GEOMETRY_INSTANCE_REVS_WGSL.includes("rev_table[settings.w + slot]"), "delta rev stamper writes rev_table only");
  assert.ok(!VIEW_GEOMETRY_INSTANCE_REVS_WGSL.includes("EEngineFrameInstanceRecord"), "delta rev stamper does not rewrite frame instances");

  // 2. Pure math parity for packWorldDerivedInstanceSlot (mirrored, non-uniform scale, moving, unbounded)
  const srcBytes = packGpuInstanceRecord({
    geometryRecordIndex: 3,
    geometryGeneration: 1,
    productTableSlot: 0,
    materialHandle: 0x00020007,
    flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow,
    debugId: 42,
    boundsSphere: [1, 2, 3, 2.5],
    boundsMin: [-1, -2, -3],
    boundsMax: [3, 6, 9],
    currentObjectToWorld: new Float32Array([
      -2, 0, 0, 0,
      0, 3, 0, 0,
      0, 0, 1, 0,
      10, 20, 30, 1
    ]),
    previousObjectToWorld: new Float32Array([
      -2, 0, 0, 0,
      0, 3, 0, 0,
      0, 0, 1, 0,
      9, 20, 30, 1
    ]),
    deformationMotionValid: true,
    dynamicRevision: 0
  });
  const hotBytes = new Uint8Array(GPU_FRAME_INSTANCE_STRIDE);
  const boundsBytes = new Uint8Array(GPU_WORLD_INSTANCE_BOUNDS_STRIDE);
  packWorldDerivedInstanceSlot(
    new DataView(srcBytes.buffer),
    0,
    new DataView(hotBytes.buffer),
    0,
    new DataView(boundsBytes.buffer),
    0,
    1
  );
  const hv = new DataView(hotBytes.buffer);
  const bv = new DataView(boundsBytes.buffer);
  assert.equal(hv.getUint32(GPU_FRAME_INSTANCE_OFFSETS.materialAndBin, true), 7);
  assert.equal(hv.getUint32(GPU_FRAME_INSTANCE_OFFSETS.generation, true), 1);
  const hotFlags = hv.getUint32(GPU_FRAME_INSTANCE_OFFSETS.flags, true);
  assert.ok((hotFlags & GPU_INSTANCE_FLAGS.MirrorHandedness) !== 0, "negative det sets MirrorHandedness");
  assert.ok((hotFlags & GPU_INSTANCE_FLAGS.NonUniformScale) !== 0, "(-2,3,1) sets NonUniformScale");
  assert.ok((hotFlags & GPU_INSTANCE_FLAGS.MotionNonIdentity) !== 0, "translation delta sets MotionNonIdentity");
  assert.ok((hotFlags & GPU_INSTANCE_FLAGS.DynamicShadowCaster) !== 0, "moving object sets DynamicShadowCaster");
  assert.ok(Math.abs(hv.getFloat32(GPU_FRAME_INSTANCE_OFFSETS.conservativeScale, true) - 3.0) < 1e-4);
  // Center = (1, 2, 3) -> world center = (-2*1+10, 3*2+20, 1*3+30) = (8, 26, 33)
  // Extent = (2, 4, 6) -> world extent = (4, 12, 6) + guard
  assert.ok(Math.abs(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.aabbCenterFlags, true) - 8) < 1e-5);
  assert.ok(Math.abs(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.aabbCenterFlags + 4, true) - 26) < 1e-5);
  assert.ok(Math.abs(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.aabbCenterFlags + 8, true) - 33) < 1e-5);
  assert.ok(Math.abs(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.aabbExtentRadius, true) - 4) < 1e-3);
  assert.ok(Math.abs(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.aabbExtentRadius + 4, true) - 12) < 1e-3);
  assert.ok(Math.abs(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.aabbExtentRadius + 8, true) - 6) < 1e-3);
  assert.ok(Math.abs(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.aabbExtentRadius + 12, true) - 7.5) < 1e-3);
  assert.equal(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.sphereCenterOriginX + 12, true), 10);
  assert.equal(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.originYZPad, true), 20);
  assert.equal(bv.getFloat32(GPU_WORLD_INSTANCE_BOUNDS_OFFSETS.originYZPad + 4, true), 30);

  // 3. GpuScene.syncDerivedInstances once-per-delta ownership, zero duplicate updates across 4 views, abort rollback, removal zeroing
  const buffers = [];
  const makeMockBuffer = (desc) => {
    const data = new Uint8Array(desc.size);
    const buf = {
      label: desc.label,
      size: desc.size,
      usage: desc.usage,
      bytes: data,
      destroyed: false,
      getMappedRange: () => data.buffer,
      unmap: () => {},
      destroy: () => { buf.destroyed = true; }
    };
    buffers.push(buf);
    return buf;
  };
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    lost: new Promise(() => {}),
    createBuffer: makeMockBuffer,
    queue: {
      writeBuffer: (buf, offset, data, dataOffset = 0, size) => {
        const src = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
          : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
        buf.bytes.set(src, offset);
      },
      onSubmittedWorkDone: () => Promise.resolve()
    }
  };
  const makeCmd = () => {
    const observers = [];
    const writes = [];
    const copies = [];
    const cmd = {
      device,
      closed: false,
      gpuDone: Promise.resolve(),
      observeSubmission: (obs) => observers.push(obs),
      writeBuffer: (buf, offset, data, dataOffset, size) => {
        const copy = new Uint8Array(data, dataOffset, size).slice();
        writes.push({ buf, offset, copy });
      },
      copyBufferToBuffer: (src, srcOff, dst, dstOff, size) => {
        copies.push({ src, srcOff, dst, dstOff, size });
      },
      submit() {
        for (const c of copies) {
          c.dst.bytes.set(c.src.bytes.subarray(c.srcOff, c.srcOff + c.size), c.dstOff);
        }
        for (const w of writes) {
          w.buf.bytes.set(w.copy, w.offset);
        }
        for (const obs of observers) obs.submitted?.(cmd.gpuDone);
        cmd.closed = true;
      },
      abort() {
        for (const obs of observers) obs.aborted?.();
        cmd.closed = true;
      }
    };
    return cmd;
  };

  const assets = new GpuAssetStore(device);
  const scene = new GpuScene(device, assets);
  const N = 16;
  const transforms = new Float32Array(N * 16);
  const spheres = new Float32Array(N * 4);
  const bMin = new Float32Array(N * 3);
  const bMax = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    transforms[i * 16 + 0] = 1;
    transforms[i * 16 + 5] = 1;
    transforms[i * 16 + 10] = 1;
    transforms[i * 16 + 15] = 1;
    transforms[i * 16 + 12] = i * 2;
    spheres.set([0, 0, 0, 1], i * 4);
    bMin.set([-1, -1, -1], i * 3);
    bMax.set([1, 1, 1], i * 3);
  }
  const initCmd = makeCmd();
  const handle = scene.instantiate(
    {
      count: N,
      geometryHandles: [],
      virtualGeometry: { productTableSlot: 0, productGeneration: 1, assetCount: 1 },
      geometryIndices: new Uint32Array(N),
      materialHandles: new Uint32Array(N),
      currentTransforms: transforms,
      boundsSpheres: spheres,
      boundsMin: bMin,
      boundsMax: bMax,
      flags: new Uint32Array(N).fill(GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow)
    },
    initCmd
  );
  initCmd.submit();

  // Lazy zero allocation before first view sync
  assert.equal(scene.derivedInstanceEvidence().allocated, false, "derived buffers stay lazy until requested");

  // First sync (Main view) flushes all N slots; views 2..4 in same frame flush 0 slots!
  const frame1Cmd = makeCmd();
  const mainSync = scene.syncDerivedInstances(handle, frame1Cmd);
  assert.equal(mainSync.flushedSlots, N);
  assert.equal(worldHotInstanceGeneration(mainSync.hotInstances), mainSync.instanceGeneration);
  assert.equal(scene.syncDerivedInstances(handle, frame1Cmd).flushedSlots, 0, "Transparent view reuses published world state");
  assert.equal(scene.syncDerivedInstances(handle, frame1Cmd).flushedSlots, 0, "Sun VSM view reuses published world state");
  assert.equal(scene.syncDerivedInstances(handle, frame1Cmd).flushedSlots, 0, "Local VSM view reuses published world state");
  frame1Cmd.submit();
  assert.equal(scene.derivedInstanceEvidence().slotUpdateCount, N);
  assert.equal(scene.derivedInstanceEvidence().flushCount, 1);

  // Patch 3 moving rings (like Atrium K12): only 3 slots updated ONCE across all 4 views!
  const moved3 = new Float32Array(3 * 16);
  for (let k = 0; k < 3; k++) {
    moved3[k * 16 + 0] = 1;
    moved3[k * 16 + 5] = 1;
    moved3[k * 16 + 10] = 1;
    moved3[k * 16 + 15] = 1;
    moved3[k * 16 + 12] = 100 + k * 5;
  }
  const patchCmd = makeCmd();
  const patchRes = scene.patch(
    handle,
    { frameId: 2, transforms: { indices: new Uint32Array([2, 5, 11]), transforms: moved3 } },
    patchCmd
  );
  assert.equal(patchRes.transformCount, 3);
  const s1 = scene.syncDerivedInstances(handle, patchCmd);
  assert.equal(s1.flushedSlots, 3, "exactly 3 dirty slots updated on Main view");
  assert.equal(scene.syncDerivedInstances(handle, patchCmd).flushedSlots, 0, "0 duplicate updates on Transparent");
  assert.equal(scene.syncDerivedInstances(handle, patchCmd).flushedSlots, 0, "0 duplicate updates on Sun VSM");
  assert.equal(scene.syncDerivedInstances(handle, patchCmd).flushedSlots, 0, "0 duplicate updates on Local VSM");
  patchCmd.submit();
  assert.equal(scene.derivedInstanceEvidence().slotUpdateCount, N + 3);
  const dom = scene.domain(handle);
  const hotView = new DataView(s1.hotInstances.bytes.buffer);
  const bndView = new DataView(s1.worldBounds.bytes.buffer);
  for (let k = 0; k < 3; k++) {
    const phys = dom.physicalSlots[[2, 5, 11][k]];
    assert.equal(hotView.getFloat32(phys * GPU_FRAME_INSTANCE_STRIDE + 12, true), 100 + k * 5);
    assert.equal(bndView.getFloat32(phys * GPU_WORLD_INSTANCE_BOUNDS_STRIDE, true), 100 + k * 5);
    assert.ok((hotView.getUint32(phys * GPU_FRAME_INSTANCE_STRIDE + 52, true) & GPU_INSTANCE_FLAGS.MotionNonIdentity) !== 0);
  }

  // Negative control 1: Aborted patch must NOT corrupt committed worldBounds or hotInstances
  const abortMoved = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 999, 0, 0, 1]);
  const abortCmd = makeCmd();
  scene.patch(handle, { frameId: 3, transforms: { indices: new Uint32Array([2]), transforms: abortMoved } }, abortCmd);
  scene.syncDerivedInstances(handle, abortCmd);
  abortCmd.abort();
  const afterAbort = scene.syncDerivedInstances(handle);
  assert.equal(afterAbort.flushedSlots, 0);
  const phys2 = dom.physicalSlots[2];
  assert.equal(hotView.getFloat32(phys2 * GPU_FRAME_INSTANCE_STRIDE + 12, true), 100, "aborted patch restores hotInstances");
  assert.equal(bndView.getFloat32(phys2 * GPU_WORLD_INSTANCE_BOUNDS_STRIDE, true), 100, "aborted patch restores worldBounds");

  // Negative control 2: Removed instance zeroes generation & flags in hotInstances and worldBounds
  const remPhys = dom.physicalSlots[5];
  const remCmd = makeCmd();
  scene.remove(handle, new Uint32Array([5]), remCmd);
  scene.syncDerivedInstances(handle, remCmd);
  remCmd.submit();
  assert.equal(hotView.getUint32(remPhys * GPU_FRAME_INSTANCE_STRIDE + 56, true), 0, "removed slot generation zeroed");
  assert.equal(hotView.getUint32(remPhys * GPU_FRAME_INSTANCE_STRIDE + 52, true), 0, "removed slot flags zeroed");
  assert.equal(bndView.getUint32(remPhys * GPU_WORLD_INSTANCE_BOUNDS_STRIDE + 12, true), 0, "removed slot bounds flags zeroed");

  scene.destroy();
  assets.destroy();
});

test("R2.05 short-tree per-batch Level-2 skip proof: positive leaf/small-shallow and negative spill-capable controls", async () => {
  const { geometryTraversalBatchNeedsLevel2 } = await import(
    "../../.test-dist/render/GeometryTraversalPlan.js"
  );
  // Positive control 1: single-root leaf-only batch skips L2 regardless of instance count
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 1, maxRoots: 1, visitBound: 100000 }),
    false,
    "single-root leaf-only batch never pushes children and must skip L2"
  );
  // Positive control 2: small bounded shallow batch (e.g. Atrium transparent: maxDepth=3, visitBound=18 <= 64)
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 3, maxRoots: 1, visitBound: 18 }),
    false,
    "shallow batch with visitBound <= 64 pops completely inside L1 4-step LDS loop"
  );
  // Positive control 3: multi-root shallow batch with effectiveDepth <= 4 and visitBound <= 64
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 3, maxRoots: 3, visitBound: 40 }),
    false,
    "multi-root maxDepth=3 (effectiveDepth=4) with visitBound <= 64 fits inside L1"
  );
  // Negative control 1: multi-root leaf batch at large instance count can push extra_roots -> must keep L2
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 1, maxRoots: 3, visitBound: 300 }),
    true,
    "multi-root batch with >64 visits can spill extra roots and must retain L2"
  );
  // Negative control 2: Atrium main-like batch (maxDepth=3, visitBound=293 > 64) actually spills 135 nodes -> must keep L2
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 3, maxRoots: 1, visitBound: 293 }),
    true,
    "shallow batch with visitBound > 64 can drain rem to overflow_0 and must retain L2"
  );
  // Negative control 3: depth >= 5 always requires L2 even with tiny visitBound
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 5, maxRoots: 1, visitBound: 12 }),
    true,
    "tree deeper than L1 4 BFS steps must retain L2"
  );
  // Negative control 4: multi-root maxDepth=4 (effectiveDepth=5) must retain L2
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 4, maxRoots: 2, visitBound: 20 }),
    true,
    "multi-root maxDepth=4 needs an extra root step (effectiveDepth=5) and must retain L2"
  );
  // Negative control 5: omitted metadata conservatively keeps L2
  assert.equal(
    geometryTraversalBatchNeedsLevel2({ maxDepth: 1 }),
    true,
    "missing maxRoots/visitBound must conservatively keep L2"
  );
});
