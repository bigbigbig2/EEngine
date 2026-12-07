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
import { viewGeometrySelectionWgsl } from "../../.test-dist/shaders/view_geometry_selection.js";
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

              const vsm = vsmTriangleStreamWgsl(16, 4096, false, false, 4, caps);
              assert.equal(vsm.includes("enable subgroups;"), subgroups);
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

test("R2 resolveRendererGeometryProductsConfig wires legacy residency and desktop auto limits safely", () => {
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

  // 3. Unconfigured desktop device auto-promotes to 384 MiB (1x 384 MiB bank on 512 MiB binding limit)
  const autoDesktop = resolveRendererGeometryProductsConfig(desktopLimits, {});
  assert.equal(autoDesktop?.residency?.configuredCapacityBytes, 384 * MiB);
  const desktopPlan = selectGeometryProductResidencyProfileV1(desktopLimits, autoDesktop?.residency);
  assert.equal(desktopPlan.capacityBytes, 384 * MiB);
  assert.equal(desktopPlan.bankBytes, 384 * MiB);

  // 4. Low-limit device stays on Portable 128 MiB ceiling
  const autoPortable = resolveRendererGeometryProductsConfig(portableLimits, {});
  const portablePlan = selectGeometryProductResidencyProfileV1(portableLimits, autoPortable?.residency);
  assert.equal(portablePlan.capacityBytes, 128 * MiB);
});
