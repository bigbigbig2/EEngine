import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import {
  writeTriangleProductPage,
  TRIANGLE_PRODUCT_PAYLOAD_BYTES,
  triangleProductFixture
} from "../helpers/geometry-product-fixture.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

globalThis.GPUBufferUsage ??= Object.freeze({ COPY_DST: 8, STORAGE: 128 });
const { GeometryProductAdmission, GeometryProductAdmissionController } = await import(
  "../oracle/reference/retired-GeometryProductAdmission.mjs"
);
const { geometryProductGpuBudgetEvidence, reserveGeometryProductGpuBytes } = await import(
  "../../.test-dist/gpu/GeometryProductGpuBudget.js"
);
const { GeometryPageSchedulerV1 } = await import("../../.test-dist/gpu/GeometryPageScheduler.js");
const { resolveGeometryProductAssetFromHeapV1, unpackGeometryProductMetadataHeapHeaderV1 } = await import(
  "../../.test-dist/gpu/GeometryProductGpuAbiV1.js"
);

function makeFixture() {
  return triangleProductFixture();
}

test("GeometryProductAdmission exposes explicit activation states and rollback", async () => {
  const { descriptor, page } = makeFixture();
  const buffers = [],
    writes = [];
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      const b = {
        d,
        destroy() {
          this.destroyed = true;
        }
      };
      buffers.push(b);
      return b;
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        writes.push({
          buffer,
          offset,
          bytes: new Uint8Array(
            data.buffer ?? data,
            data.byteOffset ?? 0,
            data.byteLength ?? data.byteLength
          ).slice()
        });
      }
    }
  };
  let released = false;
  const source = {
    descriptor,
    async readPage(pageId) {
      return {
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: descriptor.pageRecords.slice(0, 16),
        decodedPageHash128: new Uint8Array(createHash("sha256").update(page).digest().subarray(0, 16)),
        bytes: page.slice().buffer,
        queryBytes: descriptor.queryPages[0].slice().buffer
      };
    },
    release() {
      released = true;
    }
  };
  const admission = new GeometryProductAdmission(device);
  const transaction = admission.offer(source);
  assert.equal(transaction.state, "offered");
  await transaction.activate();
  assert.equal(transaction.state, "active");
  assert.equal(admission.evidence().active, 1);
  const productWrites = writes.filter(
    (write) => write.buffer === transaction.residency.bindings().productTable && write.bytes.byteLength === 64
  );
  assert.deepEqual(
    productWrites.map((write) => new DataView(write.bytes.buffer).getUint32(4, true)),
    [1]
  );
  transaction.beginRetire();
  transaction.retire();
  assert.equal(transaction.state, "retired");
  assert.equal(admission.evidence().active, 0);
  assert.equal(released, true);
  assert.ok(buffers.every((buffer) => buffer.destroyed));
});

test("non-zero ProductTableSlot addresses the matching sparse table record", async () => {
  const { descriptor, page } = makeFixture();
  const writes = [];
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      return { d, destroy() {} };
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        writes.push({
          buffer,
          offset,
          bytes: new Uint8Array(
            data.buffer ?? data,
            data.byteOffset ?? 0,
            data.byteLength ?? data.byteLength
          ).slice()
        });
      }
    }
  };
  const source = () => ({
    descriptor,
    async readPage(pageId) {
      return {
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: descriptor.pageRecords.slice(0, 16),
        decodedPageHash128: new Uint8Array(createHash("sha256").update(page).digest().subarray(0, 16)),
        bytes: page.slice().buffer,
        queryBytes: descriptor.queryPages[0].slice().buffer
      };
    },
    release() {}
  });
  const admission = new GeometryProductAdmission(device);
  admission.offer(source()).cancel();
  const transaction = admission.offer(source());
  await transaction.activate();
  assert.equal(transaction.productTableSlot, 1);
  const bindings = transaction.residency.bindings();
  assert.equal(bindings.productTableByteOffset, 128);
  const heap = new Uint8Array(bindings.metadataByteLength);
  for (const write of writes.filter((candidate) => candidate.buffer === bindings.metadata))
    heap.set(write.bytes, write.offset);
  const header = unpackGeometryProductMetadataHeapHeaderV1(heap);
  assert.equal(header.productCount, 2);
  assert.equal(header.productCapacity, 2);
  assert.equal(new DataView(heap.buffer).getUint32(64, true), 0);
  assert.deepEqual(
    resolveGeometryProductAssetFromHeapV1(heap, 0, transaction.generation)?.productTableSlot,
    1
  );
  transaction.beginRetire();
  transaction.retire();
});

