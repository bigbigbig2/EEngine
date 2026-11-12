import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { webCookTransferFixture } from "../helpers/web-cook-transfer-fixture.mjs";
import test from "node:test";
import { Signal } from "../../.test-dist/core/Signal.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";

globalThis.GPUBufferUsage ??= Object.freeze({ MAP_READ: 1, COPY_DST: 2 });
globalThis.GPUMapMode ??= Object.freeze({ READ: 1 });

const { GpuGeometryDemandReadbackRingV1 } = await import(
  "../../.test-dist/gpu/GeometryDemandReadbackRing.js"
);
const { GeometryPageStreamingRuntimeV1 } = await import(
  "../../.test-dist/gpu/GeometryPageStreamingRuntime.js"
);
const { packGeometryPageDemandHeaderV1: packDemandHeader, packGeometryPageDemandV1 } = await import(
  "../../.test-dist/gpu/GeometryPageDemandAbiV1.js"
);

function packGeometryPageDemandHeaderV1(header) {
  return packDemandHeader({ usageAttempted: 0, usageCapacity: 0, usageOverflow: 0, ...header });
}

class FakeBuffer {
  constructor(descriptor) {
    this.size = descriptor.size;
    this.usage = descriptor.usage;
    this.bytes = new Uint8Array(this.size);
    this.destroyed = false;
    this.mapped = false;
  }
  async mapAsync() {
    this.mapped = true;
  }
  getMappedRange(offset, size) {
    if (!this.mapped) throw new Error("buffer is not mapped");
    return this.bytes.slice(offset, offset + size).buffer;
  }
  unmap() {
    this.mapped = false;
  }
  destroy() {
    this.destroyed = true;
  }
}

function device() {
  return {
    lost: new Promise(() => {}),
    queue: { onSubmittedWorkDone: async () => {} },
    createBuffer(descriptor) {
      return new FakeBuffer(descriptor);
    }
  };
}

// Match the residency-owned, admission-captured source contract. These tests
// isolate streaming control and use a fake residency rather than GPU pages.
function registerProduct(runtime, source, residency) {
  // Real serialized Geometry/Query4 products replace the retired descriptor-only
  // fixtures. The controlled reader still supplies timing, abort and failure.
  const fixture = webCookTransferFixture(
    source.descriptor.pageRecords.byteLength / 32,
    source.descriptor.revision,
    source.descriptor.productId[0]
  );
  Object.assign(source.descriptor, fixture.descriptor);
  const provider = {
    descriptor: source.descriptor,
    async readPage(pageId, signal) {
      await source.readPage(pageId, signal);
      return {
        productId: fixture.productId,
        revision: source.descriptor.revision,
        pageId,
        decodedHash128: fixture.hashes[pageId].subarray(0, 16),
        decodedPageHash128: fixture.hashes[pageId].subarray(0, 16),
        bytes: fixture.pages[pageId].slice().buffer,
        queryBytes: fixture.descriptor.queryPages[pageId].slice().buffer
      };
    },
    release: () => source.release()
  };
  residency.workChanged ??= new Signal();
  residency.contentChanged ??= new Signal();
  residency.renderDependencyPages ??= () => [];
  residency.stagedUploadBytes ??= 0;
  residency.advanceStreamingTime ??= () => {};
  residency.recordStreamingBid ??= () => {};
  residency.preparePageForUpload ??= page => page;
  residency.sourceForStreaming = () => provider;
  runtime.registerProduct(provider, residency);
}

function command() {
  return {
    gpu_encoder: encoder(),
    observeSubmission(observer) {
      observer.submitted(Promise.resolve());
    },
    onFinished: {
      addOne(callback) {
        callback();
      }
    },
    onAborted: { addOne() {} }
  };
}

function encoder() {
  return {
    copyBufferToBuffer(source, sourceOffset, destination, destinationOffset, size) {
      destination.bytes.set(source.bytes.slice(sourceOffset, sourceOffset + size), destinationOffset);
    }
  };
}

test("shadow content identity observes every resident owner and explicit retirement without demand readback", async () => {
  const makeResidency = (generation) => ({
    contentRevision: 0,
    productGeneration: generation,
    productTableSlot: generation - 1,
    publicationActive: true,
    publicationChanged: new Signal(),
    releaseStagedPages() {},
    stagedPageIds: [],
    descriptor: {
      productId: new Uint8Array(32),
      revision: 0,
      decodedPageBytes: 262144,
      pageRecords: new Uint8Array(64)
    },
    pageLocation: () => ({ flags: 0 }),
    pagePinned: () => false,
    beginRetirePage() {},
    evidence() {
      return {};
    }
  });
  const first = makeResidency(1),
    second = makeResidency(2);
  const runtime = new GeometryPageStreamingRuntimeV1(device(), first, {
    readback: { slotCount: 2, bytesPerSlot: 64 }
  });
  const register = (residency) =>
    registerProduct(
      runtime,
      {
        descriptor: residency.descriptor,
        readPage() {
          throw new Error("Content observation must not read a page");
        },
        release() {}
      },
      residency
    );
  register(first);
  const initial = runtime.contentRevision;
  assert.equal(runtime.contentRevision, initial);
  register(second);
  const appended = runtime.contentRevision;
  assert.ok(appended > initial);
  second.contentRevision++;
  second.contentChanged.emit(); // Residency notifies its committed content mutation.
  const uploaded = runtime.contentRevision;
  assert.ok(uploaded > appended);
  runtime.retirePages([1], second);
  assert.equal(runtime.contentRevision, uploaded, "a request cannot invalidate the committed cut");
  second.contentRevision++;
  second.contentChanged.emit(); // Successful revocation-frame notification.
  const revoked = runtime.contentRevision;
  assert.ok(revoked > uploaded, "revoked cut must invalidate before physical retirement completes");
  assert.equal(runtime.contentRevision, revoked, "slot release does not change already-revoked content");
  assert.equal(runtime.evidence().readback.submitted, 0);
  runtime.destroy();
});

