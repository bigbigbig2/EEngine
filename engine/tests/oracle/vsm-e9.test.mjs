import { VSM_CONTROL_WORD, VSM_PARAMETERS_WORD } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
import assert from "node:assert/strict";
import test from "node:test";
import { negotiateVsmCapabilities } from "../../.test-dist/render/vsm/VsmCapabilities.js";
import { VsmGeneration } from "../../.test-dist/render/vsm/VsmGeneration.js";
import { VsmPageTable } from "../../.test-dist/render/vsm/VsmPageTable.js";
import {
  VSM_STORED_MIPS,
  VSM_PAGE_ENTRY_WORDS,
  VSM_PAGE_FLAGS,
  vsmEntriesPerClipLevel,
  vsmWorldPageEntryIndex,
  vsmPageGenerationMatches,
  vsmPageTableEntryByteOffset,
  vsmPageTableEntryIndex
} from "../../.test-dist/render/vsm/VsmPageState.js";
import { VsmResources } from "../../.test-dist/render/vsm/VsmResources.js";
import {
  vsmReceiverDispatch,
  buildVsmDirectionalFrameConstants,
  packVsmSamplingConstants
} from "../../.test-dist/render/vsm/VsmReceiverDemandPass.js";
import { planVsmGeometryChunks } from "../../.test-dist/gpu/GpuVsmGeometryAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "../../.test-dist/shaders/vsm/vsm_page_table.js";
import { VSM_RECEIVER_DEMAND_WGSL } from "../../.test-dist/shaders/vsm/vsm_receiver_demand.js";
import { VSM_SAMPLING_WGSL } from "../../.test-dist/shaders/vsm/vsm_sampling.js";
import { VSM_SAMPLING_PUBLICATION_WGSL } from "../../.test-dist/shaders/vsm/vsm_sampling_publication.js";

globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2, INDIRECT: 4, UNIFORM: 8 };
globalThis.GPUTextureUsage = { RENDER_ATTACHMENT: 1, TEXTURE_BINDING: 2 };
globalThis.GPUShaderStage = { COMPUTE: 4, VERTEX: 1, FRAGMENT: 2 };
const { shadowGeometryView } = await import("../../.test-dist/render/ShadowGeometryWork.js");

function device(overrides = {}) {
  const allocations = [];
  const limits = {
    maxTextureDimension2D: 4096,
    maxStorageBufferBindingSize: 32 * 1024 * 1024,
    maxBufferSize: 128 * 1024 * 1024,
    maxUniformBufferBindingSize: 65536,
    maxStorageBuffersPerShaderStage: 16,
    maxComputeWorkgroupsPerDimension: 65535,
    maxComputeWorkgroupSizeX: 256,
    maxComputeInvocationsPerWorkgroup: 256,
    maxComputeWorkgroupStorageSize: 16384,
    ...overrides
  };
  return {
    limits,
    allocations,
    createBuffer({ size, usage }) {
      const bytes = new ArrayBuffer(size);
      const buffer = { size, usage, getMappedRange: () => bytes, unmap() {}, destroy() {} };
      allocations.push(buffer);
      return buffer;
    },
    createTexture({ size }) {
      return { width: size.width, height: size.height, createView: () => ({}), destroy() {} };
    }
  };
}

test("VSM demand reuse is command-local and cannot leak into an aborted candidate", () => {
  const gpu = device();
  const resources = VsmResources.create(gpu, negotiateVsmCapabilities(gpu));
  const first = {}, aborted = {};
  resources.recordDemandReuse(first, true);
  assert.equal(resources.reusesDemand(first), true);
  assert.equal(resources.reusesDemand(aborted), false);
  resources.destroy();
});