test("activation page failure rolls back GPU ownership and releases Provider exactly once", async () => {
  const { descriptor } = makeFixture();
  const buffers = [];
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      const buffer = {
        d,
        destroy() {
          this.destroyed = true;
        }
      };
      buffers.push(buffer);
      return buffer;
    },
    queue: { writeBuffer() {} }
  };
  let releaseCount = 0;
  const transaction = new GeometryProductAdmission(device).offer({
    descriptor,
    async readPage() {
      throw new Error("source failed");
    },
    release() {
      releaseCount++;
    }
  });
  await assert.rejects(transaction.activate(), /source failed/);
  assert.equal(transaction.state, "failed");
  assert.equal(releaseCount, 1);
  assert.ok(buffers.every((buffer) => buffer.destroyed));
});

test("cancel during asynchronous activation prevents late Product publication", async () => {
  const { descriptor, page } = makeFixture();
  const writes = [];
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      return {
        d,
        destroy() {
          this.destroyed = true;
        }
      };
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        writes.push({
          buffer,
          offset,
          bytes: new Uint8Array(
            data.buffer ?? data,
            data.byteOffset ?? 0,
            data.byteLength ?? data.byteLength
          ).slice()
        });
      }
    }
  };
  let finishRead;
  const readPending = new Promise((resolve) => {
    finishRead = resolve;
  });
  let releaseCount = 0;
  let receivedSignal;
  let signalReadStarted;
  const readStarted = new Promise((resolve) => {
    signalReadStarted = resolve;
  });
  const admission = new GeometryProductAdmission(device);
  const transaction = admission.offer({
    descriptor,
    async readPage(pageId, signal) {
      receivedSignal = signal;
      signalReadStarted();
      await readPending;
      return {
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: descriptor.pageRecords.slice(0, 16),
        decodedPageHash128: new Uint8Array(createHash("sha256").update(page).digest().subarray(0, 16)),
        bytes: page.slice().buffer,
        queryBytes: descriptor.queryPages[0].slice().buffer
      };
    },
    release() {
      releaseCount++;
    }
  });
  const activation = transaction.activate();
  await Promise.race([
    readStarted,
    activation.then(() => assert.fail("Activation completed without starting its page read"))
  ]);
  assert.ok(receivedSignal);
  transaction.cancel();
  finishRead();
  await assert.rejects(activation, /cancelled/);
  assert.equal(receivedSignal.aborted, true);
  assert.equal(transaction.state, "cancelled");
  assert.equal(admission.evidence().active, 0);
  assert.equal(admission.evidence().cancelled, 1);
  assert.equal(releaseCount, 1);
  assert.equal(
    writes.filter(
      (write) => write.bytes.byteLength === 64 && new DataView(write.bytes.buffer).getUint32(4, true) === 1
    ).length,
    0
  );
});

function fakeDevice() {
  const writes = [];
  return {
    writes,
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      return { d, destroy() {} };
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        writes.push({
          buffer,
          offset,
          bytes: new Uint8Array(
            data.buffer ?? data,
            data.byteOffset ?? 0,
            data.byteLength ?? data.byteLength
          ).slice()
        });
      }
    }
  };
}

