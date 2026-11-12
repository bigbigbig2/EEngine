import assert from "node:assert/strict";
import { GEOMETRY_PAGE_DEMAND_WGSL } from "../../.test-dist/gpu/GeometryPageDemandAbiV1.js";
import { viewGeometrySelectionWgsl } from "../../.test-dist/shaders/view_geometry_selection.js";
import { GeometryDemandSnapshot } from "../../.test-dist/gpu/GeometryDemandSnapshot.js";
import { GeometryPageSchedulerV1 } from "../../.test-dist/gpu/GeometryPageScheduler.js";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";

/** Actual packed-priority accumulator and snapshot under cross-workgroup
 * contention. Numeric expected values are computed independently on CPU. */
export async function runGeometryResidencyPriorityGpu(device) {
  const owned = [];
  const allocate = descriptor => {
    const buffer = device.createBuffer(descriptor);
    owned.push(buffer);
    return buffer;
  };
  try {
    const selection = device.createShaderModule({ code: viewGeometrySelectionWgsl(4) });
    const info = await selection.getCompilationInfo();
    assert.deepEqual(info.messages.filter(message => message.type === "error").map(message => message.message), []);
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const active = allocate({ size: 32 + 4 * 32, usage });
    const mask = allocate({ size: 20, usage });
    const snapshot = new GeometryDemandSnapshot(device, active, mask, 4, 4, allocate);
    await snapshot.prepare();
    const module = device.createShaderModule({ code: `${GEOMETRY_PAGE_DEMAND_WGSL}
@group(0) @binding(0) var<storage, read_write> records: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> mask: EEngineGeometryPageDemandMaskV1;
@compute @workgroup_size(64)
fn request(@builtin(global_invocation_id) id: vec3u) {
  let page = id.x % 4u;
  let error_pixels = select(3.0, select(24.0, 120.0, page == 2u), page > 0u);
  let priority = eengine_geometry_demand_priority(error_pixels, 2.0, 65535u);
  let flags = select(0x10000u, 0x20000u, (id.x & 4u) != 0u);
  let ok = eengine_geometry_page_demand_accumulate(&records, &mask, 1u,
    page, 17u, 0xfedcba98u, page, select(1u, priority, id.x > 63u), flags, false);
  let used = eengine_geometry_page_demand_accumulate(&records, &mask, 1u,
    page, 17u, 0xfedcba98u, page, priority, flags, true);
}
@compute @workgroup_size(1)
fn first_low() {
  let ok = eengine_geometry_page_demand_accumulate(&records, &mask, 1u,
    0u, 17u, 0xfedcba98u, 0u, 1u, 0x10000u, false);
}
// Previous production first-writer path, only for measuring the added work.
@compute @workgroup_size(64)
fn previous(@builtin(global_invocation_id) id: vec3u) {
  let page = id.x % 4u;
  for (var kind = 0u; kind < 2u; kind++) {
    let key = page * 2u + kind;
    if !eengine_geometry_page_demand_mask_try_mark(&mask, key, 1u) { continue; }
    let at = 8u + key * 4u;
    atomicAdd(&records[select(0u, 4u, kind != 0u)], 1u);
    atomicStore(&records[at], 17u);
    atomicStore(&records[at + 1u], 0xfedcba98u);
    atomicStore(&records[at + 2u], page);
    atomicOr(&records[at + 3u], 0x1ffffu | select(0u, 0x80000u, kind != 0u));
  }
}` });
    const request = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "request" } });
    const first = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "first_low" } });
    const previous = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "previous" } });
    const group = pipeline => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
      entries: [active, mask].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const lowGroup = group(first), requestGroup = group(request);
    const read = allocate({ size: snapshot.output.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const samples = [];
    let scheduledOrder;
    for (let frame = 1; frame <= 3; frame++) {
      const encoder = device.createCommandEncoder();
      snapshot.begin(encoder);
      const low = encoder.beginComputePass();
      low.setPipeline(first); low.setBindGroup(0, lowGroup); low.dispatchWorkgroups(1); low.end();
      const pass = encoder.beginComputePass();
      pass.setPipeline(request); pass.setBindGroup(0, requestGroup); pass.dispatchWorkgroups(64); pass.end();
      snapshot.encode(encoder, frame);
      assert.equal(snapshot.reserve(frame), true);
      encoder.copyBufferToBuffer(snapshot.output, 0, read, 0, read.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const actual = new Uint32Array(read.getMappedRange()).slice();
      read.unmap();
      assert.equal(actual[0], 4);
      assert.equal(actual[4], 4);
      for (let kind = 0; kind < 2; kind++) {
        for (let page = 0; page < 4; page++) {
          const at = 8 + (kind * 4 + page) * 4;
          assert.equal(actual[at], 17);
          assert.equal(actual[at + 1], 0xfedcba98);
          assert.equal(actual[at + 2], page);
          const expected = Math.ceil([3, 24, 120, 24][page] / 2 * 256);
          assert.equal(actual[at + 3], (0x30000 | (kind ? 0x80000 : 0)) + expected);
        }
      }
      samples.push(Array.from(actual));
      if (frame === 1) {
        const fixture = await streamingProductFixture(4);
        const reads = [];
        const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1,
          maxInFlightBytes: 1024 * 1024, maxUploadBytesPerFrame: 176, adaptive: false });
        scheduler.registerProduct(17, 0xfedcba98, { descriptor: fixture.descriptor,
          readPage(page, ...rest) { reads.push(page); return fixture.source.readPage(page, ...rest); }, release() {} });
        scheduler.ingestDemandReadback(actual.buffer, 0, frame);
        await scheduler.drainReads();
        const staged = [];
        for (let index = 0; index < 4; index++) {
          scheduler.drainStageBudget({ stagePage(page) { staged.push(page.pageId); } });
          const batches = scheduler.selectPublicationCandidates(1);
          for (const batch of batches) scheduler.commitPublication(batch.productGeneration, batch.pageIds);
        }
        assert.deepEqual(reads, [2, 1, 3, 0]);
        assert.deepEqual(staged, [2, 1, 3, 0]);
        scheduledOrder = { reads, staged };
        scheduler.unregisterProduct(0xfedcba98);
      }
      snapshot.acknowledge(frame, actual.buffer);
    }
    const query = device.createQuerySet({ type: "timestamp", count: 16 }); owned.push(query);
    const resolved = allocate({ size: 128, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const timing = allocate({ size: 128, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const previousGroup = group(previous);
    const costs = { previous: [], prioritized: [] };
    for (let iteration = 0; iteration < 21; iteration++) {
      for (const path of iteration % 2 ? ["prioritized", "previous"] : ["previous", "prioritized"]) {
        const encoder = device.createCommandEncoder();
        for (let batch = 0; batch < 8; batch++) {
          encoder.clearBuffer(active); encoder.clearBuffer(mask);
          const pass = encoder.beginComputePass({ timestampWrites: { querySet: query,
            beginningOfPassWriteIndex: batch * 2, endOfPassWriteIndex: batch * 2 + 1 } });
          pass.setPipeline(path === "previous" ? previous : request);
          pass.setBindGroup(0, path === "previous" ? previousGroup : requestGroup);
          pass.dispatchWorkgroups(64); pass.end();
        }
        encoder.resolveQuerySet(query, 0, 16, resolved, 0);
        encoder.copyBufferToBuffer(resolved, 0, timing, 0, 128);
        device.queue.submit([encoder.finish()]);
        await timing.mapAsync(GPUMapMode.READ);
        const ticks = new BigUint64Array(timing.getMappedRange());
        let total = 0;
        for (let batch = 0; batch < 8; batch++) total += Number(ticks[batch * 2 + 1] - ticks[batch * 2]);
        timing.unmap();
        if (iteration >= 5) costs[path].push(total / 8e6);
      }
    }
    const percentile = (values, q) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];
    const costSummary = Object.fromEntries(Object.entries(costs).map(([path, values]) => [path,
      { gpuP50Ms: percentile(values, 0.5), gpuP95Ms: percentile(values, 0.95) }]));
    return { passed: true, samples, scheduledOrder, contendersPerFrame: 4096,
      priority: [384, 3072, 15360, 3072], costSummary, costs };
  } finally {
    for (const buffer of owned) buffer.destroy();
  }
}