test("resident feedback causes no IO and cannot authorize eviction without a completed frozen snapshot", async () => {
  const events = [];
  const usageHeader = (header) =>
    packGeometryPageDemandHeaderV1({
      attempted: 0,
      capacity: 0,
      overflow: 0,
      frameRevisionLow: header.frameRevisionLow,
      usageAttempted: header.attempted,
      usageCapacity: header.capacity,
      usageOverflow: header.overflow
    });
  const { GeometryPageSchedulerV1 } = await import("../../.test-dist/gpu/GeometryPageScheduler.js");
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 262144,
    maxUploadBytesPerFrame: 262144
  });
  // Exercise feedback/retirement under pressure independently of page decoding.
  scheduler.drainStageBudget = (sink) => {
    sink.stagePage({ pageId: 1 }, { productTableSlot: 0, productGeneration: 1 });
    return 0;
  };
  const makeResidency = (generation) => {
    const used = new Map();
    return {
      publicationActive: true,
      publicationChanged: new Signal(),
      releaseStagedPages() {},
      stagedPageIds: [],
      productGeneration: generation,
      productTableSlot: generation - 1,
      tryStagePage() {
        return false;
      },
      uploadCost() {
        return 262144;
      },
      allocationRequest() {
        return { bytes: 262144, descriptors: 1, topologyWords: 0 };
      },
      descriptor: {
        productId: new Uint8Array(32),
        revision: 0,
        decodedPageBytes: 262144,
        pageRecords: new Uint8Array(64)
      },
      touchPage(page, frame) {
        used.set(page, frame);
      },
      recordDemand() {
        throw new Error("Usage must not be recorded as a miss");
      },
      selectEvictionCandidates(frame, bytes, age) {
        events.push({ generation, frame, bytes });
        return bytes >= 262144 && frame - (used.get(0) ?? -100) >= age ? [0] : [];
      },
      pageLocation() {
        return { flags: 0 };
      },
      residentPagePhysicalBytes() {
        return 262144;
      },
      beginRetirePage(page) {
        events.push(`begin:${generation}:${page}`);
      },
      evidence() {
        return {};
      }
    };
  };
  const first = makeResidency(1),
    second = makeResidency(2),
    third = makeResidency(3);
  const runtime = new GeometryPageStreamingRuntimeV1(device(), first, {
    scheduler,
    readback: { slotCount: 2, bytesPerSlot: 64 }
  });
  for (const residency of [first, second, third]) {
    registerProduct(
      runtime,
      {
        descriptor: residency.descriptor,
        readPage() {
          throw new Error("Resident usage must never read a page");
        },
        release() {}
      },
      residency
    );
  }
  const buffer = new FakeBuffer({ size: 48, usage: 0 });
  buffer.bytes.set(usageHeader({ attempted: 1, capacity: 1, overflow: 0, frameRevisionLow: 10 }));
  buffer.bytes.set(
    packGeometryPageDemandV1({
      productTableSlot: 0,
      productGeneration: 1,
      pageId: 0,
      priority: 0,
      currentViewMissing: false,
      shadow: false,
      predictive: false,
      residentUsage: true
    }),
    32
  );
  runtime.encodeDemandReadback(command(), buffer, 10);
  await runtime.consumeCompleted(100); // completion clock must not age the hot page
  assert.deepEqual(events, [], "raw usage cannot certify that all windows of a View snapshot were consumed");
  assert.equal(scheduler.evidence().requested, 0);
  assert.equal(scheduler.evidence().inFlightBytes, 0);
  assert.equal(scheduler.evidence().verifiedBytes, 0);
  events.length = 0;
  buffer.bytes.set(usageHeader({ attempted: 2, capacity: 1, overflow: 1, frameRevisionLow: 101 }));
  runtime.encodeDemandReadback(command(), buffer, 101);
  await runtime.consumeCompleted(102);
  assert.deepEqual(events, []); // incomplete usage cannot authorize eviction
  // A complete main snapshot cannot override incomplete active-shadow usage.
  buffer.bytes.set(usageHeader({ attempted: 1, capacity: 1, overflow: 0, frameRevisionLow: 103 }));
  runtime.encodeDemandReadback(command(), buffer, 103);
  buffer.bytes.set(usageHeader({ attempted: 2, capacity: 1, overflow: 1, frameRevisionLow: 103 }));
  runtime.encodeShadowDemandReadback(command(), buffer, 103);
  await runtime.consumeCompleted(104);
  assert.deepEqual(events, []);
  // Fill the shadow ring without consuming it. A dropped shadow copy must
  // still prevent the incomplete snapshot from aging pages by a newer main clock.
  for (const frame of [104, 105, 106, 107]) {
    runtime.encodeShadowDemandReadback(command(), buffer, frame);
  }
  buffer.bytes.set(usageHeader({ attempted: 1, capacity: 1, overflow: 0, frameRevisionLow: 107 }));
  runtime.encodeDemandReadback(command(), buffer, 107);
  await runtime.consumeCompleted(108);
  assert.deepEqual(events, []);
  assert.ok(runtime.evidence().shadowReadback.overflow > 0);
  runtime.destroy();
});