test("VSM page table has disjoint mip planes and full 48-byte world entries", () => {
  const pages = 64;
  const perLevel = vsmEntriesPerClipLevel(pages);
  assert.deepEqual(VSM_STORED_MIPS, [0, 5]);
  assert.equal(VSM_PAGE_ENTRY_WORDS, 12);
  assert.equal(perLevel, 4112);
  const seen = new Set();
  for (let level = 0; level < 16; level++) {
    for (const mip of VSM_STORED_MIPS) {
      const axis = mip === 5 ? 4 : pages >> mip;
      for (let y = 0; y < axis; y++)
        for (let x = 0; x < axis; x++) {
          const index = vsmPageTableEntryIndex(level, mip, x, y, pages);
          assert.ok(!seen.has(index), `alias at level ${level}, mip ${mip}, ${x},${y}`);
          seen.add(index);
        }
    }
  }
  assert.equal(seen.size, 16 * perLevel);
  assert.equal(vsmPageTableEntryByteOffset(1, 0, 0, 0, pages), perLevel * 48);
  assert.notEqual(vsmPageTableEntryIndex(0, 0, 1, 1, pages), vsmPageTableEntryIndex(0, 5, 1, 1, pages));
  assert.throws(() => vsmPageTableEntryIndex(0, 1, 0, 0, pages), /intermediate/);
});

test("VSM profile preflight covers complete demand, coarse reserve and device limits", () => {
  const highDevice = device();
  const high = negotiateVsmCapabilities(highDevice);
  assert.equal(high.profile, "vsm-directional-high");
  assert.equal(high.pageTableBytes, high.virtualEntryCount * 48);
  const resources = VsmResources.create(highDevice, high);
  const table = new VsmPageTable(resources);
  assert.equal(table.virtualEntryCount, high.virtualEntryCount);
  assert.equal(resources.pageTable.size, high.pageTableBytes);
  assert.equal(high.virtualEntryCount, 41120);
  const maximum = negotiateVsmCapabilities(highDevice, { clipLevels: 16 });
  assert.equal(maximum.virtualEntryCount, 65792);
  assert.equal(maximum.coarseReservedSlots, 144);
  const largeDevice = device({ maxTextureDimension2D: 8192 });
  assert.equal(negotiateVsmCapabilities(largeDevice).atlasDimension, 4096);
  assert.equal(negotiateVsmCapabilities(largeDevice, { atlasMiB: 256 }).atlasDimension, 8192);
  assert.equal(negotiateVsmCapabilities(highDevice, { atlasMiB: 16 }).atlasDimension, 2048);
  assert.equal(high.demandCapacity, high.residentSlots + high.clipLevels * 16);
  assert.equal(resources.demand.size, high.demandCapacity * 16 + 16);
  assert.equal(resources.requestedPages.size, 5140);
  assert.equal(high.coarseReservedSlots, 90);
  assert.equal(resources.pageLocks, undefined);
  assert.equal(resources.slotLocks, undefined);
  assert.equal(table.entryByteOffset(0, 5, 0, 0), 64 * 64 * 48);
  resources.destroy();

  const bounded = negotiateVsmCapabilities(device({ maxTextureDimension2D: 2048 }));
  assert.equal(bounded.profile, "vsm-directional-bounded");
  assert.equal(bounded.pageTableBytes, bounded.virtualEntryCount * 48);
  assert.equal(bounded.virtualEntryCount, 41120);
  assert.equal(bounded.coarseReservedSlots, 90);
  for (const overrides of [
    { maxComputeWorkgroupSizeX: 32 },
    { maxComputeInvocationsPerWorkgroup: 32 },
    { maxComputeWorkgroupStorageSize: 512 },
    { maxComputeWorkgroupsPerDimension: 600 }
  ]) {
    assert.equal(negotiateVsmCapabilities(device(overrides)).profile, "shadow-disabled");
  }
  assert.equal(
    negotiateVsmCapabilities(
      device({
        maxTextureDimension2D: 2048,
        maxStorageBufferBindingSize: bounded.pageTableBytes - 1
      })
    ).profile,
    "shadow-disabled"
  );
  assert.equal(
    negotiateVsmCapabilities(
      device({
        maxStorageBuffersPerShaderStage: 6
      })
    ).profile,
    "shadow-disabled"
  );
  assert.equal(
    negotiateVsmCapabilities(
      device({
        maxStorageBuffersPerShaderStage: 7
      })
    ).profile,
    "shadow-disabled"
  );
});

