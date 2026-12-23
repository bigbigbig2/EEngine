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
  viewGeometryCullGroupsWgsl,
  viewGeometryCullInstancesWgsl
} from "../../.test-dist/shaders/view_geometry_cull.js";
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