function sourceFor(descriptor, page, { fail = false } = {}) {
  attachTriangleQuerySection(descriptor, page);
  let released = 0;
  return {
    descriptor,
    async readPage(pageId, signal) {
      if (fail) throw new Error("richer revision failed");
      if (signal?.aborted) throw signal.reason;
      return {
        productId: descriptor.productId.slice(),
        revision: descriptor.revision,
        pageId,
        decodedHash128: descriptor.pageRecords.slice(0, 16),
        decodedPageHash128: new Uint8Array(createHash("sha256").update(page).digest().subarray(0, 16)),
        bytes: page.slice().buffer,
        queryBytes: descriptor.queryPages[0].slice().buffer
      };
    },
    release() {
      released++;
    },
    get released() {
      return released;
    }
  };
}

test("admission controller activates Web-style provider revisions at the shared GPU boundary", async () => {
  const first = makeFixture(),
    device = fakeDevice(),
    source = sourceFor(first.descriptor, first.page);
  async function* provider() {
    yield source;
  }
  const controller = new GeometryProductAdmissionController(device);
  await controller.consume({ revisions: provider });
  assert.equal(controller.evidence().state, "complete");
  assert.equal(controller.evidence().activated, 1);
  assert.equal(controller.active?.state, "active");
  assert.equal(controller.active?.residency.pageLocation(0)?.flags & 1, 1);
  controller.retireActive();
  assert.equal(source.released, 0);
  controller.retireReplaced();
  assert.equal(source.released, 1);
});

test("failed richer revision leaves the previous active revision published", async () => {
  const first = makeFixture(),
    richer = makeFixture();
  richer.descriptor = {
    ...richer.descriptor,
    productId: first.descriptor.productId.slice(),
    revision: 1,
    replaces: { productId: first.descriptor.productId.slice(), revision: first.descriptor.revision }
  };
  const device = fakeDevice(),
    oldSource = sourceFor(first.descriptor, first.page),
    failedSource = sourceFor(richer.descriptor, richer.page, { fail: true });
  async function* provider() {
    yield oldSource;
    yield failedSource;
  }
  const controller = new GeometryProductAdmissionController(device);
  await controller.consume({ revisions: provider });
  assert.equal(controller.evidence().activated, 1);
  assert.equal(controller.evidence().rejected, 1);
  assert.equal(controller.active?.descriptor.revision, 0);
  controller.retireActive();
  assert.equal(oldSource.released, 0);
  controller.retireReplaced();
  assert.equal(oldSource.released, 1);
  assert.equal(failedSource.released, 1);
});

test("successful replacement switches active generation before retiring the old one", async () => {
  const first = makeFixture(),
    richer = makeFixture();
  richer.descriptor = {
    ...richer.descriptor,
    productId: first.descriptor.productId.slice(),
    revision: 1,
    replaces: { productId: first.descriptor.productId.slice(), revision: first.descriptor.revision }
  };
  const device = fakeDevice(),
    oldSource = sourceFor(first.descriptor, first.page),
    nextSource = sourceFor(richer.descriptor, richer.page);
  async function* provider() {
    yield oldSource;
    yield nextSource;
  }
  const controller = new GeometryProductAdmissionController(device);
  await controller.consume({ revisions: provider });
  assert.equal(controller.evidence().activated, 2);
  assert.equal(controller.evidence().replacements, 1);
  assert.equal(controller.evidence().retiring, 1);
  assert.equal(controller.active?.descriptor.revision, 1);
  assert.equal(oldSource.released, 0);
  controller.retireReplaced();
  assert.equal(oldSource.released, 1);
  controller.retireActive();
  controller.retireReplaced();
  assert.equal(nextSource.released, 1);
});

test("scheduler registration can borrow an active Product source without releasing Residency ownership", async () => {
  const value = makeFixture(),
    device = fakeDevice(),
    source = sourceFor(value.descriptor, value.page);
  async function* provider() {
    yield source;
  }
  const controller = new GeometryProductAdmissionController(device);
  await controller.consume({ revisions: provider });
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 262144 });
  controller.registerActiveProduct(scheduler);
  scheduler.unregisterProduct(controller.active.generation);
  assert.equal(source.released, 0);
  controller.retireActive();
  controller.retireReplaced();
  assert.equal(source.released, 1);
});

