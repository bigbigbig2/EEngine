import { publishGeometryPages, geometryPublicationCommand } from "../helpers/geometry-publication.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  geometryProductGpuBudgetEvidence,
  reserveGeometryProductGpuBytes,
  reserveGeometryProductMetadataBytes
} from "../../.test-dist/gpu/GeometryProductGpuBudget.js";
import { selectGeometryProductResidencyProfileV1 } from "../../.test-dist/gpu/GeometryProductResidencyProfile.js";
import {
  encodeGeometryProductGpuLocationV1,
  validateGeometryProductGpuLocationV1
} from "../../.test-dist/gpu/GeometryProductGpuAbiV1.js";
import { GeometryDemandReadbackRingV1 } from "../../.test-dist/gpu/GeometryDemandReadbackRing.js";
import { GeometryPageSchedulerV1 } from "../../.test-dist/gpu/GeometryPageScheduler.js";
import { GeometryPageStreamingRuntimeV1 } from "../../.test-dist/gpu/GeometryPageStreamingRuntime.js";
import { GeometryProductBytePool } from "../../.test-dist/gpu/GeometryProductBytePool.js";

globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, MAP_READ: 1 };
const MiB = 1024 * 1024;
function device() {
  const buffers = [];
  let fences = 0;
  return {
    lost: new Promise(() => {}),
    buffers,
    get fences() {
      return fences;
    },
    limits: {
      maxBufferSize: 256 * MiB,
      maxStorageBufferBindingSize: 256 * MiB,
      maxStorageBuffersPerShaderStage: 16
    },
    createBuffer(descriptor) {
      const buffer = {
        ...descriptor,
        destroy() {
          this.destroyed = true;
        }
      };
      buffers.push(buffer);
      return buffer;
    },
    queue: {
      writeBuffer() {},
      async onSubmittedWorkDone() {
        fences++;
      }
    }
  };
}
const demand = (slot, generation, pageId, priority = 0) => ({
  productTableSlot: slot,
  productGeneration: generation,
  pageId,
  priority,
  currentViewMissing: true,
  predictive: false,
  shadow: false
});

test("query digest rejection precedes capacity growth, source IO and Product publication", async () => {
  const gpu = device();
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  let released = 0;
  let reads = 0;
  try {
    const fixture = await streamingProductFixture(3);
    const sectionBytes = fixture.descriptor.queryIndex;
    Object.defineProperty(fixture.descriptor, "queryIndex", { value: sectionBytes });
    const view = new DataView(sectionBytes.buffer, sectionBytes.byteOffset, sectionBytes.byteLength);
    // The graph remains structurally legal, but its authenticated identity is stale.
    view.setUint32(80, view.getUint32(80, true) ^ 1, true);
    const before = gpu.buffers.length;
    await assert.rejects(
      runtime.load({
        descriptor: fixture.descriptor,
        readPage() {
          reads++;
          throw new Error("Untrusted query reached source IO");
        },
        release() {
          released++;
        }
      }),
      /content hash mismatch/
    );
    assert.equal(gpu.buffers.length, before);
    assert.equal(reads, 0);
    assert.equal(released, 1);
  } finally {
    runtime.destroy();
  }
});