test("multi-window usage preserves only completed convergence certificates and misses revoke them", async () => {
  const { GeometryDemandSnapshot } = await import("../../.test-dist/gpu/GeometryDemandSnapshot.js");
  const { SceneRefinement } = await import("../../.test-dist/render/SceneRefinement.js");
  globalThis.GPUBufferUsage = { ...globalThis.GPUBufferUsage, STORAGE: 128, UNIFORM: 64, COPY_SRC: 4 };
  globalThis.GPUShaderStage ??= { COMPUTE: 4 };
  const gpu = device();
  Object.assign(gpu, {
    limits: { maxComputeWorkgroupsPerDimension: 65535 },
    createBindGroupLayout: x => x, createPipelineLayout: x => x,
    createShaderModule: x => x, createBindGroup: x => x,
    createComputePipelineAsync: async x => x
  });
  gpu.queue.writeBuffer = (buffer, offset, data) => buffer.bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset);
  const enc = encoder();
  enc.clearBuffer = b => b.bytes.fill(0);
  enc.beginComputePass = () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} });
  const snapshot = new GeometryDemandSnapshot(gpu, new FakeBuffer({ size: 128 }), new FakeBuffer({ size: 16 }), 4, 1, d => new FakeBuffer(d));
  await snapshot.prepare();
  const runtime = new GeometryPageStreamingRuntimeV1(gpu, { productGeneration: 1 }, { readback: { slotCount: 2, bytesPerSlot: 64 } });
  const state = new SceneRefinement();
  state.begin("fixed-view", "fixed-quality", 0);
  let submitFrame = 0;
  async function window(sourceFrame, remaining, activeMiss = false, extent = 3) {
    const frame = ++submitFrame;
    snapshot.begin(enc);
    snapshot.encode(enc, frame);
    snapshot.output.bytes.set(packGeometryPageDemandHeaderV1({ attempted: 0, capacity: 1, overflow: activeMiss ? 1 : 0, frameRevisionLow: sourceFrame, usageAttempted: 1, usageCapacity: 1, usageOverflow: remaining ? 1 : 0 }));
    new DataView(snapshot.output.bytes.buffer).setUint32(28, extent, true);
    snapshot.output.bytes.set(packGeometryPageDemandV1({ productTableSlot: 0, productGeneration: 1, pageId: 0, priority: 0, currentViewMissing: false, residentUsage: true }), 48);
    runtime.encodeDemandReadback({ ...command(), gpu_encoder: enc }, snapshot.output, frame);
    await runtime.consumeCompleted(frame + 1);
    const r = runtime.refinementState();
    state.completed({ frame, ...r, pendingGeometry: 0, stagedGeometry: 0, limited: false, shadowRequired: false, texturesFull: true, error: null }, frame);
    return r;
  }
  assert.equal((await window(1, true)).mainComplete, false);
  assert.equal((await window(1, true)).mainFrame, -1);
  assert.equal((await window(1, false)).mainFrame, 1);
  assert.equal(state.evidence().phase, "refining");
  assert.equal((await window(4, true)).mainFrame, 1, "partial next observation cannot advance certificate");
  assert.equal(state.evidence().phase, "refining");
  await window(4, true);
  await window(4, false);
  assert.equal(state.evidence().phase, "view-settled");
  assert.equal((await window(7, true)).mainComplete, true);
  assert.equal(state.evidence().phase, "view-settled");
  assert.equal((await window(7, true, true)).mainComplete, false, "active miss revokes immediately");
  assert.equal(state.evidence().phase, "refining");
  await window(7, false, true);
  await window(10, false, false, 1);
  assert.equal(state.evidence().phase, "refining");
  await window(11, false, false, 1);
  assert.equal(state.evidence().phase, "view-settled");
  runtime.updatePressure({ cameraState: "cut" }, 20);
  assert.equal(runtime.refinementState().mainComplete, false);
  runtime.destroy();
});

