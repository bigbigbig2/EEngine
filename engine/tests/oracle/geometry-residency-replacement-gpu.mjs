import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GeometryPageStreamingRuntimeV1 } from "../../.test-dist/gpu/GeometryPageStreamingRuntime.js";
import { GeometryDemandSnapshot } from "../../.test-dist/gpu/GeometryDemandSnapshot.js";
import { geometryProductGpuBudgetEvidence } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";
import { GEOMETRY_PAGE_DEMAND_WGSL } from "../../.test-dist/gpu/GeometryPageDemandAbiV1.js";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";

export async function runGeometryResidencyReplacementGpu(device) {
  const owned = [];
  const allocate = descriptor => { const buffer = device.createBuffer(descriptor); owned.push(buffer); return buffer; };
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, { metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * 1024 ** 2, maxPageLeases: 3 } });
  let streaming;
  try {
    const first = await streamingProductFixture(2), second = await streamingProductFixture(2);
    second.descriptor.productId[0] = 61;
    const a = (await products.load(first.source)).residency;
    const b = (await products.load(second.source)).residency;
    streaming = new GeometryPageStreamingRuntimeV1(device, a, { publicationIntervalMs: 0,
      readback: { bytesPerSlot: 256 } });
    streaming.registerProduct(first.source, a); streaming.registerProduct(second.source, b);
    await streaming.consumeCompleted(1, 0);
    const page = await first.source.readPage(1);
    await a.preparePageForUpload(page); a.stagePage(page);
    const install = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    assert.equal(streaming.preparePublication(install, 0), 1); install.finish(); await install.gpuDone;
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const active = allocate({ size: 96, usage }), mask = allocate({ size: 20, usage });
    const snapshot = new GeometryDemandSnapshot(device, active, mask, 2, 4, allocate);
    await snapshot.prepare();
    const bid = allocate({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const shader = device.createShaderModule({ code: `${GEOMETRY_PAGE_DEMAND_WGSL}
@group(0) @binding(0) var<storage, read_write> records: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> mask: EEngineGeometryPageDemandMaskV1;
@group(0) @binding(2) var<uniform> bid: vec4u;
@compute @workgroup_size(1) fn request() {
  let kept = eengine_geometry_page_demand_accumulate(&records, &mask, 1u, 0u,
    ${a.productTableSlot}u, ${a.productGeneration}u, 1u, 20u, 0x10000u, true);
  let incoming = eengine_geometry_page_demand_accumulate(&records, &mask, 1u, 1u,
    ${b.productTableSlot}u, ${b.productGeneration}u, 1u, bid.x, 0x10000u, false);
}` });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "request" } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
      entries: [active, mask, bid].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const request = async (frame, priority) => {
      device.queue.writeBuffer(bid, 0, new Uint32Array([priority, 0, 0, 0]));
      const feedback = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      snapshot.watchAbort(feedback); snapshot.begin(feedback.gpu_encoder);
      const pass = feedback.beginComputePass();
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(1); pass.end();
      snapshot.encode(feedback.gpu_encoder, frame);
      streaming.encodeDemandReadback(feedback, snapshot.output, frame);
      feedback.finish(); await feedback.gpuDone;
    };
    await request(10, 39);
    await streaming.consumeCompleted(11, 100);
    await streaming.scheduler.drainReads();
    for (let pump = 12; pump <= 137; pump++) await streaming.consumeCompleted(pump, 100);
    assert.equal(streaming.evidence().replacement.plans, 0);
    assert.equal(streaming.evidence().replacement.limited, true);
    assert.equal(streaming.refinementState().error, null, "legitimate outbid denial is not a terminal allocation error");
    assert.equal(streaming.refinementState().qualityTargetUnmet, true);
    await request(140, 40);
    await streaming.consumeCompleted(141, 110);
    const planned = streaming.evidence().replacement;
    assert.equal(planned.plans, 1); assert.equal(planned.pages, 1);
    await streaming.consumeCompleted(142, 110);
    assert.equal(streaming.evidence().replacement.plans, 1);
    assert.equal(streaming.evidence().replacement.waitingForRetirement, 1);
    for (let pump = 0; pump < 125; pump++) await streaming.consumeCompleted(142, 110);
    assert.equal(streaming.refinementState().error, null, "unsubmitted retirement retains its ordinary-frame retry");
    assert.equal(streaming.evidence().replacement.pages, 1, "waiting never spends the same incoming bid twice");
    const abort = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    streaming.preparePublication(abort, 110); abort.abort(new Error("intentional replacement abort"));
    assert.ok(a.pageLocation(1)); assert.equal(b.pageLocation(1), undefined);
    const revoke = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    streaming.preparePublication(revoke, 110); revoke.finish();
    assert.equal(a.pageLocation(1), undefined);
    const incoming = await second.source.readPage(1);
    await b.preparePageForUpload(incoming);
    // The controlled CPU contract checks the unresolved fence. Here the real
    // completion authorizes the existing physical release and retry path.
    await revoke.gpuDone;
    await streaming.consumeCompleted(143, 120);
    const publish = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    assert.equal(streaming.preparePublication(publish, 120), 1); publish.finish(); await publish.gpuDone;
    assert.ok(b.pageLocation(1)); assert.ok(a.pageLocation(0)); assert.ok(b.pageLocation(0));
    assert.equal(streaming.scheduler.evidence().stagedBytes, 0);
    const replacement = streaming.evidence().replacement;
    streaming.destroy(); streaming = undefined; products.destroy(); await device.queue.onSubmittedWorkDone();
    const memory = geometryProductGpuBudgetEvidence(device);
    assert.equal(memory.totalBytes, 0);
    return { passed: true, replacement, memory };
  } finally {
    streaming?.destroy(); products.destroy(); await device.queue.onSubmittedWorkDone();
    for (const buffer of owned) buffer.destroy();
    graphics.destroy();
  }
}