test("controller cancellation aborts the in-flight activation and releases its source", async () => {
  const fixture = makeFixture(),
    device = fakeDevice();
  let releaseCount = 0,
    resolveRead,
    markStarted;
  const pending = new Promise((resolve) => {
    resolveRead = resolve;
  });
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const source = {
    descriptor: fixture.descriptor,
    async readPage(pageId, signal) {
      markStarted();
      await pending;
      if (signal?.aborted) throw signal.reason;
      return {
        productId: fixture.descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: fixture.descriptor.pageRecords.slice(0, 16),
        decodedPageHash128: new Uint8Array(
          createHash("sha256").update(fixture.page).digest().subarray(0, 16)
        ),
        bytes: fixture.page.slice().buffer,
        queryBytes: fixture.descriptor.queryPages[0].slice().buffer
      };
    },
    release() {
      releaseCount++;
    }
  };
  async function* provider() {
    yield source;
  }
  const controller = new GeometryProductAdmissionController(device),
    consuming = controller.consume({ revisions: provider });
  await started;
  controller.cancel();
  resolveRead();
  await consuming;
  assert.equal(controller.evidence().state, "cancelled");
  assert.equal(controller.evidence().activated, 0);
  assert.equal(releaseCount, 1);
});

test("active Product recovery rebuilds GPU residency without releasing the CPU source", async () => {
  const fixture = makeFixture(),
    deviceA = fakeDevice(),
    deviceB = fakeDevice();
  let reads = 0;
  const source = {
    descriptor: fixture.descriptor,
    async readPage(pageId) {
      reads++;
      return {
        productId: fixture.descriptor.productId.slice(),
        revision: 0,
        pageId,
        decodedHash128: fixture.descriptor.pageRecords.slice(0, 16),
        decodedPageHash128: new Uint8Array(
          createHash("sha256").update(fixture.page).digest().subarray(0, 16)
        ),
        bytes: fixture.page.slice().buffer,
        queryBytes: fixture.descriptor.queryPages[0].slice().buffer
      };
    },
    release() {
      this.released = (this.released ?? 0) + 1;
    }
  };
  async function* provider() {
    yield source;
  }
  const controller = new GeometryProductAdmissionController(deviceA);
  await controller.consume({ revisions: provider });
  const generation = controller.active.generation;
  await controller.recoverDevice(deviceB);
  assert.equal(controller.active.generation, generation);
  assert.equal(reads, 2);
  assert.equal(source.released ?? 0, 0);
  assert.equal(controller.active.residency.device, deviceB);
  controller.retireActive();
  controller.retireReplaced();
  assert.equal(source.released, 1);
});

test("Product recovery disposes superseded GPU revisions before rebuilding the active one", async () => {
  const first = makeFixture(),
    richer = makeFixture();
  richer.descriptor = {
    ...richer.descriptor,
    productId: first.descriptor.productId.slice(),
    revision: 1,
    replaces: { productId: first.descriptor.productId.slice(), revision: 0 }
  };
  const oldSource = sourceFor(first.descriptor, first.page),
    nextSource = sourceFor(richer.descriptor, richer.page);
  async function* provider() {
    yield oldSource;
    yield nextSource;
  }
  const controller = new GeometryProductAdmissionController(fakeDevice());
  await controller.consume({ revisions: provider });
  await controller.recoverDevice(fakeDevice());
  assert.equal(oldSource.released, 1);
  assert.equal(nextSource.released, 0);
  controller.retireActive();
  controller.retireReplaced();
  assert.equal(nextSource.released, 1);
});