test("GPU demand ring copies in-frame and maps only after a later completion", async () => {
  const ring = new GpuGeometryDemandReadbackRingV1({
    device: device(),
    slotCount: 2,
    bytesPerSlot: 64
  });
  const source = new FakeBuffer({ size: 48, usage: 0 });
  source.bytes.set([1, 2, 3, 4]);
  assert.equal(ring.encode(encoder(), source, 4), 0);
  ring.commit(0);
  assert.deepEqual(await ring.poll(4), []);
  const results = await ring.poll(5);
  assert.equal(results.length, 1);
  assert.deepEqual([...new Uint8Array(results[0].bytes).slice(0, 4)], [1, 2, 3, 4]);
  ring.release(results[0].slotIndex);
  ring.destroy();
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("bounded work status reports a whole-cut failure even with optional counters disabled", async () => {
  const runtime = new GeometryPageStreamingRuntimeV1(
    device(),
    { evidence: () => ({}) },
    {
      readback: { slotCount: 2, bytesPerSlot: 64 }
    }
  );
  const source = new FakeBuffer({ size: 128, usage: 0 });
  // Whole-cut status is mandatory even with optional counters disabled.
  source.bytes.set(new Uint8Array(new Uint32Array([0, 1, 7]).buffer));
  runtime.encodeWorkStatusReadback(command(), source, 10);
  assert.equal(runtime.evidence().workStatus, undefined);
  await runtime.consumeCompleted(10);
  assert.equal(runtime.evidence().workStatus, undefined);
  await assert.rejects(
    runtime.consumeCompleted(11),
    /Main View geometry frame 10 failed: status=1, generation=7/
  );
  assert.equal(runtime.evidence().workStatus.header.count, 0);
  assert.equal(runtime.evidence().workStatus.header.status, 1);
  assert.match(runtime.evidence().lastError, /failed/);
  runtime.destroy();
});

test("bounded work header copy obeys abort/retry and independent main/shadow frame identities", async () => {
  const runtime = new GeometryPageStreamingRuntimeV1(
    device(),
    { evidence: () => ({}) },
    {
      readback: { slotCount: 2, bytesPerSlot: 64 }
    }
  );
  const source = new FakeBuffer({ size: 128, usage: 0 });
  source.bytes.set(new Uint8Array(new Uint32Array([1, 0, 3]).buffer));
  const aborted = [];
  runtime.encodeWorkStatusReadback(
    {
      gpu_encoder: encoder(),
      observeSubmission(observer) {
        aborted.push(() => observer.aborted(new Error("aborted")));
      },
      onFinished: { addOne() {} },
      onAborted: { addOne: (c) => aborted.push(c) }
    },
    source,
    3
  );
  aborted.forEach((c) => c());
  await runtime.consumeCompleted(4);
  assert.equal(runtime.evidence().workStatus, undefined);
  runtime.encodeWorkStatusReadback(command(), source, 3);
  runtime.encodeWorkStatusReadback(command(), source, 3, true);
  await runtime.consumeCompleted(4);
  assert.equal(runtime.evidence().workStatus.shadow, true);
  assert.equal(runtime.evidence().workStatus.header.count, 1);
  assert.equal(runtime.evidence().lastError, null);
  runtime.destroy();
});

for (const shadow of [false, true]) {
  test(`loss cancels pending ${shadow ? "shadow" : "main"} mapping and queued pumps`, async () => {
    const lost = deferred();
    const started = deferred();
    const mapping = deferred();
    const buffers = [];
    const gpu = {
      lost: lost.promise,
      createBuffer(descriptor) {
        const buffer = new FakeBuffer(descriptor);
        buffer.mapAsync = () => {
          started.resolve();
          return mapping.promise;
        };
        buffers.push(buffer);
        return buffer;
      }
    };
    const residency = { evidence: () => ({}) };
    const runtime = new GeometryPageStreamingRuntimeV1(gpu, residency, {
      readback: { slotCount: 2, bytesPerSlot: 64 }
    });
    const source = new FakeBuffer({ size: 48, usage: 0 });
    if (shadow) runtime.encodeShadowDemandReadback(command(), source, 1);
    else runtime.encodeDemandReadback(command(), source, 1);
    const active = runtime.consumeAfterCompletion(1, Promise.resolve());
    await started.promise;
    const queued = runtime.consumeAfterCompletion(2, Promise.resolve());
    lost.resolve({ reason: "destroyed" });
    await Promise.resolve();
    mapping.reject(new Error("map canceled by device loss"));
    for (const result of await Promise.all([active, queued])) {
      assert.equal(result.cancelled, true);
      assert.equal(result.uploadedBytes, 0);
    }
    assert.equal(runtime.evidence().lastError, null);
    assert.equal(runtime.evidence().readback.inUse, 0);
    if (shadow) assert.equal(runtime.evidence().shadowReadback.inUse, 0);
    assert.ok(buffers.every((buffer) => buffer.destroyed));
    runtime.destroy();
  });
}

test("live-device mapping failures remain observable", async () => {
  const gpu = device();
  gpu.createBuffer = (descriptor) => {
    const buffer = new FakeBuffer(descriptor);
    buffer.mapAsync = async () => {
      throw new Error("real live mapping failure");
    };
    return buffer;
  };
  const runtime = new GeometryPageStreamingRuntimeV1(
    gpu,
    { evidence: () => ({}) },
    {
      readback: { slotCount: 2, bytesPerSlot: 64 }
    }
  );
  runtime.encodeDemandReadback(command(), new FakeBuffer({ size: 48, usage: 0 }), 1);
  await assert.rejects(runtime.consumeAfterCompletion(1, Promise.resolve()), (error) => {
    assert.match(error.message, /Geometry demand mapping failed/);
    assert.match(error.errors[0].message, /real live mapping failure/);
    return true;
  });
  assert.match(runtime.evidence().lastError, /mapping failed/);
  runtime.destroy();
});

for (const [shadow, rangeInvalidated] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true]
]) {
  test(`${rangeInvalidated ? "mapped range invalidation" : "map abort"} before loss notification cancels ${shadow ? "shadow" : "main"} pump`, async () => {
    const lost = deferred();
    const started = deferred();
    const mapping = deferred();
    const buffers = [];
    const gpu = {
      lost: lost.promise,
      queue: { onSubmittedWorkDone: async () => {} },
      createBuffer(descriptor) {
        const buffer = new FakeBuffer(descriptor);
        buffer.mapAsync = () => {
          started.resolve();
          return mapping.promise;
        };
        if (rangeInvalidated) {
          buffer.getMappedRange = () => {
            throw new DOMException("Lost mapped range", "OperationError");
          };
        }
        buffers.push(buffer);
        return buffer;
      }
    };
    const runtime = new GeometryPageStreamingRuntimeV1(
      gpu,
      { evidence: () => ({}) },
      {
        readback: { slotCount: 2, bytesPerSlot: 64 }
      }
    );
    const source = new FakeBuffer({ size: 48, usage: 0 });
    if (shadow) runtime.encodeShadowDemandReadback(command(), source, 1);
    else runtime.encodeDemandReadback(command(), source, 1);
    const active = runtime.consumeAfterCompletion(1, Promise.resolve());
    await started.promise;
    if (rangeInvalidated) mapping.resolve();
    else mapping.reject(new DOMException("Buffer unmapped before mapping resolved", "AbortError"));
    // Real Chrome delivers this cancellation before the device-loss task.
    await new Promise((resolve) => setTimeout(resolve, 0));
    lost.resolve({ reason: "destroyed" });
    assert.equal((await active).cancelled, true);
    assert.equal(runtime.evidence().lastError, null);
    assert.equal(runtime.evidence().readback.inUse, 0);
    if (shadow) assert.equal(runtime.evidence().shadowReadback.inUse, 0);
    assert.ok(buffers.every((buffer) => buffer.destroyed));
    runtime.destroy();
  });
}

