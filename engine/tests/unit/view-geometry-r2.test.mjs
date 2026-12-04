import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_VIEW_GEOMETRY_MAX_BYTES, viewGeometryCapacity } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { viewGeometryPacketWgsl } from "../../.test-dist/shaders/view_geometry_packet.js";
import { resolveRendererGeometryProductsConfig } from "../../.test-dist/render/RendererConfig.js";
import { selectGeometryProductResidencyProfileV1 } from "../../.test-dist/gpu/GeometryProductResidencyProfile.js";

test("R2 viewGeometryPacketWgsl hoists cluster reads, avoids full-struct reads in count_packet_bins, and uses 0-atomic wind fast path", () => {
  for (const provoking of [false, true]) {
    const code = viewGeometryPacketWgsl(4, provoking);
    assert.ok(code.includes("resident_heap[cluster_ref.descriptor_slot * RESIDENT_CLUSTER_WORDS + 3u]"), "count_packet_bins reads only the counts word");
    assert.ok(code.includes("var<workgroup> wg_cluster: ResidentCluster"), "cluster descriptor is hoisted to lane 0");
    assert.ok(code.includes("min(settings.capacity.z, 4096u)"), "2D emit stride caps idle tail workgroups");
    assert.ok(code.includes("if mode == 1u"), "fast !micro_cull path bypasses wg_clip and workgroup atomics");
    assert.ok(code.includes("slot0 = atomicAdd(&wg_survive, lane_total)"), "static micro_cull merges both triangles into at most 1 atomic per lane");
  }
});

test("R2 default packet budget is 128 MiB (8.39M tris @ 16 B/tri)", () => {
  assert.equal(DEFAULT_VIEW_GEOMETRY_MAX_BYTES, 128 * 1024 * 1024);
  const cap = viewGeometryCapacity(1048576, 32, false, Math.floor(DEFAULT_VIEW_GEOMETRY_MAX_BYTES / 16));
  assert.equal(cap.payloadBytes, 128 * 1024 * 1024);
  assert.equal(cap.triangleCapacity, 8 * 1024 * 1024);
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

  // 3. Unconfigured desktop device auto-promotes to 384 MiB (4x 96 MiB banks)
  const autoDesktop = resolveRendererGeometryProductsConfig(desktopLimits, {});
  assert.equal(autoDesktop?.residency?.configuredCapacityBytes, 384 * MiB);
  const desktopPlan = selectGeometryProductResidencyProfileV1(desktopLimits, autoDesktop?.residency);
  assert.equal(desktopPlan.capacityBytes, 384 * MiB);
  assert.equal(desktopPlan.bankBytes, 96 * MiB);

  // 4. Low-limit device stays on Portable 128 MiB ceiling
  const autoPortable = resolveRendererGeometryProductsConfig(portableLimits, {});
  const portablePlan = selectGeometryProductResidencyProfileV1(portableLimits, autoPortable?.residency);
  assert.equal(portablePlan.capacityBytes, 128 * MiB);
});
