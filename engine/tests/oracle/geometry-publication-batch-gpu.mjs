import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GeometryPageStreamingRuntimeV1 } from "../../.test-dist/gpu/GeometryPageStreamingRuntime.js";
import { geometryProductGpuBudgetEvidence } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";

// Test-only replay of the previous uploadRegions implementation. Both paths
// use the production staging allocator, one packed upload and one ordinary
// command; only destination planning/copy encoding differs.
function uploadUnmerged(command, regions) {
  const packed = new Uint8Array(regions.reduce((sum, region) => sum + region.bytes.length, 0));
  let offset = 0;
  for (const region of regions) {
    packed.set(region.bytes, offset);
    offset += region.bytes.length;
  }
  const staging = command.allocateTextureUploadBuffer(packed.buffer);
  offset = 0;
  for (const region of regions) {
    command.copyBufferToBuffer(staging, offset, region.destination, region.destinationOffset, region.bytes.length);
    offset += region.bytes.length;
  }
}

async function measureUploads(graphics, target) {
  const results = [];
  for (const [shape, count] of [["contiguous", 2048], ["sparse", 2048], ["mixed", 1024], ["mixed", 128]]) {
    const regions = [];
    if (shape !== "sparse") {
      for (let index = 0; index < count; index++) {
        regions.push({ destination: target, destinationOffset: index * 32, bytes: new Uint8Array(32) });
      }
    }
    if (shape !== "contiguous") {
      for (let index = 0; index < count; index++) {
        regions.push({ destination: target, destinationOffset: count * 32 + index * 96, bytes: new Uint8Array(4) });
      }
    }
    const repetitions = count === 128 ? 8 : 1;
    const samples = { previous: [], batched: [] };
    for (let iteration = 0; iteration < 37; iteration++) {
      const order = iteration % 2 ? ["batched", "previous"] : ["previous", "batched"];
      for (const path of order) {
        const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        const start = performance.now();
        for (let repeat = 0; repeat < repetitions; repeat++) {
          if (path === "previous") uploadUnmerged(command, regions);
          else command.uploadRegions(regions);
        }
        const encoded = performance.now();
        command.finish();
        await command.gpuDone;
        if (iteration >= 6) {
          samples[path].push({ encodeMs: (encoded - start) / repetitions,
            completionWallMs: (performance.now() - start) / repetitions });
        }
      }
    }
    const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
    const summary = {};
    for (const path of ["previous", "batched"]) {
      summary[path] = {
        encodeP50Ms: percentile(samples[path].map(sample => sample.encodeMs), 0.5),
        encodeP95Ms: percentile(samples[path].map(sample => sample.encodeMs), 0.95),
        completionWallP50Ms: percentile(samples[path].map(sample => sample.completionWallMs), 0.5)
      };
    }
    results.push({ shape, count, regions: regions.length, repetitions, summary, samples });
  }
  return results;
}

export async function runGeometryPublicationBatchGpu(device) {
  const graphics = new GraphicsContext(device);
  const runtime = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 1024 * 1024,
    residency: { configuredCapacityBytes: 4 * 1024 * 1024 }
  });
  const owned = [];
  let streaming;
  try {
    const fixture = await streamingProductFixture(9);
    const asset = await runtime.load(fixture.source);
    const residency = asset.residency;
    streaming = new GeometryPageStreamingRuntimeV1(device, residency, {
      publicationIntervalMs: 0,
      publicationMetadataBytes: 72,
      publicationMetadataRegions: 4
    });
    streaming.registerProduct(fixture.source, residency);
    for (let pageId = 1; pageId < 9; pageId++) {
      const page = await fixture.source.readPage(pageId);
      await residency.preparePageForUpload(page);
      residency.stagePage(page);
    }
    const abort = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    assert.equal(streaming.preparePublication(abort), 2);
    abort.abort(new Error("Intentional unsubmitted publication"));
    assert.equal(residency.pageLocation(1), undefined);
    let queryError;
    try {
      residency.retainQueryGeometry();
    } catch (error) {
      queryError = error;
    }
    assert.ok(queryError instanceof Error && /not available/.test(queryError.message));
    const batches = [];
    while (residency.stagedPageIds.length) {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const regions = [];
      const upload = command.uploadRegions.bind(command);
      command.uploadRegions = writes => {
        regions.push(...writes.map(region => ({ ...region, bytes: region.bytes.slice() })));
        return upload(writes);
      };
      const published = streaming.preparePublication(command);
      assert.equal(published, 2);
      const read = device.createBuffer({
        size: 72,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      });
      owned.push(read);
      let offset = 0;
      for (const region of regions) {
        command.copyBufferToBuffer(region.destination, region.destinationOffset, read, offset, region.bytes.length);
        offset += region.bytes.length;
      }
      command.finish();
      await command.gpuDone;
      await read.mapAsync(GPUMapMode.READ);
      const actual = new Uint8Array(read.getMappedRange()).slice();
      read.unmap();
      offset = 0;
      for (const region of regions) {
        assert.deepEqual(actual.subarray(offset, offset + region.bytes.length), region.bytes);
        offset += region.bytes.length;
      }
      batches.push({ pages: published, ...streaming.evidence().publication });
    }
    const size = 4096 * 32 + 4096 * 96;
    const target = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    owned.push(target);
    const regions = [];
    for (let page = 4095; page >= 0; page--) {
      regions.push({ destination: target, destinationOffset: page * 32,
        bytes: new Uint8Array(32).fill(page % 251) });
    }
    for (let group = 0; group < 4096; group++) {
      regions.push({ destination: target, destinationOffset: 4096 * 32 + group * 96,
        bytes: new Uint8Array(4).fill(group % 239) });
    }
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const statistics = command.uploadRegions(regions);
    // The first 4-byte flag is also adjacent to the final location record.
    assert.equal(statistics.copies, 4096);
    const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    owned.push(read);
    command.copyBufferToBuffer(target, 0, read, 0, size);
    command.finish();
    await command.gpuDone;
    await read.mapAsync(GPUMapMode.READ);
    const actual = new Uint8Array(read.getMappedRange()).slice();
    read.unmap();
    const expected = new Uint8Array(size);
    for (const region of regions) expected.set(region.bytes, region.destinationOffset);
    assert.deepEqual(actual, expected);
    const evidence = streaming.evidence().publication;
    assert.equal(evidence.committedPages, 8);
    assert.equal(evidence.abortedBatches, 1);
    const query = residency.retainQueryGeometry();
    assert.equal(query.valid, true);
    await query.releaseAfter(Promise.resolve());
    const measurements = await measureUploads(graphics, target);
    streaming.destroy();
    streaming = undefined;
    runtime.destroy();
    await device.queue.onSubmittedWorkDone();
    const geometryMemory = geometryProductGpuBudgetEvidence(device);
    assert.equal(geometryMemory.totalBytes, 0);
    assert.equal(geometryMemory.allocations, 0);
    assert.equal(geometryMemory.metadataAllocations, 0);
    return { passed: true, batches, upload: statistics, verifiedBytes: actual.length, measurements, geometryMemory };
  } finally {
    streaming?.destroy();
    runtime.destroy();
    await device.queue.onSubmittedWorkDone();
    for (const buffer of owned) buffer.destroy();
    graphics.destroy();
  }
}