test("live-device AbortError is not classified as loss", async () => {
  const gpu = device();
  gpu.queue = { onSubmittedWorkDone: async () => {} };
  gpu.createBuffer = (descriptor) => {
    const buffer = new FakeBuffer(descriptor);
    buffer.mapAsync = async () => {
      throw new DOMException("live map abort", "AbortError");
    };
    return buffer;
  };
  const runtime = new GeometryPageStreamingRuntimeV1(
    gpu,
    { evidence: () => ({}) },
    {
      readback: { slotCount: 2, bytesPerSlot: 64 }
    }
  );
  runtime.encodeDemandReadback(command(), new FakeBuffer({ size: 48, usage: 0 }), 1);
  await assert.rejects(runtime.consumeAfterCompletion(1, Promise.resolve()), (error) => {
    assert.match(error.message, /Geometry demand mapping failed/);
    assert.equal(error.errors[0].name, "AbortError");
    return true;
  });
  assert.match(runtime.evidence().lastError, /mapping failed/);
  runtime.destroy();
});

test("destroyed runtime cancels rejected completion; live rejection remains an error", async () => {
  const runtime = new GeometryPageStreamingRuntimeV1(device(), { evidence: () => ({}) });
  await assert.rejects(
    runtime.consumeAfterCompletion(1, Promise.reject(new Error("live fence"))),
    /live fence/
  );
  const completion = deferred();
  const pump = runtime.consumeAfterCompletion(2, completion.promise);
  runtime.destroy();
  completion.reject(new Error("lost fence"));
  assert.equal((await pump).cancelled, true);
});