test("candidate mapping/submit failure after cut fill preserves the old active generation", async () => {
  for (const failure of ["mapping failed", "submit failed"]) {
    const first = makeFixture(),
      richer = makeFixture();
    richer.descriptor = {
      ...richer.descriptor,
      productId: first.descriptor.productId.slice(),
      revision: 1,
      replaces: { productId: first.descriptor.productId.slice(), revision: 0 }
    };
    const oldSource = sourceFor(first.descriptor, first.page),
      nextSource = sourceFor(richer.descriptor, richer.page);
    let cutWasReady = false;
    const controller = new GeometryProductAdmissionController(fakeDevice(), async (candidate, previous) => {
      if (!previous) return;
      cutWasReady =
        candidate.state === "ready-to-activate" && candidate.residency.pageLocation(0) !== undefined;
      assert.equal(controller.active?.generation, previous.generation);
      throw new Error(failure);
    });
    async function* provider() {
      yield oldSource;
      yield nextSource;
    }
    await assert.rejects(controller.consume({ revisions: provider }), new RegExp(failure));
    assert.equal(cutWasReady, true);
    assert.equal(controller.active?.descriptor.revision, 0);
    assert.equal(controller.evidence().replacements, 0);
    assert.equal(nextSource.released, 1);
    assert.equal(oldSource.released, 0);
    controller.retireActive();
    controller.retireReplaced();
    assert.equal(oldSource.released, 1);
  }
});

test("concurrent candidate cancellation cannot publish or release the old Product", async () => {
  const first = makeFixture(),
    richer = makeFixture();
  richer.descriptor = {
    ...richer.descriptor,
    productId: first.descriptor.productId.slice(),
    revision: 1,
    replaces: { productId: first.descriptor.productId.slice(), revision: 0 }
  };
  const oldSource = sourceFor(first.descriptor, first.page),
    nextSource = sourceFor(richer.descriptor, richer.page);
  let enterPublish, finishPublish;
  const entered = new Promise((resolve) => {
    enterPublish = resolve;
  });
  const pending = new Promise((resolve) => {
    finishPublish = resolve;
  });
  const controller = new GeometryProductAdmissionController(fakeDevice(), async (_candidate, previous) => {
    if (previous) {
      enterPublish();
      await pending;
    }
  });
  async function* provider() {
    yield oldSource;
    yield nextSource;
  }
  const consuming = controller.consume({ revisions: provider });
  await entered;
  controller.cancel();
  finishPublish();
  await assert.rejects(consuming, /cancelled/);
  assert.equal(controller.active?.descriptor.revision, 0);
  assert.equal(nextSource.released, 1);
  assert.equal(oldSource.released, 0);
  controller.retireActive();
  controller.retireReplaced();
});

test("GPUBuffer capacity is device-global while candidate and old revision share banks", async () => {
  const fixture = makeFixture(),
    device = fakeDevice();
  const owners = [];
  for (let index = 0; index < 3; index++) {
    const transaction = new GeometryProductAdmission(device).offer(
      sourceFor(fixture.descriptor, fixture.page)
    );
    await transaction.activate();
    owners.push(transaction);
  }
  const before = geometryProductGpuBudgetEvidence(device);
  assert.equal(before.allocations, 1);
  assert.equal(before.metadataAllocations, 3);
  assert.equal(before.allocatedBytes, 4 * 1024 * 1024);
  assert.throws(
    () => reserveGeometryProductGpuBytes(device, 125 * 1024 * 1024, 128 * 1024 * 1024),
    /capacity budget exceeded/
  );
  const candidate = new GeometryProductAdmission(device).offer(sourceFor(fixture.descriptor, fixture.page));
  await candidate.activate();
  assert.equal(candidate.residency.bindings().banks[0], owners[0].residency.bindings().banks[0]);
  assert.equal(geometryProductGpuBudgetEvidence(device).allocations, 1);
  candidate.beginRetire();
  candidate.retire();
  owners[0].beginRetire();
  owners[0].retire();
  const replacement = new GeometryProductAdmission(device).offer(sourceFor(fixture.descriptor, fixture.page));
  await replacement.activate();
  assert.ok(geometryProductGpuBudgetEvidence(device).peakBytes <= 512 * 1024 * 1024);
  for (const transaction of [...owners.slice(1), replacement]) {
    transaction.beginRetire();
    transaction.retire();
  }
  assert.equal(geometryProductGpuBudgetEvidence(device).allocatedBytes, 0);
});
