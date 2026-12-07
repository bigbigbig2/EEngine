import assert from "node:assert/strict";
import test from "node:test";
import { ResidentClusterHeap } from "../../.test-dist/gpu/ResidentClusterHeap.js";
import {
  COLD_CLUSTER_META_WORDS,
  HOT_CULL_CLUSTER_WORDS,
  HOT_RASTER_CLUSTER_WORDS
} from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { GeometryProductBytePool } from "../../.test-dist/gpu/GeometryProductBytePool.js";
import { geometryProductGpuBudgetEvidence, reserveGeometryProductMetadataBytes } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";
import { selectGeometryProductResidencyProfileV1 } from "../../.test-dist/gpu/GeometryProductResidencyProfile.js";

globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 };
const MiB = 1024 ** 2;
const device = () => ({
  limits: { maxBufferSize: 256 * MiB, maxStorageBufferBindingSize: 256 * MiB, maxStorageBuffersPerShaderStage: 16 },
  features: new Set(["primitive-index"]),
  createBuffer: (descriptor) => ({ ...descriptor, destroy() {} }),
  queue: { writeBuffer() {} }
});
const page = (count) => ({
  rasterRows: new Uint32Array(count * HOT_RASTER_CLUSTER_WORDS),
  cullRows: new Uint32Array(count * HOT_CULL_CLUSTER_WORDS),
  coldRows: new Uint32Array(count * COLD_CLUSTER_META_WORDS),
  repackedBytes: new ArrayBuffer(16),
  repackedGroupOffsets: new Uint32Array(0),
  repackedGroupBytes: new Uint32Array(0),
  groupFirstCluster: new Uint32Array(0)
});

test("resident descriptors negotiate independently of payload capacity and cannot exceed device limits", () => {
  const gpu = device();
  const options = { requestedProfile: "HighEnd", configuredCapacityBytes: 4 * 256 * MiB, configuredResidentDescriptorBytes: 192 * MiB };
  const profile = selectGeometryProductResidencyProfileV1(gpu.limits, options);
  assert.equal(profile.residentDescriptorBytes, 192 * MiB);
  assert.equal(profile.capacityBytes, 1024 * MiB);
  assert.throws(() => selectGeometryProductResidencyProfileV1(gpu.limits, { ...options, configuredResidentDescriptorBytes: 256 * MiB + 16 }), /negotiated/);
  assert.throws(() => selectGeometryProductResidencyProfileV1(gpu.limits, { ...options, configuredResidentDescriptorBytes: MiB + 1 }), /alignment/);
  const pool = GeometryProductBytePool.retain(gpu, profile);
  assert.equal(pool.residentClusters.buffer.size, 192 * MiB);
  assert.equal(geometryProductGpuBudgetEvidence(gpu).metadataBytes, 192 * MiB);
  assert.throws(() => GeometryProductBytePool.retain(gpu, { ...profile, residentDescriptorBytes: 64 * MiB }), /contract/);
  pool.releaseOwner();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("descriptor exhaustion remains distinguishable from payload exhaustion, frees and retries without changing identity", () => {
  const gpu = device(), heap = new ResidentClusterHeap(gpu, MiB);
  const first = heap.allocate(page(10000), 2, 1, 16);
  assert.ok(first);
  assert.equal(heap.allocate(page(5000), 2, 1, 16), undefined);
  assert.equal(heap.evidence().lastFailure, "descriptors");
  assert.equal(heap.evidence().allocationFailures, 1);
  assert.equal(heap.evidence().usedDescriptors, 10000);
  assert.throws(() => heap.destroy(), /page readers/);
  heap.release(first);
  const next = heap.allocate(page(5000), 2, 1, 16);
  assert.ok(next);
  assert.ok(next.generation > first.generation);
  assert.equal(heap.evidence().usedDescriptors, 5000);
  heap.release(next);
  assert.equal(heap.evidence().usedDescriptors, 0);
  heap.destroy();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).metadataBytes, 0);

  // Wave 4: devices without primitive-index get the full descriptor heap (no 1/8th provoking split).
  const portableGpu = { ...device(), features: new Set() };
  const portableHeap = new ResidentClusterHeap(portableGpu, MiB);
  assert.equal(portableHeap.descriptorCapacity, Math.floor((MiB - 64) / 80));
  portableHeap.destroy();
});

test("page-pool diagnostics report a failed descriptor domain while payload storage is still available", () => {
  const gpu = device();
  const profile = selectGeometryProductResidencyProfileV1(gpu.limits, { configuredResidentDescriptorBytes: MiB, initialBankBytes: MiB });
  const pool = GeometryProductBytePool.retain(gpu, profile);
  const a = pool.allocate(16), b = pool.allocate(16);
  assert.ok(a && b);
  assert.ok(pool.prepareClusters(a, page(10000), 2));
  assert.equal(pool.prepareClusters(b, page(5000), 2), undefined);
  assert.equal(pool.evidence().lastFailure, "resident-descriptors");
  assert.ok(pool.evidence().freeBytes > MiB / 2);
  assert.equal(pool.evidence().residentClusters.usedDescriptors, 10000);
  pool.release(b);
  pool.release(a);
  pool.releaseOwner();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("a failed descriptor heap creation releases already-created page banks and permits retry", () => {
  const gpu = device(), original = gpu.createBuffer;
  const profile = selectGeometryProductResidencyProfileV1(gpu.limits, { configuredResidentDescriptorBytes: MiB });
  gpu.createBuffer = (descriptor) => {
    if (descriptor.label.includes("resident clusters")) throw new Error("descriptor creation failed");
    return original(descriptor);
  };
  assert.throws(() => GeometryProductBytePool.retain(gpu, profile), /descriptor creation failed/);
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
  gpu.createBuffer = original;
  const retry = GeometryProductBytePool.retain(gpu, profile);
  retry.releaseOwner();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("failed descriptor header upload destroys its allocation and releases metadata credit", () => {
  const gpu = device();
  let destroyed = 0;
  gpu.createBuffer = (descriptor) => ({ ...descriptor, destroy() { destroyed++; } });
  gpu.queue.writeBuffer = () => { throw new Error("header upload failed"); };
  assert.throws(() => new ResidentClusterHeap(gpu, MiB), /header upload failed/);
  assert.equal(destroyed, 1);
  assert.equal(geometryProductGpuBudgetEvidence(gpu).metadataBytes, 0);
});

test("descriptor heap shares the negotiated metadata budget with existing product tables", () => {
  const gpu = device();
  const releaseTables = reserveGeometryProductMetadataBytes(gpu, 8 * MiB, 512 * MiB);
  const heap = new ResidentClusterHeap(gpu, 256 * MiB);
  assert.equal(geometryProductGpuBudgetEvidence(gpu).metadataBytes, 264 * MiB);
  assert.equal(geometryProductGpuBudgetEvidence(gpu).metadataLimitBytes, 512 * MiB);
  heap.destroy();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).metadataBytes, 8 * MiB);
  releaseTables();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});