test("a retired later context is not polled after an earlier context yields", async () => {
  const started = deferred(),
    mapping = deferred();
  const gpu = device();
  const create = gpu.createBuffer;
  let blocked = false;
  gpu.createBuffer = (descriptor) => {
    const buffer = create(descriptor);
    buffer.mapAsync = async () => {
      if (!blocked) {
        blocked = true;
        started.resolve();
        await mapping.promise;
      }
      buffer.mapped = true;
    };
    return buffer;
  };
  const runtime = new GeometryPageStreamingRuntimeV1(gpu, { evidence: () => ({}) });
  const first = {},
    second = {};
  try {
    const status = new FakeBuffer({ size: VIEW_GEOMETRY_CONTROL_BYTES, usage: 0 });
    new DataView(status.bytes.buffer).setUint32(8, 1, true);
    runtime.encodeWorkStatusReadback(command(), status, 1, false, first);
    runtime.encodeWorkStatusReadback(command(), status, 1, false, second);
    const poll = runtime.consumeCompleted(2);
    await started.promise;
    runtime.releaseDemandContext(second);
    mapping.resolve();
    const result = await poll;
    assert.equal(result.malformedReadbacks, 0);
    assert.equal(runtime.evidence().lastError, null);
    assert.equal(runtime.evidence().feedbackMemory.activeContexts, 1);
  } finally {
    mapping.resolve();
    runtime.destroy();
  }
});

test("streaming runtime consumes delayed demand and uploads through residency", async () => {
  const page = new Uint8Array(262144).fill(7);
  const hash = createHash("sha256").update(page).digest();
  const productId = new Uint8Array(32).fill(2);
  const pageRecords = new Uint8Array(32);
  pageRecords.set(hash.subarray(0, 16));
  new DataView(pageRecords.buffer).setUint32(20, 1, true);
  const descriptor = { pageRecords, decodedPageBytes: page.byteLength, productId, revision: 0 };
  const source = {
    descriptor,
    async readPage(pageId) {
      return {
        productId: productId.slice(),
        revision: 0,
        pageId,
        decodedHash128: hash.subarray(0, 16),
        decodedPageHash128: hash.subarray(0, 16),
        bytes: page.slice().buffer
      };
    },
    release() {}
  };
  const uploaded = [];
  const residency = {
    pageLocation() { return undefined; },
    queryPageReady() { return false; },
    publicationActive: true,
    publicationChanged: new Signal(),
    releaseStagedPages() {},
    stagedPageIds: [],
    productGeneration: 9,
    productTableSlot: 3,
    descriptor,
    uploadCost(value) {
      return value.bytes.byteLength;
    },
    recordDemand() {},
    tryStagePage(value) {
      uploaded.push(value);
    },
    evidence() {
      return { productGeneration: 9, residentPages: uploaded.length };
    }
  };
  const runtime = new GeometryPageStreamingRuntimeV1(device(), residency, {
    schedulerOptions: { maxConcurrentReads: 1, maxInFlightBytes: 262144 },
    readback: { slotCount: 2, bytesPerSlot: 64 }
  });
  registerProduct(runtime, source, residency);
  const demand = new Uint8Array(64);
  demand.set(packGeometryPageDemandHeaderV1({ attempted: 1, capacity: 1, overflow: 0, frameRevisionLow: 4 }));
  demand.set(
    packGeometryPageDemandV1({
      productTableSlot: 3,
      productGeneration: 9,
      pageId: 0,
      priority: 10,
      currentViewMissing: true,
      shadow: false,
      predictive: false
    }),
    32
  );
  const gpuDemand = new FakeBuffer({ size: 64, usage: 0 });
  gpuDemand.bytes.set(demand);
  runtime.encodeDemandReadback(command(), gpuDemand, 10);
  const first = await runtime.consumeCompleted(10);
  assert.equal(first.mappedSlots, 0);
  const second = await runtime.consumeCompleted(11);
  assert.equal(second.mappedSlots, 1);
  await runtime.scheduler.drainReads();
  await runtime.consumeCompleted(12);
  assert.equal(uploaded.length, 1);
  assert.equal(runtime.evidence().scheduler.staged, 1);
  assert.equal(runtime.evidence().scheduler.resident, 0, "staging alone must not publish a mapping");
  runtime.destroy();
});