test("receiver dispatch covers odd extents and invalid sampling retains qualification", () => {
  assert.deepEqual(vsmReceiverDispatch(17, 9), [3, 2]);
  assert.deepEqual(vsmReceiverDispatch(1, 1), [1, 1]);
  assert.throws(() => vsmReceiverDispatch(0, 9), /extent/);
  assert.match(
    VSM_RECEIVER_DEMAND_WGSL,
    /px_coord\.x >= constants\.dimensions\.x \|\| px_coord\.y >= constants\.dimensions\.y/u
  );
  const current = { flags: VSM_PAGE_FLAGS.allocated | VSM_PAGE_FLAGS.generationValid, generation: 7 };
  assert.equal(vsmPageGenerationMatches(current, 7), true);
  assert.equal(vsmPageGenerationMatches(current, 8), false);
  assert.equal(vsmPageGenerationMatches({ ...current, flags: 0 }, 7), false);
  assert.match(VSM_SAMPLING_PUBLICATION_WGSL, /entry\.mip != mip/u);
  assert.match(VSM_SAMPLING_WGSL, /VSM_QUERY_DIRTY/u);
  // Raw compatibility sampler values cannot be consumed without a receipt.
  assert.match(VSM_SAMPLING_WGSL, /VSM_QUERY_UNWRITTEN/u);
  assert.match(VSM_SAMPLING_WGSL, /vsm_sampling_complete = false;/u);
  assert.match(VSM_SAMPLING_WGSL, /VsmVisibilitySample\(select\(-1\.0,value,vsm_visibility_qualified\)/u);
  assert.match(VSM_PAGE_TABLE_WGSL, /vsm_page_entry_coordinates/u);
});

test("directional clipmap keeps a world-fixed basis and camera-centered window", () => {
  const gpu = device(),
    resources = VsmResources.create(gpu, negotiateVsmCapabilities(gpu));
  try {
    for (const center of [
      [0, 0, 8],
      [1234.25, -567.5, 810.75]
    ]) {
      const frame = buildVsmDirectionalFrameConstants([0, 2, 3], center, 2048, resources, 71);
      const matrix = frame.lightView;
      const lightCenter = [0, 1, 2].map(
        (axis) =>
          matrix[axis] * center[0] +
          matrix[4 + axis] * center[1] +
          matrix[8 + axis] * center[2] +
          matrix[12 + axis]
      );
      assert.deepEqual(matrix.slice(12), [0, 0, 0, 1]);
      for (const [x, y, extent] of frame.clipOriginExtent) {
        const pageWorld = extent / resources.capabilities.virtualPagesPerAxis;
        assert.ok(x <= lightCenter[0] - extent / 2 && x > lightCenter[0] - extent / 2 - pageWorld - 1e-9);
        assert.ok(y <= lightCenter[1] - extent / 2 && y > lightCenter[1] - extent / 2 - pageWorld - 1e-9);
      }
      const view = shadowGeometryView(frame);
      // Camera center must lie inside every light prism plane even far from origin.
      assert.ok(
        view.frustumPlanes.every(([x, y, z, w]) => x * center[0] + y * center[1] + z * center[2] + w >= 0)
      );
      const packed = packVsmSamplingConstants({
        resources,
        frame,
        width: 1920,
        height: 1080,
        ...frame,
        filterNoiseWordOffset: 2048
      });
      const uints = new Uint32Array(packed),
        floats = new Float32Array(packed);
      assert.equal(uints[VSM_CONTROL_WORD + 1], 71, "sampling uses the current publication generation");
      assert.deepEqual(
        [...floats.slice(VSM_PARAMETERS_WORD, VSM_PARAMETERS_WORD + 3)],
        [1, 1, Math.fround(0.16)]
      );
    }
    assert.throws(() => shadowGeometryView({ lightView: [NaN], clipOriginExtent: [[0, 0, 1, 1]] }), /finite/);
    assert.throws(
      () => shadowGeometryView({ lightView: Array(16).fill(0), clipOriginExtent: [[0, 0, 0, 1]] }),
      /invalid/
    );
  } finally {
    resources.destroy();
  }
});

test("VSM source/page planning bounds all candidates and complete source chunks", () => {
  for (const vectors of [1, 2, 7]) {
    for (const bins of [2, 6, 32]) {
      for (const pages of [64, 1287, 2048]) {
        const plan = planVsmGeometryChunks(131072, pages, 32 * 1024 * 1024, vectors, bins);
        assert.ok(plan.sourceBytes + plan.streamBytes + plan.indexBytes <= 32 * 1024 * 1024);
        assert.ok(plan.chunkSize * plan.chunkCount >= 131072);
        assert.equal(plan.streamBytes, plan.chunkSize * (Math.ceil(pages / 32) + 6) * 4);
        assert.equal(plan.indexBytes, plan.chunkSize * bins * 16);
        assert.ok((bins - 1) * plan.chunkSize + plan.chunkSize <= plan.indexBytes / 16);
        assert.ok(plan.chunkSize * 128 * pages <= 0xffffffff);
      }
    }
  }
  assert.throws(() => planVsmGeometryChunks(1, 2048, 32), /scratch/);
  assert.throws(() => planVsmGeometryChunks(0, 64, 10000), /capacities/);
  assert.throws(() => planVsmGeometryChunks(3, 64, 10000, 1, 0), /capacities/);
  assert.throws(() => planVsmGeometryChunks(3, 64, 10000, 1, 65536), /capacities/);
  assert.equal(planVsmGeometryChunks(65536, 1287, 32 * 1024 ** 2, 1, 2).chunkCount, 3);
  assert.equal(planVsmGeometryChunks(131, 2, 100000, 1, 6, 64).chunkSize, 64);
  assert.throws(() => planVsmGeometryChunks(3, 64, 10000, 1, 2, 0), /capacities/);
});

test("rolling fine domain has independent unique addresses for every coarse guard cell", () => {
  for (let offset = -130; offset <= 130; offset++) {
    const minimum = Math.floor(offset / 32);
    const maximum = Math.floor((offset + 63) / 32);
    const cells = new Set();
    for (let y = minimum; y <= maximum; y++) {
      for (let x = minimum; x <= maximum; x++) {
        const address = vsmWorldPageEntryIndex(0, 5, x, y, 64);
        assert.ok(!cells.has(address), "coarse ring aliases rolling guard cells");
        cells.add(address);
      }
    }
    assert.equal(cells.size, offset % 32 === 0 ? 4 : 9);
  }
});

test("VSM device epoch and invalidation facts stay monotonic and bounded", () => {
  const generation = new VsmGeneration();
  const submit = (input) => {
    const candidate = generation.prepare(input);
    generation.commit(candidate);
    return candidate;
  };
  const scene = {};
  const input = {
    deviceEpoch: 1,
    scene,
    sceneRevision: 1,
    casterRevision: 0,
    sunRevision: 0,
    sunDirection: [0, 1, 0],
    cameraCut: false,
    clipOriginExtent: [[0, 0, 32, 1]],
    width: 17,
    height: 9
  };
  const first = submit(input);
  assert.equal(first.reason, "initial");
  assert.equal(first.fullInvalidate, true);
  assert.equal(submit(input).reason, "none");
  const resized = submit({ ...input, width: 19 });
  assert.equal(resized.reason, "resize");
  assert.equal(resized.generation, first.generation);
  assert.equal(resized.temporalInvalidate, true);
  const quantum = submit({ ...input, width: 19, clipOriginExtent: [[1, 0, 32, 1]] });
  assert.equal(quantum.reason, "page-quantum");
  assert.equal(quantum.generation, first.generation);
  const epoch = submit({ ...input, width: 19, deviceEpoch: 2, clipOriginExtent: [[1, 0, 32, 1]] });
  assert.equal(epoch.reason, "device-epoch");
  assert.equal(epoch.fullInvalidate, true);
  assert.equal(epoch.generation, quantum.generation + 1);
  assert.throws(() => generation.prepare({ ...input, deviceEpoch: -1 }), /uint32/);
});