test("queued admission and replacement capture metadata before the first async boundary", async () => {
  const runtime = new GeometryProductMultiRuntimeV1(device(), {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  try {
    const first = await streamingProductFixture(3);
    const loading = runtime.load(first.source);
    first.descriptor.recipeHash.fill(0);
    first.descriptor.activationPageIds.fill(2);
    const handle = await loading;
    assert.equal(handle.descriptor.recipeHash[0], 4);
    assert.deepEqual([...handle.residency.descriptor.activationPageIds], [0]);
    const next = await streamingProductFixture(3, 1);
    const replacing = runtime.replace(handle.productTableSlot, next.source);
    next.descriptor.recipeHash.fill(0);
    next.descriptor.activationPageIds.fill(2);
    const replacement = await replacing;
    assert.equal(replacement.descriptor.recipeHash[0], 4);
    assert.deepEqual([...replacement.residency.descriptor.activationPageIds], [0]);
  } finally {
    runtime.destroy();
  }
});

test("pre-entry admission rejection returns the untransferred source once", async () => {
  const runtime = new GeometryProductMultiRuntimeV1(device(), {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  try {
    const first = await streamingProductFixture(3);
    const handle = await runtime.load(first.source);
    const duplicate = await streamingProductFixture(3);
    await assert.rejects(
      runtime.load(duplicate.source, { productTableSlot: handle.productTableSlot }),
      /occupied/
    );
    assert.equal(duplicate.releases, 1);
    const invalid = await streamingProductFixture(3);
    await assert.rejects(runtime.replace(99, invalid.source));
    assert.equal(invalid.releases, 1);
  } finally {
    runtime.destroy();
  }
});

test("page content stamps cover all referencing assets without dirtying unrelated asset ranges", async () => {
  for (const shared of [false, true]) {
    const fixture = await sharedPageFixture(shared);
    const runtime = new GeometryProductMultiRuntimeV1(device(), {
      metadataBytes: 64 * 1024,
      residency: { configuredCapacityBytes: 2 * MiB }
    });
    try {
      const { residency } = await runtime.load(fixture.source);
      const initial = [...residency.assetContentRevisions];
      assert.equal(residency.tryStagePage(await fixture.source.readPage(1)), true);
      assert.deepEqual(
        [...residency.assetContentRevisions],
        initial,
        "staging a hidden slot must not churn caster stamps before the frame commits"
      );
      publishGeometryPages(residency, [1]);
      assert.ok(residency.assetContentRevisions[0] > initial[0]);
      assert.equal(residency.assetContentRevisions[1] > initial[1], shared);
      assert.deepEqual(
        residency
          .residencyInfluences()
          .map((change) => change.assetIndex)
          .sort(),
        shared ? [0, 1] : [0],
        "shared groups must invalidate every referencing asset"
      );
      const uploaded = [...residency.assetContentRevisions];
      residency.beginRetirePage(1);
      publishGeometryPages(residency);
      assert.ok(residency.assetContentRevisions[0] > uploaded[0]);
      assert.equal(residency.assetContentRevisions[1] > uploaded[1], shared);
    } finally {
      runtime.destroy();
    }
  }
});

test("payload accounting follows publication, retirement, reload and release rather than cumulative uploads", async () => {
  const gpu = device();
  const writes = [];
  gpu.queue.writeBuffer = (buffer, _offset, data) => {
    if (buffer.label.includes(" bank ")) writes.push(data.byteLength);
  };
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  const fixture = await streamingProductFixture(3);
  const { residency } = await runtime.load(fixture.source);
  const initial = residency.evidence();
  assert.equal(initial.totalPages, 3);
  assert.equal(
    initial.residentPayloadBytes,
    writes.reduce((a, b) => a + b, 0)
  );
  const page = await fixture.source.readPage(1);
  const stampBefore = residency.assetContentRevisions[0];
  assert.equal(residency.tryStagePage(page), true);
  publishGeometryPages(residency, [page.pageId]);
  assert.ok(residency.assetContentRevisions[0] > stampBefore);
  assert.equal(residency.assetContentRevisions[0], residency.contentRevision);
  const uploadedStamp = residency.assetContentRevisions[0];
  assert.equal(residency.tryStagePage(page), true);
  publishGeometryPages(residency, [page.pageId]);
  assert.equal(
    residency.assetContentRevisions[0],
    uploadedStamp,
    "duplicate upload cannot create caster churn"
  );
  const uploaded = residency.evidence();
  const payload = uploaded.residentPayloadBytes - initial.residentPayloadBytes;
  assert.equal(
    uploaded.residentPayloadBytes,
    writes.reduce((a, b) => a + b, 0)
  );
  assert.equal(uploaded.residentInternalSlackBytes, uploaded.residentBytes - uploaded.residentPayloadBytes);
  residency.beginRetirePage(1);
  publishGeometryPages(residency);
  assert.ok(residency.assetContentRevisions[0] > uploadedStamp);
  const retiredStamp = residency.assetContentRevisions[0];
  const pending = residency.evidence();
  assert.equal(pending.residentPayloadBytes, initial.residentPayloadBytes);
  assert.equal(pending.retiringPayloadBytes, payload);
  assert.ok(pending.retiringBytes >= payload);
  await Promise.resolve();
  assert.equal(residency.assetContentRevisions[0], retiredStamp, "fence only frees already-revoked bytes");
  assert.equal(residency.evidence().retiringPayloadBytes, 0);
  assert.equal(residency.tryStagePage(page), true);
  publishGeometryPages(residency, [page.pageId]);
  assert.ok(residency.assetContentRevisions[0] > retiredStamp);
  const streamer = new GeometryPageStreamingRuntimeV1(gpu, residency);
  streamer.registerProduct(fixture.source, residency);
  const activeRevision = streamer.contentRevision;
  residency.deactivatePublication();
  assert.ok(streamer.contentRevision > activeRevision, "withdrawal must wake source invalidation");
  const inactiveRevision = streamer.contentRevision;
  residency.activatePublication();
  assert.ok(streamer.contentRevision > inactiveRevision, "restoration must wake source invalidation");
  streamer.destroy();
  assert.equal(residency.evidence().residentPayloadBytes, uploaded.residentPayloadBytes);
  assert.ok(residency.evidence().uploadedBytes > residency.evidence().residentPayloadBytes);
  const sections = runtime.evidence().metadataSections;
  assert.equal(sections.page.usedRecords, 3);
  assert.equal(sections.page.usedBytes, 48);
  await runtime.release(0, residency.productGeneration);
  assert.ok(Object.values(runtime.evidence().metadataSections).every((s) => s.usedRecords === 0));
  assert.equal(residency.evidence().residentPayloadBytes, 0);
  assert.equal(residency.evidence().retiringPayloadBytes, 0);
  runtime.destroy();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("geometry peak is simultaneous bank plus metadata capacity, not a sum of independent peaks", () => {
  const gpu = device();
  const releaseMetadata = reserveGeometryProductMetadataBytes(gpu, 128 * MiB);
  releaseMetadata();
  const releaseBank = reserveGeometryProductGpuBytes(gpu, 512 * MiB);
  const releaseSmallMetadata = reserveGeometryProductMetadataBytes(gpu, 64 * MiB);
  const evidence = geometryProductGpuBudgetEvidence(gpu);
  assert.equal(evidence.totalPeakBytes, 576 * MiB);
  assert.equal(evidence.peakBytes + evidence.metadataPeakBytes, 640 * MiB);
  releaseSmallMetadata();
  releaseBank();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("page tail directory and decoded attributes never overwrite authored geometry", async () => {
  const gpu = device();
  const createBuffer = gpu.createBuffer.bind(gpu);
  gpu.createBuffer = (descriptor) => {
    const buffer = createBuffer(descriptor);
    buffer.bytes = new Uint8Array(descriptor.size);
    return buffer;
  };
  gpu.queue.writeBuffer = (buffer, offset, data) => {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    buffer.bytes.set(bytes, offset);
  };
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  const fixture = await streamingProductFixture(2);
  const handle = await runtime.load(fixture.source);
  try {
    const residency = handle.residency;
    assert.equal(residency.tryStagePage(await fixture.source.readPage(1)), true);
    publishGeometryPages(residency, [1]);
    assert.equal(residency.evidence().residentBytes, 2 * 176);
    for (const pageId of [0, 1]) {
      const original = await fixture.source.readPage(pageId);
      const location = residency.pageLocation(pageId);
      assert.equal(location.payloadBytes, 176);
      const buffer = residency.bank(location.bankIndex);
      const base = location.byteOffset;
      assert.deepEqual(buffer.bytes.slice(base, base + 176), new Uint8Array(original.bytes, 0, 176));
      assert.equal(residency.residentPagePhysicalBytes(pageId), 176);
      const view = new DataView(buffer.bytes.buffer, base, 176);
      const vertexDataOffset = view.getUint32(56, true);
      assert.deepEqual(
        [0, 1, 2].map((axis) => view.getFloat32(vertexDataOffset + axis * 3 * 4, true)),
        [-0.5, -0.5, 0]
      );
    }
  } finally {
    runtime.destroy();
  }
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("budget/profile byte boundaries round trip with explicit bank capacity", () => {
  for (const requestedProfile of ["auto", "Portable", "Balanced", "HighEnd"]) {
    const plan = selectGeometryProductResidencyProfileV1(device().limits, { requestedProfile });
    for (const byteOffset of [0, 176, plan.bankBytes - 176]) {
      const encoded = encodeGeometryProductGpuLocationV1({
        bankIndex: 3,
        byteOffset,
        payloadBytes: 176,
        productGeneration: 19,
        flags: 1
      });
      assert.equal(validateGeometryProductGpuLocationV1(encoded, 19, plan.bankBytes).valid, true);
      assert.equal(validateGeometryProductGpuLocationV1(encoded, 20, plan.bankBytes).valid, false);
      assert.equal(new DataView(encoded.buffer).getUint32(4, true), byteOffset);
    }
  }
  const outside = encodeGeometryProductGpuLocationV1({
    bankIndex: 0,
    byteOffset: 512,
    payloadBytes: 176,
    productGeneration: 1,
    flags: 1
  });
  assert.equal(validateGeometryProductGpuLocationV1(outside, 1, 512).valid, false);
});

test("metadata reuse exceeds cumulative capacity; one GPU directory and fenced slot retirement", async () => {
  const gpu = device();
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 4 * MiB }
  });
  const fixture = await streamingProductFixture(3);
  let handle = await runtime.load(fixture.source);
  assert.equal(gpu.buffers.filter((buffer) => !buffer.destroyed).length, 5); // scene directory + four banks, no shard heap/table
  assert.equal(handle.residency.evidence().metadataBytes, 0);
  let finish;
  const fence = new Promise((resolve) => {
    finish = resolve;
  });
  const retiring = runtime.release(handle.productTableSlot, handle.productGeneration, fence);
  await assert.rejects(
    runtime.load(fixture.source, { productTableSlot: handle.productTableSlot }),
    /occupied/
  );
  finish();
  await retiring;
  for (let cycle = 0; cycle < 100; cycle++) {
    const next = await runtime.load((await streamingProductFixture(3, cycle)).source, {
      productTableSlot: 0
    });
    assert.equal(next.assetReferenceBegin, 0);
    const replacement = await runtime.replace(0, (await streamingProductFixture(3, cycle + 1)).source);
    assert.notEqual(replacement.assetReferenceBegin, next.assetReferenceBegin);
    await runtime.retire(0, next.productGeneration);
    // A revoke from the old generation cannot reach replacement metadata.
    runtime.publishPageLocation(0, next.productGeneration, 0, undefined);
    assert.ok(replacement.residency.pageLocation(0));
    await runtime.release(0, replacement.productGeneration);
  }
  assert.equal(runtime.evidence().retiring, 0);
  assert.ok(geometryProductGpuBudgetEvidence(gpu).metadataBytes < 64 * 1024);
  assert.ok(gpu.fences >= 200);
  runtime.destroy();
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("1/8/64/66 Products replay every source, slot, generation and published asset range", async () => {
  for (const count of [1, 8, 64, 66]) {
    const gpu = device();
    const runtime = new GeometryProductMultiRuntimeV1(gpu, {
      slotCapacity: 66,
      residency: { configuredCapacityBytes: 64 * MiB }
    });
    const fixtures = [];
    const originals = [];
    for (let index = 0; index < count; index++) {
      const fixture = await streamingProductFixture(2);
      fixtures.push(fixture);
      originals.push(await runtime.load(fixture.source)); // deliberately same revision
    }
    const checkpoint = runtime.checkpointForDeviceLoss();
    assert.equal(checkpoint.products.length, count);
    assert.ok(fixtures.every((fixture) => fixture.releases === 0));
    const recovered = new GeometryProductMultiRuntimeV1(device(), checkpoint.options);
    for (const [index, product] of checkpoint.products.entries()) {
      const shard = await recovered.load(product.source, product);
      assert.equal(shard.productGeneration, originals[index].productGeneration);
      assert.equal(shard.assetReferenceBegin, originals[index].assetReferenceBegin);
    }
    assert.equal(recovered.evidence().active, count);
    recovered.destroy();
    assert.ok(fixtures.every((fixture) => fixture.releases === 1));
    assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
  }
});

test("demand encode abort/retry, mapping failure siblings and device-loss reset", async () => {
  let fail = false;
  const ring = new GeometryDemandReadbackRingV1({
    bytesPerSlot: 16,
    slotCount: 3,
    async mapCompletedSlot(slot) {
      if (fail && slot.index === 1) throw new Error("map failure");
      return slot.storage;
    }
  });
  const first = ring.reserve(1, () => {});
  assert.deepEqual(await ring.poll(2), []);
  ring.cancel(first);
  const retry = ring.reserve(1, () => {});
  ring.commit(retry);
  ring.submit(2, () => {});
  fail = true;
  await assert.rejects(ring.poll(3), /mapping failed/);
  assert.equal(ring.evidence().inUse, 0);
  ring.reset();
  fail = false;
  ring.submit(1, () => {});
  const results = await ring.poll(2);
  assert.equal(results.length, 1);
  ring.release(results[0].slotIndex);
});

test("reset after mapping settlement cannot release or report the replacement epoch", async () => {
  let fail = true;
  const ring = new GeometryDemandReadbackRingV1({
    bytesPerSlot: 16,
    slotCount: 2,
    async mapCompletedSlot(slot) {
      if (fail && slot.index === 1) throw new Error("revoked mapping");
      return slot.storage;
    }
  });
  ring.submit(1, () => {});
  ring.submit(2, () => {});
  const old = ring.poll(3);
  queueMicrotask(() => {
    ring.reset();
    fail = false;
    ring.submit(1, () => {});
  });
  assert.deepEqual(await old, []);
  assert.equal(ring.evidence().inUse, 1);
  const next = await ring.poll(2);
  assert.equal(next.length, 1);
  ring.release(next[0].slotIndex);
});

test("verified bytes remain bounded and both IO/upload service make progress across 66 Products", async () => {
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 4,
    maxInFlightBytes: 8 * 262144,
    maxUploadBytesPerFrame: 262144,
    adaptive: false
  });
  const fixtures = [];
  for (let slot = 0; slot < 66; slot++) {
    const fixture = await streamingProductFixture(3);
    fixtures.push(fixture);
    scheduler.registerProduct(slot, slot + 1, fixture.source);
  }
  const demands = [];
  for (let slot = 0; slot < 66; slot++) {
    demands.push(demand(slot, slot + 1, 1, slot === 0 ? 65535 : 0));
    demands.push(demand(slot, slot + 1, 2, slot === 0 ? 65535 : 0));
  }
  scheduler.ingestDemands(demands);
  const uploaded = [];
  const sink = {
    stagePage(_page, identity) {
      uploaded.push(identity);
    }
  };
  for (let tick = 0; tick < 180 && uploaded.length < demands.length; tick++) {
    await scheduler.drainReads();
    assert.ok(scheduler.evidence().inFlightBytes + scheduler.evidence().verifiedBytes <= 8 * 262144);
    scheduler.drainStageBudget(sink);
    scheduler.tick(tick);
  }
  assert.equal(uploaded.length, demands.length);
  assert.deepEqual(
    uploaded.slice(0, 2).map((identity) => identity.productTableSlot),
    [0, 0],
    "fair service cannot delay more urgent current demand"
  );
  assert.equal(
    new Set(uploaded.slice(2, 67).map((identity) => identity.productTableSlot)).size,
    65,
    "equal urgency Products each receive service before one receives its second upload"
  );
  assert.equal(scheduler.evidence().verifiedBytes, 0);
  for (let generation = 1; generation <= 66; generation++) scheduler.unregisterProduct(generation);
  assert.ok(fixtures.every((fixture) => fixture.releases === 1));
});

test("rejected consumer fence retains slots/ranges until a successful retirement", async () => {
  const runtime = new GeometryProductMultiRuntimeV1(device(), {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  const fixture = await streamingProductFixture(2);
  const handle = await runtime.load(fixture.source);
  await assert.rejects(
    runtime.release(0, handle.productGeneration, Promise.reject(new Error("consumer failed"))),
    /consumer failed/
  );
  assert.equal(runtime.evidence().retiring, 1);
  assert.equal(fixture.releases, 0);
  await assert.rejects(
    runtime.load((await streamingProductFixture(2)).source, { productTableSlot: 0 }),
    /occupied/
  );
  await runtime.retire(0, handle.productGeneration);
  assert.equal(fixture.releases, 1);
  runtime.destroy();
});

test("query prefetch uses existing scheduler and ordinary atomic publication, including abort and dormancy", async () => {
  const gpu = device();
  const fixture = await streamingProductFixture(3);
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    descriptors: [fixture.descriptor],
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  let streaming;
  try {
    const handle = await runtime.load(fixture.source);
    const residency = handle.residency;
    streaming = new GeometryPageStreamingRuntimeV1(gpu, residency, {
      schedulerOptions: { maxConcurrentReads: 1, maxInFlightBytes: 262144 },
      readback: { bytesPerSlot: 64 }
    });
    streaming.registerProduct(fixture.source);
    assert.deepEqual(residency.queryCoveragePages(), [2]);
    assert.equal(streaming.requestQueryCoverage(residency, 0), 1);
    assert.equal(residency.pageLocation(2), undefined);
    await streaming.scheduler.drainReads();
    assert.equal(streaming.scheduler.evidence().verifiedBytes, 260);
    await streaming.consumeCompleted(0, 0);
    assert.equal(residency.pageLocation(2), undefined, "IO completion must not publish a query page");
    const abort = geometryPublicationCommand();
    streaming.preparePublication(abort, 100);
    abort.abort(new Error("query coverage prefetch frame cancelled"));
    assert.equal(residency.pageLocation(2), undefined);
    const retry = geometryPublicationCommand();
    streaming.preparePublication(retry, 150);
    retry.submit();
    assert.ok(residency.pageLocation(2));
    assert.equal(streaming.requestQueryCoverage(residency, 150), 0);
    const lease = residency.retainQueryPages([2]);
    assert.ok(
      !residency.selectEvictionCandidates(100, 2 * MiB, 0).includes(2),
      "Ordinary pressure must not revoke pages retained by query consumers"
    );
    lease.release();
    assert.ok(residency.selectEvictionCandidates(100, 2 * MiB, 0).includes(2));
    runtime.setDormant(handle.productTableSlot, handle.productGeneration);
    assert.throws(() => streaming.requestQueryCoverage(residency, 200), /registered active/);
  } finally {
    streaming?.destroy();
    runtime.destroy();
  }
});

test("exact Query upgrades an already resident render page without a second GPU payload upload", async () => {
  const gpu = device();
  const fixture = await streamingProductFixture(3);
  const purposes = [];
  const source = {
    ...fixture.source,
    async readPage(pageId, signal, priority, purpose = "query") {
      purposes.push(purpose);
      const page = await fixture.source.readPage(pageId, signal, priority);
      return purpose === "render" ? { ...page, queryBytes: undefined } : page;
    }
  };
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    descriptors: [fixture.descriptor], residency: { configuredCapacityBytes: 2 * MiB }
  });
  let streaming;
  try {
    const handle = await runtime.load(source);
    const residency = handle.residency;
    assert.equal(residency.queryPageReady(0), false);
    const render = await source.readPage(2, undefined, 0, "render");
    residency.stagePage(render);
    publishGeometryPages(residency, [2]);
    const location = residency.pageLocation(2);
    const uploaded = residency.evidence().uploadedBytes;
    streaming = new GeometryPageStreamingRuntimeV1(gpu, residency, {
      schedulerOptions: { maxConcurrentReads: 1, maxInFlightBytes: 262144 },
      readback: { bytesPerSlot: 64 }
    });
    streaming.registerProduct(source);
    assert.equal(streaming.requestQueryCoverage(residency, 0), 1);
    await streaming.scheduler.drainReads();
    await streaming.consumeCompleted(0, 0);
    assert.equal(residency.queryPageReady(2), true);
    assert.equal(residency.pageLocation(2), location);
    assert.equal(residency.evidence().uploadedBytes, uploaded);
    assert.equal(streaming.scheduler.evidence().pending, 0);
    assert.equal(purposes.at(-1), "query");
  } finally {
    streaming?.destroy();
    runtime.destroy();
  }
});

test("Product withdrawal cancels verified/late IO before fenced retirement and dormancy can resume", async () => {
  const gpu = device();
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    residency: { configuredCapacityBytes: 4 * MiB }
  });
  const fixture = await streamingProductFixture(3);
  let lateRead;
  let readSignal;
  let readStarted;
  const started = new Promise((resolve) => {
    readStarted = resolve;
  });
  const source = {
    ...fixture.source,
    readPage(pageId, signal) {
      if (pageId !== 2) return fixture.source.readPage(pageId, signal);
      readSignal = signal;
      readStarted();
      return new Promise((resolve) => {
        lateRead = async () => resolve(await fixture.source.readPage(pageId));
      });
    }
  };
  const first = await runtime.load(source);
  const streaming = new GeometryPageStreamingRuntimeV1(gpu, first.residency, {
    schedulerOptions: { maxConcurrentReads: 1, maxInFlightBytes: 262144 },
    readback: { bytesPerSlot: 64 }
  });
  streaming.registerProduct(source);
  streaming.scheduler.ingestDemands([demand(0, first.productGeneration, 1)]);
  await streaming.scheduler.drainReads();
  assert.equal(streaming.scheduler.evidence().verifiedBytes, 260);
  runtime.setDormant(0, first.productGeneration);
  assert.equal(streaming.scheduler.evidence().verifiedBytes, 0);
  assert.equal(streaming.scheduler.state(first.productGeneration, 1), "absent");
  runtime.setDormant(0, first.productGeneration, false);
  streaming.scheduler.ingestDemands([demand(0, first.productGeneration, 2)]);
  await started;
  assert.equal(readSignal.aborted, false);
  const nextFixture = await streamingProductFixture(3, 1);
  const next = await runtime.replace(0, nextFixture.source);
  assert.equal(readSignal.aborted, true);
  streaming.registerProduct(nextFixture.source, next.residency);
  await runtime.retire(0, first.productGeneration);
  await lateRead();
  await streaming.scheduler.drainReads();
  assert.equal(streaming.scheduler.evidence().verifiedBytes, 0);
  assert.equal(streaming.scheduler.state(first.productGeneration, 2), "absent");
  assert.equal(streaming.evidence().products.length, 1);
  assert.equal(fixture.releases, 1);
  await runtime.release(0, next.productGeneration);
  assert.equal(streaming.evidence().products.length, 0);
  assert.equal(nextFixture.releases, 1);
  streaming.destroy();
  runtime.destroy();
});

test("late cancelled activation and failed replacement cannot republish into a reused slot", async () => {
  const runtime = new GeometryProductMultiRuntimeV1(device(), {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 4 * MiB }
  });
  const fixture = await streamingProductFixture(2);
  let finishRead;
  let startedRead;
  const reading = new Promise((resolve) => {
    startedRead = resolve;
  });
  const source = {
    ...fixture.source,
    readPage: (pageId) =>
      new Promise((resolve) => {
        finishRead = async () => resolve(await fixture.source.readPage(pageId));
        startedRead();
      })
  };
  let metadata;
  const pending = runtime.load(source, {
    productTableSlot: 0,
    onMetadataReady: (handle) => {
      metadata = handle;
    }
  });
  const failure = assert.rejects(pending, /released|cancelled|destroyed/);
  const generation = 1;
  await reading;
  assert.ok(metadata, "metadata notification precedes blocked activation IO");
  assert.equal(runtime.evidence().active, 0);
  assert.equal(metadata.residency.pageLocation(0), undefined);
  assert.equal(runtime.tableRecord(0)?.flags ?? 0, 0, "the pending Product has no published active identity");
  const retirement = runtime.release(0, generation);
  await finishRead();
  await failure;
  await retirement;
  assert.equal(fixture.releases, 1);
  const active = await runtime.load((await streamingProductFixture(2)).source, { productTableSlot: 0 });
  const failed = await streamingProductFixture(2, 1);
  await assert.rejects(
    runtime.replace(0, {
      ...failed.source,
      readPage: async () => {
        throw new Error("IO failed");
      }
    }),
    /IO failed/
  );
  assert.equal(runtime.shard(0).productGeneration, active.productGeneration);
  assert.equal(failed.releases, 1);
  assert.ok(active.residency.pageLocation(0));
  runtime.destroy();
});

test("page mapping publication is a frame transaction: staged pages stay invisible until commit", async () => {
  const gpu = device();
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  const fixture = await streamingProductFixture(3);
  const handle = await runtime.load(fixture.source);
  const residency = handle.residency;
  const pageId = 1;
  const page = await fixture.source.readPage(pageId);
  const command = geometryPublicationCommand();

  assert.equal(residency.tryStagePage(page), true);
  assert.equal(residency.pageLocation(pageId), undefined, "a staged page has no published mapping");
  assert.equal(residency.evidence().stagedPages, 1);
  assert.equal(residency.assetContentRevisions.length > 0, true);

  const encoded = residency.preparePublication(command, [pageId]);
  assert.deepEqual([...encoded], [pageId]);
  assert.equal(command.regions.length, 2, "payload location and effective group are one publication");
  const address = runtime.pageLocationAddress(handle.productTableSlot, handle.productGeneration, pageId);
  assert.equal(command.regions[0].destination, address.buffer);
  assert.equal(command.regions[0].destinationOffset, address.byteOffset);
  assert.equal(command.regions[0].bytes.byteLength, 16);
  // The encoded record is a genuine resident mapping for this generation even
  // though CPU residency still reports the page as unpublished.
  const validation = validateGeometryProductGpuLocationV1(command.regions[0].bytes, handle.productGeneration);
  assert.equal(validation.valid, true);
  assert.equal(validation.resident, true);
  assert.equal(validation.productGeneration, handle.productGeneration);

  // No commit: an aborted frame must leave the page staged and retryable.
  command.abort();
  assert.equal(residency.pageLocation(pageId), undefined);
  const retry = geometryPublicationCommand();
  assert.deepEqual([...residency.preparePublication(retry, [pageId])], [pageId]);
  assert.equal(retry.regions.length, 2);
  assert.deepEqual([...retry.regions[0].bytes], [...command.regions[0].bytes]);

  retry.submit();
  assert.ok(residency.pageLocation(pageId), "a committed publication becomes addressable");
  assert.equal(residency.evidence().stagedPages, 0);
  assert.deepEqual(
    [...encodeGeometryProductGpuLocationV1(residency.pageLocation(pageId))],
    [...command.regions[0].bytes],
    "published CPU state must be exactly the mapping the frame encoded"
  );

  // A page retired while still staged is discarded, never published.
  assert.equal(residency.tryStagePage(await fixture.source.readPage(2)), true);
  assert.equal(residency.evidence().stagedPages, 1);
  const withdrawn = geometryPublicationCommand();
  residency.preparePublication(withdrawn, [2]);
  residency.beginRetirePage(2);
  assert.throws(() => withdrawn.submit(), /already closed/, "withdrawal aborts the encoded frame first");
  assert.equal(residency.evidence().stagedPages, 0);
  assert.equal(residency.pageLocation(2), undefined);
  runtime.destroy();
});

async function spatialInfluenceFixture(parents = [1, 2, 0xffffffff]) {
  parents = [1, parents[1] === 0xffffffff ? 2 : parents[1], 0xffffffff];
  const fixture = await streamingProductFixture(3);
  const leafCount = parents.filter((parent) => parent === 0xffffffff).length;
  const asset = new DataView(fixture.descriptor.assetRecords.buffer);
  asset.setUint32(104, leafCount, true);
  asset.setUint32(108, leafCount, true);
  const pages = [];
  for (let pageId = 0; pageId < 3; pageId++) {
    const page = await fixture.source.readPage(pageId);
    const view = new DataView(page.bytes);
    const low = pageId === 1 ? -4 : 1;
    const high = pageId === 1 ? -3 : 2;
    for (let axis = 0; axis < 3; axis++) {
      view.setFloat32(16 + axis * 4, low, true);
      view.setFloat32(28 + axis * 4, high, true);
      view.setFloat32(84 + axis * 4, low, true);
      view.setFloat32(96 + axis * 4, high, true);
      for (let vertex = 0; vertex < 3; vertex++) {
        const positionAt = 116 + (axis * 3 + vertex) * 4;
        const normalized = view.getFloat32(positionAt, true) + 0.5;
        view.setFloat32(positionAt, low + normalized * (high - low), true);
      }
    }
    view.setUint32(76, parents[pageId], true);
    let depth = 0;
    for (let next = parents[pageId]; next !== 0xffffffff; next = parents[next]) depth++;
    view.setUint8(46, depth);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page.bytes)).slice(0, 16);
    fixture.descriptor.pageRecords.set(hash, pageId * 32);
    pages.push({ ...page, decodedHash128: hash, decodedPageHash128: hash });
  }
  attachTriangleQuerySection(
    fixture.descriptor,
    pages.map((page) => new Uint8Array(page.bytes))
  );
  return {
    ...fixture,
    source: {
      ...fixture.source,
      async readPage(id) {
        return { ...pages[id], queryBytes: fixture.descriptor.queryPages[id].slice().buffer };
      }
    }
  };
}

test("direct staging across Products shares the frame cap and teardown aborts its candidate", async () => {
  const gpu = device();
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  let streaming;
  try {
    const first = await streamingProductFixture(3);
    const second = await streamingProductFixture(3);
    const a = await runtime.load(first.source);
    const b = await runtime.load(second.source);
    streaming = new GeometryPageStreamingRuntimeV1(gpu, a.residency, {
      publicationBatchPages: 1,
      readback: { bytesPerSlot: 64 }
    });
    streaming.registerProduct(first.source, a.residency);
    streaming.registerProduct(second.source, b.residency);
    a.residency.stagePage(await first.source.readPage(1));
    b.residency.stagePage(await second.source.readPage(1));
    for (let frame = 0; frame < 2; frame++) {
      const command = geometryPublicationCommand();
      assert.equal(streaming.preparePublication(command, frame * 50), 1);
      assert.equal(
        command.regions.filter((region) => region.bytes.byteLength === 16).length,
        1,
        "the page publication cap spans all Products; effective group flags share the same transaction"
      );
      command.submit();
      const tooSoon = geometryPublicationCommand();
      assert.equal(
        streaming.preparePublication(tooSoon, frame * 50 + 25),
        0,
        "The publication opportunity must coalesce arriving direct stages"
      );
      tooSoon.submit();
    }
    assert.ok(a.residency.pageLocation(1));
    assert.ok(b.residency.pageLocation(1));
    a.residency.stagePage(await first.source.readPage(2));
    const pending = geometryPublicationCommand();
    assert.equal(streaming.preparePublication(pending, 100), 1);
    a.residency.abandonForDeviceLoss();
    assert.throws(() => pending.submit(), /already closed/);
  } finally {
    streaming?.destroy();
    runtime.destroy();
  }
});

test("one publication unions every page of an asset and preserves damage through abort/retry", async () => {
  const fixture = await spatialInfluenceFixture();
  const runtime = new GeometryProductMultiRuntimeV1(device(), {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  try {
    const { residency } = await runtime.load(fixture.source);
    for (const page of [1, 2]) residency.stagePage(await fixture.source.readPage(page));
    const before = [...residency.assetContentRevisions];
    const command = geometryPublicationCommand();
    residency.preparePublication(command, [1, 2]);
    const changes = residency.residencyInfluences();
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].min, [-4, -4, -4]);
    assert.deepEqual(changes[0].max, [2, 2, 2]);
    command.abort();
    assert.deepEqual([...residency.assetContentRevisions], before);
    assert.equal(residency.residencyInfluences().length, 0, "aborted candidate is unpublished");
    publishGeometryPages(residency, [1, 2]);
    const committed = residency.residencyInfluences();
    assert.deepEqual(committed, changes);
    const consumerAbort = geometryPublicationCommand();
    consumerAbort.onFinished.addOne(() => residency.acknowledgeResidencyInfluences(committed));
    consumerAbort.abort();
    assert.deepEqual(residency.residencyInfluences(), committed, "aborted VSM cannot drain damage");
    const consumerRetry = geometryPublicationCommand();
    consumerRetry.onFinished.addOne(() => residency.acknowledgeResidencyInfluences(committed));
    consumerRetry.submit();
    assert.deepEqual(residency.residencyInfluences(), []);
  } finally {
    runtime.destroy();
  }
});

test("fine retirement uses later coarse dependencies and only its successful frame fence frees slots", async () => {
  const fixture = await spatialInfluenceFixture([0xffffffff, 2, 0xffffffff]);
  const runtime = new GeometryProductMultiRuntimeV1(device(), {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  try {
    const { residency } = await runtime.load(fixture.source);
    residency.stagePage(await fixture.source.readPage(2)); // Fine prepared first.
    residency.stagePage(await fixture.source.readPage(1)); // Wider coarse parent arrives later.
    publishGeometryPages(residency, [1, 2]);
    residency.acknowledgeResidencyInfluences(residency.residencyInfluences());
    const location = residency.pageLocation(2);
    const revision = residency.contentRevision;
    residency.beginRetirePage(2);
    assert.equal(residency.pageLocation(2), location, "retirement request keeps the committed cut");
    assert.equal(residency.contentRevision, revision);
    const aborted = geometryPublicationCommand();
    residency.preparePublication(aborted, []);
    assert.deepEqual(residency.residencyInfluences()[0].min, [-4, -4, -4]);
    aborted.abort();
    assert.equal(residency.pageLocation(2), location);
    let reject;
    const fence = new Promise((_resolve, fail) => {
      reject = fail;
    });
    const retry = geometryPublicationCommand(fence);
    residency.preparePublication(retry, []);
    retry.submit();
    assert.equal(residency.pageLocation(2), undefined);
    assert.equal(residency.evidence().retiringPages, 1);
    reject(new Error("live completion rejected"));
    await Promise.resolve();
    assert.equal(residency.evidence().retiringPages, 1, "a rejected fence cannot release slots");
    assert.match(residency.evidence().retirementError, /live completion rejected/);
  } finally {
    runtime.destroy();
  }
});

async function sharedPageFixture(shared) {
  const { descriptor } = await streamingProductFixture(1);
  const triangle = new Uint8Array((await (await streamingProductFixture(1)).source.readPage(0)).bytes);
  descriptor.assetRecords = new Uint8Array(256);
  descriptor.groupDirectory = new Uint8Array(64);
  descriptor.hierarchyNodes = new Uint8Array(192);
  descriptor.rootNodeIds = new Uint32Array([0, 1, 2, 3]);
  const pageGroups = shared ? [[0], [1, 2], [3]] : [[0], [1], [2], [3]];
  descriptor.pageRecords = new Uint8Array(pageGroups.length * 32);
  descriptor.bootstrapPageIds = new Uint32Array([0, pageGroups.length - 1]);
  descriptor.activationPageIds = descriptor.bootstrapPageIds.slice();
  const assets = new DataView(descriptor.assetRecords.buffer),
    groups = new DataView(descriptor.groupDirectory.buffer),
    nodes = new DataView(descriptor.hierarchyNodes.buffer),
    records = new DataView(descriptor.pageRecords.buffer);
  for (let a = 0; a < 2; a++) {
    for (const [at, value] of [
      [72, a * 2],
      [76, 2],
      [80, a * 2],
      [84, 2],
      [88, a * 2],
      [92, 2],
      [96, a],
      [100, 1],
      [104, 1],
      [108, 1],
      [112, 2]
    ])
      assets.setUint32(a * 128 + at, value, true);
  }
  const pages = [];
  for (let pageId = 0; pageId < pageGroups.length; pageId++) {
    const ids = pageGroups[pageId],
      bytes = new Uint8Array(ids.length * 176);
    for (let local = 0; local < ids.length; local++) {
      const g = ids[local],
        root = g === 0 || g === 3;
      const value = triangle.slice(),
        view = new DataView(value.buffer);
      view.setUint32(76, root ? (g === 0 ? 1 : 2) : 0xffffffff, true);
      value[46] = root ? 1 : 0;
      bytes.set(value, local * 176);
      groups.setUint32(g * 16, pageId, true);
      groups.setUint32(g * 16 + 4, local * 176, true);
      groups.setUint32(g * 16 + 8, 176, true);
      groups.setUint32(g * 16 + 12, root ? 1 : 0, true);
      nodes.setUint32(g * 48 + 44, 1 | (g << 1), true);
    }
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 16);
    descriptor.pageRecords.set(hash, pageId * 32);
    records.setUint32(pageId * 32 + 16, ids[0], true);
    records.setUint32(pageId * 32 + 20, ids.length, true);
    records.setUint32(pageId * 32 + 24, bytes.length, true);
    records.setUint32(pageId * 32 + 28, pageId === 0 || pageId === pageGroups.length - 1 ? 1 : 0, true);
    pages.push({ bytes: bytes.buffer, hash });
  }
  attachTriangleQuerySection(
    descriptor,
    pages.map((page) => new Uint8Array(page.bytes))
  );
  return {
    descriptor,
    source: {
      descriptor,
      async readPage(pageId) {
        const page = pages[pageId];
        return {
          productId: descriptor.productId,
          revision: 0,
          pageId,
          bytes: page.bytes.slice(0),
          queryBytes: descriptor.queryPages[pageId].slice().buffer,
          decodedHash128: page.hash,
          decodedPageHash128: page.hash
        };
      },
      release() {}
    }
  };
}

test("shared Product metadata activates only leased assets; sibling roots survive withdrawal and fenced reactivation", async () => {
  const gpu = device(), fixture = await sharedPageFixture(false);
  const reads = [];
  const original = fixture.source.readPage;
  fixture.source.readPage = async (...args) => { reads.push(args[0]); return original(...args); };
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    residency: { configuredCapacityBytes: 2 * MiB }
  });
  try {
    const shard = await runtime.load(fixture.source, { metadataOnly: true });
    const residency = shard.residency;
    assert.deepEqual(reads, [], "metadata admission does not read any payload");
    const first = await residency.retainAssets([0]);
    assert.deepEqual(reads, [0]);
    const sibling = await residency.retainAssets([0]);
    assert.deepEqual(reads, [0], "shared root bytes are loaded once");
    const second = await residency.retainAssets([1]);
    assert.deepEqual(reads, [0, 3]);
    assert.equal(residency.evidence().pinnedPages, 2);
    first();
    assert.equal(residency.evidence().pinnedPages, 2);
    sibling();
    assert.equal(residency.evidence().pinnedPages, 1);
    residency.beginRetirePage(0);
    const abort = geometryPublicationCommand();
    residency.preparePublication(abort, []);
    abort.abort();
    assert.ok(residency.pageLocation(0), "abort preserves the old mapping");
    let finish;
    const fence = new Promise(resolve => { finish = resolve; });
    const command = geometryPublicationCommand(fence);
    residency.preparePublication(command, []);
    command.submit();
    assert.equal(residency.pageLocation(0), undefined);
    assert.ok(residency.pageLocation(3), "sibling asset remains fully covered");
    let reactivated = false;
    const pending = residency.retainAssets([0]).then(release => { reactivated = true; return release; });
    await Promise.resolve();
    assert.equal(reactivated, false, "a retiring lease is never overwritten before its fence");
    finish();
    const restored = await pending;
    assert.deepEqual(reads, [0, 3, 0]);
    assert.equal(residency.evidence().pinnedPages, 2);
    restored(); second();
    assert.equal(residency.evidence().pinnedPages, 0);
  } finally { runtime.destroy(); }
});

test("cancelled asset activation keeps payload hidden through metadata admission and returns every reserved slot", async () => {
  const gpu = device(), fixture = await sharedPageFixture(false);
  const runtime = new GeometryProductMultiRuntimeV1(gpu, { residency: { configuredCapacityBytes: 2 * MiB } });
  try {
    const shard = await runtime.load(fixture.source, { metadataOnly: true });
    const residency = shard.residency, first = await residency.retainAssets([0]);
    const before = residency.evidence().residentBytes;
    const writable = runtime.waitForPublication.bind(runtime);
    let opened, resume;
    const entered = new Promise(resolve => { opened = resolve; });
    const gate = new Promise(resolve => { resume = resolve; });
    runtime.waitForPublication = async () => { opened(); await gate; };
    const cancel = new AbortController();
    const pending = residency.retainAssets([1], cancel.signal);
    void pending.catch(() => {});
    await entered;
    assert.equal(residency.pageLocation(3), undefined, "uploaded payload has no consumer-visible location");
    assert.equal(residency.tryStagePage(await fixture.source.readPage(3)), false, "scheduler cannot allocate over a cold activation reservation");
    cancel.abort(new Error("asset withdrawn"));
    resume();
    await assert.rejects(pending, /asset withdrawn/);
    assert.equal(residency.evidence().residentBytes, before);
    assert.equal(residency.evidence().pinnedPages, 1);
    assert.equal(residency.pageLocation(3), undefined);
    runtime.waitForPublication = writable;
    const retry = await residency.retainAssets([1]);
    assert.ok(residency.pageLocation(3));
    retry(); first();
  } finally { runtime.destroy(); }
});

test("the shared streaming source preserves AbortSignal and priority on single-page reads", async () => {
  const gpu = device(), fixture = await sharedPageFixture(false);
  const read = fixture.source.readPage, calls = [];
  fixture.source.readPage = async (...args) => { calls.push(args); return read(...args); };
  const runtime = new GeometryProductMultiRuntimeV1(gpu, { residency: { configuredCapacityBytes: 2 * MiB } });
  try {
    const shard = await runtime.load(fixture.source, { metadataOnly: true });
    const controller = new AbortController();
    await shard.residency.sourceForStreaming().readPage(0, controller.signal, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], controller.signal);
    assert.equal(calls[0][2], 2);
  } finally { runtime.destroy(); }
});

test("successive asset roots can request ordinary-frame growth before the first render binding", async () => {
  const gpu = device(), create = gpu.createBuffer.bind(gpu);
  gpu.createBuffer = descriptor => Object.assign(create(descriptor), { bytes: new Uint8Array(descriptor.size) });
  const plan = selectGeometryProductResidencyProfileV1(gpu.limits, {
    configuredCapacityBytes: MiB, initialBankBytes: 16
  });
  const pool = GeometryProductBytePool.retain(gpu, plan);
  try {
    const first = await pool.reserveActivation([32, 32, 32, 32]);
    let complete = false;
    const pending = pool.reserveActivation([32]).then(leases => { complete = true; return leases; });
    await Promise.resolve();
    assert.equal(complete, false);
    const command = geometryPublicationCommand();
    pool.prepareFrame(command);
    assert.ok(command.copies.length > 0, "the ordinary frame copies the existing bank before activation resumes");
    command.submit();
    const second = await pending;
    for (const lease of [...first, ...second]) pool.release(lease);
  } finally { pool.releaseOwner(); }
});