test("one streaming runtime routes Product-local pages to multiple shard residencies", async () => {
  const makeProduct = (fill, slot, generation) => {
    const page = new Uint8Array(262144).fill(fill);
    const hash = createHash("sha256").update(page).digest();
    const productId = new Uint8Array(32).fill(fill);
    const pageRecords = new Uint8Array(32);
    pageRecords.set(hash.subarray(0, 16));
    new DataView(pageRecords.buffer).setUint32(20, 1, true);
    const descriptor = { pageRecords, decodedPageBytes: page.byteLength, productId, revision: 0 };
    const source = {
      descriptor,
      async readPage(pageId) {
        return {
          productId: productId.slice(),
          revision: 0,
          pageId,
          decodedHash128: hash.subarray(0, 16),
          decodedPageHash128: hash.subarray(0, 16),
          bytes: page.slice().buffer
        };
      },
      release() {}
    };
    const uploaded = [];
    const residency = {
      pageLocation() { return undefined; },
      queryPageReady() { return false; },
      publicationActive: true,
      publicationChanged: new Signal(),
      releaseStagedPages() {},
      stagedPageIds: [],
      productGeneration: generation,
      productTableSlot: slot,
      descriptor,
      uploadCost(value) {
        return value.bytes.byteLength;
      },
      recordDemand() {},
      tryStagePage(value) {
        uploaded.push(value);
      },
      recordDemand() {},
      evidence() {
        return { productGeneration: generation, residentPages: uploaded.length };
      }
    };
    return { source, residency, uploaded };
  };
  const first = makeProduct(5, 3, 9);
  const second = makeProduct(5, 4, 10); // same revision, separate slot/generation
  const runtime = new GeometryPageStreamingRuntimeV1(device(), first.residency, {
    schedulerOptions: { maxConcurrentReads: 2, maxInFlightBytes: 2 * 262144 },
    readback: { slotCount: 2, bytesPerSlot: 64 }
  });
  registerProduct(runtime, first.source, first.residency);
  registerProduct(runtime, second.source, second.residency);
  const demand = new Uint8Array(64);
  demand.set(packGeometryPageDemandHeaderV1({ attempted: 2, capacity: 2, overflow: 0, frameRevisionLow: 4 }));
  demand.set(
    packGeometryPageDemandV1({
      productTableSlot: 3,
      productGeneration: 9,
      pageId: 0,
      priority: 10,
      currentViewMissing: true,
      shadow: false,
      predictive: false
    }),
    32
  );
  demand.set(
    packGeometryPageDemandV1({
      productTableSlot: 4,
      productGeneration: 10,
      pageId: 0,
      priority: 9,
      currentViewMissing: true,
      shadow: false,
      predictive: false
    }),
    48
  );
  const gpuDemand = new FakeBuffer({ size: 64, usage: 0 });
  gpuDemand.bytes.set(demand);
  runtime.encodeDemandReadback(command(), gpuDemand, 20);
  await runtime.consumeCompleted(20);
  await runtime.consumeCompleted(21);
  await runtime.scheduler.drainReads();
  await runtime.consumeCompleted(22);
  assert.equal(first.uploaded.length, 1);
  assert.equal(second.uploaded.length, 1);
  assert.equal(runtime.evidence().scheduler.staged, 2);
  assert.equal(runtime.evidence().scheduler.resident, 0, "staged shard pages stay unpublished");
  runtime.destroy();
});

test("streaming runtime only requests retirement before frame publication", async () => {
  const descriptor = {
    pageRecords: new Uint8Array(160),
    decodedPageBytes: 262144,
    productId: new Uint8Array(32).fill(4),
    revision: 0
  };
  const page = {
    productId: descriptor.productId.slice(),
    revision: 0,
    pageId: 4,
    decodedHash128: new Uint8Array(16),
    decodedPageHash128: new Uint8Array(16),
    bytes: new ArrayBuffer(262144)
  };
  const source = {
    descriptor,
    async readPage() {
      return page;
    },
    release() {}
  };
  const events = [];
  const residency = {
    publicationActive: true,
    publicationChanged: new Signal(),
    releaseStagedPages() {},
    stagedPageIds: [],
    productGeneration: 12,
    productTableSlot: 1,
    descriptor,
    stagePage() {},
    pageLocation(pageId) {
      return pageId === 4 ? { flags: 1 } : undefined;
    },
    pagePinned: () => false,
    beginRetirePage(pageId) {
      events.push(`begin:${pageId}`);
    },
    selectEvictionCandidates() {
      return [];
    },
    evidence() {
      return { productGeneration: 12, residentPages: 0 };
    }
  };
  const runtime = new GeometryPageStreamingRuntimeV1(device(), residency, {
    schedulerOptions: { maxConcurrentReads: 1, maxInFlightBytes: 262144 },
    readback: { slotCount: 2, bytesPerSlot: 64 }
  });
  registerProduct(runtime, source, residency);
  let settled = false;
  const completion = new Promise((resolve) =>
    setTimeout(() => {
      settled = true;
      resolve();
    }, 0)
  );
  runtime.retirePages([4]);
  assert.deepEqual(events, ["begin:4"]);
  await completion;
  assert.equal(settled, true);
  assert.deepEqual(events, ["begin:4"], "a caller fence cannot complete an unencoded retirement");
  runtime.destroy();
});

test("runtime destruction unregisters the Product and aborts pending page reads", async () => {
  const page = new Uint8Array(262144).fill(3);
  const hash = createHash("sha256").update(page).digest();
  const descriptor = {
    pageRecords: new Uint8Array(32),
    decodedPageBytes: page.byteLength,
    productId: new Uint8Array(32).fill(8),
    revision: 0
  };
  descriptor.pageRecords.set(hash.subarray(0, 16));
  new DataView(descriptor.pageRecords.buffer).setUint32(20, 1, true);
  let aborted = false;
  let resolveRead;
  const source = {
    descriptor,
    readPage(_pageId, signal) {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolveRead?.();
        },
        { once: true }
      );
      return new Promise((resolve) => {
        resolveRead = () =>
          resolve({
            productId: descriptor.productId.slice(),
            revision: 0,
            pageId: 0,
            decodedHash128: hash.subarray(0, 16),
            decodedPageHash128: hash.subarray(0, 16),
            bytes: page.slice().buffer
          });
      });
    },
    release() {}
  };
  const scheduler = new (
    await import("../../.test-dist/gpu/GeometryPageScheduler.js")
  ).GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: page.byteLength
  });
  const residency = {
    publicationActive: true,
    publicationChanged: new Signal(),
    releaseStagedPages() {},
    stagedPageIds: [],
    productGeneration: 21,
    productTableSlot: 5,
    descriptor,
    stagePage() {},
    evidence() {
      return { productGeneration: 21, residentPages: 0 };
    }
  };
  const runtime = new GeometryPageStreamingRuntimeV1(device(), residency, {
    scheduler,
    readback: { slotCount: 2, bytesPerSlot: 64 }
  });
  registerProduct(runtime, source, residency);
  scheduler.ingestDemands([
    {
      productTableSlot: 5,
      productGeneration: 21,
      pageId: 0,
      priority: 10,
      currentViewMissing: true,
      shadow: false,
      predictive: false
    }
  ]);
  assert.equal(scheduler.state(21, 0), "producing-or-reading");
  runtime.destroy();
  assert.equal(aborted, true);
  assert.equal(scheduler.state(21, 0), "absent");
  assert.equal(scheduler.evidence().cancelled, 1);
  await scheduler.drainReads();
});

test("canonical residency feedback preserves raw multiplicity, order and full generation/slot rejection", async () => {
  const { GeometryPageStreamingRuntimeV1 } = await import(
    "../../.test-dist/gpu/GeometryPageStreamingRuntime.js"
  );
  const abi = await import("../../.test-dist/gpu/GeometryPageDemandAbiV1.js");
  const { GeometryPageSchedulerV1 } = await import("../../.test-dist/gpu/GeometryPageScheduler.js");
  const events = [];
  const residency = {
    productGeneration: 0x80000001,
    productTableSlot: 0xfffffffe,
    publicationActive: true,
    publicationChanged: new Signal(),
    releaseStagedPages() {},
    stagedPageIds: [],
    descriptor: {
      productId: new Uint8Array(32),
      revision: 0,
      decodedPageBytes: 16,
      pageRecords: new Uint8Array(64)
    },
    touchPage: (page, frame) => events.push(["touch", page, frame]),
    recordDemand: (page, frame, missing, predictive) =>
      events.push(["demand", page, frame, missing, predictive]),
    evidence: () => ({})
  };
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 8192 });
  const runtime = new GeometryPageStreamingRuntimeV1(device(), residency, { scheduler });
  registerProduct(
    runtime,
    {
      descriptor: residency.descriptor,
      readPage: () => new Promise(() => {}),
      release() {}
    },
    residency
  );
  const record = {
    productGeneration: residency.productGeneration,
    productTableSlot: residency.productTableSlot,
    pageId: 0,
    priority: 2,
    currentViewMissing: false,
    shadow: false,
    predictive: false
  };
  const rawRecords = [
    { ...record, residentUsage: true },
    { ...record, shadow: true },
    { ...record, predictive: true },
    { ...record, residentUsage: true },
    { ...record, productGeneration: 1 },
    { ...record, productTableSlot: 1 },
    { ...record, pageId: 5 }
  ];
  const records = [
    ...rawRecords.filter((record) => !record.residentUsage),
    ...rawRecords.filter((record) => record.residentUsage)
  ];
  const misses = records.filter((record) => !record.residentUsage).length;
  const bytes = new Uint8Array(32 + records.length * 16);
  bytes.set(
    packGeometryPageDemandHeaderV1({
      attempted: misses,
      capacity: misses,
      usageAttempted: records.length - misses,
      usageCapacity: records.length - misses,
      usageOverflow: 0,
      overflow: 0,
      frameRevisionLow: 12
    })
  );
  records.forEach((d, i) => bytes.set(abi.packGeometryPageDemandV1(d), 32 + i * 16));
  const expected = [];
  for (let i = 0; i < records.length; i++) {
    const d = abi.unpackGeometryPageDemandV1(bytes, 32 + i * 16);
    if (
      d.productGeneration !== residency.productGeneration ||
      d.productTableSlot !== residency.productTableSlot ||
      d.pageId >= 2
    )
      continue;
    expected.push(
      d.residentUsage
        ? ["touch", d.pageId, 12]
        : ["demand", d.pageId, 12, d.currentViewMissing || d.shadow, d.predictive]
    );
  }
  const batch = scheduler.ingestDemandReadback(bytes);
  assert.equal(runtime.recordResidencyFeedback(batch, 12), true);
  assert.deepEqual(events, expected);
  events.length = 0;
  residency.publicationActive = false;
  runtime.recordResidencyFeedback(batch, 12);
  assert.deepEqual(events, []);
  runtime.destroy();
});
