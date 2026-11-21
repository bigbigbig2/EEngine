import { webCookTransferFixture } from "../helpers/web-cook-transfer-fixture.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

const { GeometryPageSchedulerV1 } = await import("../../.test-dist/gpu/GeometryPageScheduler.js");
const { GeometryDemandReadbackRingV1 } = await import("../../.test-dist/gpu/GeometryDemandReadbackRing.js");
const {
  GEOMETRY_PAGE_DEMAND_HEADER_BYTES,
  createGeometryPageDemandQueueV1,
  packGeometryPageDemandHeaderV1,
  packGeometryPageDemandV1,
  reserveGeometryPageDemandV1
} = await import("../../.test-dist/gpu/GeometryPageDemandAbiV1.js");

function fixture(count = 1) {
  const fixture = webCookTransferFixture(count, 0, 2);
  return { ...fixture, hash: fixture.hash.subarray(0, 16), integrity: fixture.hash.subarray(0, 16) };
}

function demand(flags = {}) {
  return {
    productTableSlot: 3,
    productGeneration: 9,
    pageId: 0,
    priority: 10,
    currentViewMissing: false,
    shadow: false,
    predictive: false,
    ...flags
  };
}

test("stable scheduler batches one urgency class before offset coalescing", async () => {
  const original = fixture(4);
  const descriptor = original.descriptor;
  const calls = [];
  let resume;
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 4,
    maxInFlightBytes: 4 * 262144
  });
  scheduler.registerProduct(3, 9, {
    descriptor,
    readPage() {
      throw Error("streaming must use the batch reader");
    },
    async readPages(ids, signal) {
      calls.push({ ids: [...ids], signal });
      if (calls.length === 1)
        await new Promise((resolve) => {
          resume = resolve;
        });
      return ids.map((pageId) => ({
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: original.hash,
        decodedPageHash128: original.integrity,
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: original.page.slice().buffer
      }));
    },
    release() {}
  });
  const budget = scheduler.setPressure({ cameraState: "stable" });
  assert.equal(budget.maxConcurrentReads, 4, "no fixed stable-camera tax");
  scheduler.ingestDemands([
    demand({ pageId: 0, currentViewMissing: true }),
    demand({ pageId: 1, currentViewMissing: true }),
    demand({ pageId: 2, predictive: true }),
    demand({ pageId: 3, predictive: true })
  ]);
  assert.deepEqual(
    calls.map((call) => call.ids),
    [
      [0, 1],
      [2, 3]
    ],
    "an urgency gap never drags predictive data into a current-view span"
  );
  resume();
  await scheduler.drainReads();
  assert.equal(scheduler.state(9, 1), "upload-queued");
  assert.equal(scheduler.state(9, 3), "upload-queued");
  scheduler.unregisterProduct(9);
});

test("publication groups overlapping damage, admits a heavy oldest page and expires lower priority work", async () => {
  const original = fixture(3);
  const descriptor = original.descriptor;
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 3,
    maxInFlightBytes: 3 * 262144,
    adaptive: false
  });
  scheduler.registerProduct(3, 9, {
    descriptor,
    async readPage(pageId) {
      return {
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: original.hash,
        decodedPageHash128: original.integrity,
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: original.page.slice().buffer
      };
    },
    release() {}
  });
  scheduler.ingestDemands([0, 1, 2].map((pageId) => demand({ pageId, priority: 30 - pageId })));
  await scheduler.drainReads();
  scheduler.drainStageBudget({ stagePage() {} });
  const started = performance.now();
  const selection = {
    nowMs: started,
    maxWaitMs: 100,
    maxDamageUnits: 4,
    maxTriangleWork: 1000,
    hint(_generation, pageId) {
      return {
        regions: [{ assetIndex: 0, min: [pageId === 1 ? 10 : 0, 0, 0], max: [pageId === 1 ? 11 : 1, 1, 1] }],
        triangleCount: 1,
        damageUnits: 4
      };
    }
  };
  assert.deepEqual(scheduler.selectPublicationCandidates(3, selection)[0].pageIds, [0, 2]);
  const physicalOnly = { ...selection, maxDamageUnits: undefined, maxTriangleWork: undefined,
    hint: () => ({ regions: [], triangleCount: 100000, damageUnits: 10000 }) };
  assert.deepEqual(new Set(scheduler.selectPublicationCandidates(3, physicalOnly)[0].pageIds), new Set([0, 1, 2]),
    "without a shadow consumer, instance multiplicity is not physical transfer work");
  assert.equal(scheduler.selectPublicationCandidates(2, physicalOnly)[0].pageIds.length, 2,
    "the physical page budget is still enforced");
  scheduler.commitPublication(9, [0, 2]);
  assert.equal(scheduler.publicationUrgent(started + 101, 100), true);
  assert.deepEqual(
    scheduler.selectPublicationCandidates(3, {
      ...selection,
      nowMs: started + 101,
      maxDamageUnits: 0,
      maxTriangleWork: 0
    })[0].pageIds,
    [1],
    "An indivisible expired page must make progress beyond a soft cost target"
  );
});

test("page scheduler rejects unbounded retry and upload budgets", () => {
  assert.throws(
    () =>
      new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 1, maxUploadBytesPerFrame: 0 }),
    /budgets\/retry/
  );
  assert.throws(
    () => new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 1, maxRetries: -1 }),
    /budgets\/retry/
  );
  assert.throws(
    () =>
      new GeometryPageSchedulerV1({
        maxConcurrentReads: 1,
        maxInFlightBytes: 1,
        retryBaseDelayMs: Number.NaN
      }),
    /budgets\/retry/
  );
});

test("hidden stage credit survives uncommitted publication and releases on commit or cancel", async () => {
  const original = fixture(4);
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1, maxInFlightBytes: 1048576, maxUploadBytesPerFrame: 352,
    maxStagedBytes: 352, adaptive: false
  });
  scheduler.registerProduct(3, 9, {
    descriptor: original.descriptor,
    async readPage(pageId) {
      return { productId: original.productId, revision: 0, pageId,
        decodedHash128: original.hashes[pageId].subarray(0, 16),
        decodedPageHash128: original.hashes[pageId].subarray(0, 16),
        bytes: original.pages[pageId].slice().buffer,
        queryBytes: original.descriptor.queryPages[pageId].slice().buffer };
    }, release() {}
  });
  scheduler.ingestDemands([0, 1, 2, 3].map(pageId => demand({ pageId, currentViewMissing: true })));
  await scheduler.drainReads();
  const sink = { stagePage() {} };
  assert.equal(scheduler.drainStageBudget(sink, undefined, 0), 176);
  assert.equal(scheduler.evidence().stageBudgetDeferrals, 1);
  assert.equal(scheduler.drainStageBudget(sink, undefined, 0), 176);
  assert.equal(scheduler.drainStageBudget(sink), 0);
  assert.equal(scheduler.evidence().stagedBytes, 352);
  const selection = {
    nowMs: performance.now(), maxWaitMs: 100,
    maxPayloadBytes: 176, maxMetadataBytes: 36, maxMetadataRegions: 2,
    hint: () => ({ regions: [], triangleCount: 1, damageUnits: 1,
      payloadBytes: 176, metadataBytes: 36, metadataRegions: 2 })
  };
  const batch = scheduler.selectPublicationCandidates(128, selection);
  assert.equal(batch[0].pageIds.length, 1);
  assert.equal(scheduler.evidence().stagedBytes, 352, "selection does not release hidden leases");
  scheduler.commitPublication(9, batch[0].pageIds);
  assert.equal(scheduler.evidence().stagedBytes, 176);
  assert.equal(scheduler.drainStageBudget(sink), 176);
  scheduler.cancelGeneration(9);
  assert.equal(scheduler.evidence().stagedBytes, 0);
  assert.equal(scheduler.evidence().peakStagedBytes, 352);
  assert.ok(scheduler.evidence().stagingBackpressure > 0);
  scheduler.unregisterProduct(9);
});

test("page scheduler rejects a Product whose page cannot fit the configured budgets", () => {
  const { descriptor } = fixture();
  const source = {
    descriptor,
    async readPage() {
      throw new Error("unreachable");
    },
    release() {}
  };
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 262144,
    maxUploadBytesPerFrame: 88
  });
  assert.throws(() => scheduler.registerProduct(3, 9, source), /page budget/);
});

test("new projected demand replaces an expired priority peak instead of retaining it for the operation lifetime", async () => {
  const original = fixture(2);
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 1048576,
    maxUploadBytesPerFrame: 176, adaptive: false });
  scheduler.registerProduct(3, 9, { descriptor: original.descriptor,
    async readPage(pageId) {
      return { productId: original.productId, revision: 0, pageId,
        decodedHash128: original.hashes[pageId].subarray(0, 16), decodedPageHash128: original.hashes[pageId].subarray(0, 16),
        bytes: original.pages[pageId].slice().buffer, queryBytes: original.descriptor.queryPages[pageId].slice().buffer };
    }, release() {} });
  scheduler.ingestDemands([demand({ pageId: 0, priority: 60000, currentViewMissing: true }),
    demand({ pageId: 1, priority: 100, currentViewMissing: true })], 0);
  await scheduler.drainReads();
  scheduler.ingestDemands([demand({ pageId: 0, priority: 10, currentViewMissing: true }),
    demand({ pageId: 1, priority: 100, currentViewMissing: true })], 4001);
  const staged = [];
  scheduler.drainStageBudget({ stagePage(page) { staged.push(page.pageId); } });
  assert.deepEqual(staged, [1]);
  scheduler.unregisterProduct(9);
});

test("page scheduler verifies identity/hash, retries transient source errors, and batches uploads", async () => {
  const { descriptor, page, hash, integrity } = fixture();
  let calls = 0;
  const source = {
    descriptor,
    async readPage(pageId) {
      calls++;
      if (calls === 1) throw new Error("temporary network failure");
      return {
        productId: descriptor.productId.slice(),
        revision: 0,
        pageId,
        decodedHash128: hash.slice(),
        decodedPageHash128: integrity.slice(),
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: page.slice().buffer
      };
    },
    release() {}
  };
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 262144,
    retryBaseDelayMs: 5
  });
  scheduler.registerProduct(3, 9, source);
  scheduler.ingestDemands([demand(), demand({ priority: 2 })], 0);
  await scheduler.drainReads();
  assert.equal(scheduler.state(9, 0), "queued");
  scheduler.tick(5);
  await scheduler.drainReads();
  assert.equal(scheduler.state(9, 0), "upload-queued");
  const uploaded = [];
  assert.equal(
    scheduler.drainStageBudget({
      stagePage(value) {
        uploaded.push(value);
      }
    }),
    176
  );
  assert.equal(uploaded.length, 1);
  assert.equal(
    scheduler.state(9, 0),
    "submitted",
    "staging reserves a hidden slot without publishing a mapping"
  );
  const evidence = scheduler.evidence();
  assert.equal(evidence.deduplicated, 1);
  assert.equal(evidence.retries, 1);
  assert.equal(
    evidence.lastError,
    null,
    "a recovered transient failure must not poison the live streaming state"
  );
  assert.ok(evidence.lastRetryError, "the original failure remains available for diagnosis");
  assert.equal(evidence.uploadedBytes, 176);
  assert.equal(calls, 2);
});

test("page scheduler hashes and uploads one owned snapshot across asynchronous verification", async (t) => {
  const { descriptor, page, hash, integrity } = fixture();
  const expectedSnapshot = page.slice();
  const returned = {
    productId: descriptor.productId.slice(),
    revision: 0,
    pageId: 0,
    decodedHash128: hash.slice(),
    decodedPageHash128: integrity.slice(),
    queryBytes: descriptor.queryPages[0].slice().buffer,
    bytes: page.buffer
  };
  const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  let entered;
  let resume;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    resume = resolve;
  });
  t.mock.method(globalThis.crypto.subtle, "digest", async (algorithm, bytes) => {
    entered();
    await gate;
    return digest(algorithm, bytes);
  });
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 262144 });
  scheduler.registerProduct(3, 9, {
    descriptor,
    async readPage() {
      return returned;
    },
    release() {}
  });
  scheduler.ingestDemands([demand()]);
  await started;
  page.fill(7);
  returned.productId.fill(7);
  returned.decodedHash128.fill(7);
  returned.decodedPageHash128.fill(7);
  resume();
  await scheduler.drainReads();
  assert.equal(scheduler.state(9, 0), "upload-queued");
  const uploaded = [];
  scheduler.drainStageBudget({
    stagePage(value) {
      uploaded.push(value);
    }
  });
  assert.equal(uploaded.length, 1);
  assert.deepEqual(new Uint8Array(uploaded[0].bytes), expectedSnapshot);
  assert.deepEqual(uploaded[0].productId, descriptor.productId);
});

test("page scheduler rejects deterministic hash corruption and stale generations", async () => {
  const { descriptor, page, hash, integrity } = fixture();
  const source = {
    descriptor,
    async readPage(pageId) {
      return {
        productId: descriptor.productId.slice(),
        revision: 0,
        pageId,
        decodedHash128: hash.slice(),
        decodedPageHash128: integrity.slice(),
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: page.slice().fill(7).buffer
      };
    },
    release() {}
  };
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 262144,
    maxRetries: 4
  });
  scheduler.registerProduct(3, 9, source);
  scheduler.ingestDemands([demand(), demand({ productGeneration: 10 }), demand({ pageId: 99 })]);
  await scheduler.drainReads();
  assert.equal(scheduler.state(9, 0), "failed");
  assert.equal(scheduler.evidence().retries, 0);
  assert.equal(scheduler.evidence().stale, 2);
  assert.match(scheduler.evidence().lastError, /integrity hash mismatch/);
});

test("page scheduler aborts an in-flight source on generation cancellation", async () => {
  const { descriptor, hash } = fixture();
  let observedSignal;
  let resolveRead;
  const source = {
    descriptor,
    readPage(pageId, signal) {
      observedSignal = signal;
      return new Promise((resolve) => {
        resolveRead = () =>
          resolve({
            productId: descriptor.productId.slice(),
            revision: 0,
            pageId,
            decodedHash128: descriptor.pageRecords.slice(0, 16),
            decodedPageHash128: hash.slice(),
            queryBytes: descriptor.queryPages[pageId].slice().buffer,
            bytes: new Uint8Array(176).buffer
          });
      });
    },
    release() {}
  };
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 262144 });
  scheduler.registerProduct(3, 9, source);
  scheduler.ingestDemands([demand()]);
  scheduler.cancelGeneration(9);
  assert.equal(observedSignal.aborted, true);
  resolveRead();
  await scheduler.drainReads();
  assert.equal(scheduler.state(9, 0), "absent");
  assert.equal(scheduler.evidence().cancelled, 1);
});

test("readback ring delays mapping until a completed later frame and enforces bounded slots", async () => {
  const mapped = [];
  const ring = new GeometryDemandReadbackRingV1({
    slotCount: 2,
    bytesPerSlot: 64,
    async mapCompletedSlot(slot) {
      mapped.push(slot.index);
      return slot.storage.slice(0, 16);
    }
  });
  assert.equal(
    ring.submit(10, (slot) => new Uint8Array(slot.storage).fill(1)),
    0
  );
  assert.equal(
    ring.submit(11, () => {}),
    1
  );
  assert.equal(
    ring.submit(11, () => {}),
    undefined
  );
  assert.deepEqual(await ring.poll(10), []);
  assert.deepEqual(mapped, []);
  const results = await ring.poll(12);
  assert.equal(results.length, 2);
  assert.deepEqual(mapped.sort(), [0, 1]);
  assert.equal(ring.evidence().ready, 2);
  ring.release(results[0].slotIndex);
  ring.release(results[1].slotIndex);
  assert.equal(ring.evidence().inUse, 0);
});

test("scheduler consumes bounded demand readback records and preserves overflow accounting", async () => {
  const { descriptor, page, hash, integrity } = fixture();
  const source = {
    descriptor,
    async readPage(pageId) {
      return {
        productId: descriptor.productId.slice(),
        revision: 0,
        pageId,
        decodedHash128: hash.slice(),
        decodedPageHash128: integrity.slice(),
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: page.slice().buffer
      };
    },
    release() {}
  };
  const queue = createGeometryPageDemandQueueV1(2, 17);
  reserveGeometryPageDemandV1(queue, demand({ productTableSlot: 3, productGeneration: 9, pageId: 0 }));
  reserveGeometryPageDemandV1(queue, demand({ productTableSlot: 99, productGeneration: 9, pageId: 0 }));
  reserveGeometryPageDemandV1(
    queue,
    demand({ productTableSlot: 3, productGeneration: 9, pageId: 0, priority: 50 })
  );
  const bytes = new Uint8Array(GEOMETRY_PAGE_DEMAND_HEADER_BYTES + queue.records.length * 16);
  bytes.set(packGeometryPageDemandHeaderV1(queue), 0);
  queue.records.forEach((record, index) =>
    bytes.set(packGeometryPageDemandV1(record), GEOMETRY_PAGE_DEMAND_HEADER_BYTES + index * 16)
  );
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 262144 });
  scheduler.registerProduct(3, 9, source);
  scheduler.ingestDemandReadback(bytes);
  await scheduler.drainReads();
  assert.equal(scheduler.evidence().demandOverflow, 1);
  assert.equal(scheduler.evidence().requested, 2);
  assert.equal(scheduler.evidence().stale, 1);
  assert.equal(scheduler.state(9, 0), "upload-queued");
});

test("a current-view request with error far above the target prefetches finer pages as predictive reads", async () => {
  const original = fixture(4);
  const descriptor = original.descriptor;
  const reads = [];
  const refinements = [];
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 262144, adaptive: false });
  scheduler.registerProduct(3, 9, {
    descriptor,
    readPage() {
      throw Error("streaming must use the batch reader");
    },
    async readPages(ids) {
      reads.push([...ids]);
      return ids.map((pageId) => ({
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: original.hash,
        decodedPageHash128: original.integrity,
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: original.page.slice().buffer
      }));
    },
    release() {}
  }, {
    refinementPages(pageId, depth, limit) {
      refinements.push([pageId, depth, limit]);
      return pageId === 0 ? [2, 3] : [];
    }
  });
  // error / target = 2: the requested page itself should suffice; no prefetch.
  scheduler.ingestDemands([demand({ pageId: 1, currentViewMissing: true, priority: 2 * 256 })]);
  assert.deepEqual(refinements, []);
  // error / target = 8: about two more levels below the requested page.
  scheduler.ingestDemands([demand({ pageId: 0, currentViewMissing: true, priority: 8 * 256 })]);
  assert.deepEqual(refinements, [[0, 2, 8]]);
  assert.equal(scheduler.evidence().refinementPrefetches, 2);
  assert.notEqual(scheduler.state(9, 2), "absent");
  assert.notEqual(scheduler.state(9, 3), "absent");
  // Predictive and query demands never fan out.
  scheduler.ingestDemands([demand({ pageId: 1, predictive: true, priority: 64 * 256 })]);
  assert.equal(refinements.length, 1);
  await scheduler.drainReads();
  const order = reads.flat();
  assert.ok(order.indexOf(0) < order.indexOf(2) && order.indexOf(0) < order.indexOf(3), "current-view reads first");
  // A later real request for a prefetched page reuses its operation.
  scheduler.ingestDemands([demand({ pageId: 2, currentViewMissing: true, priority: 256 })]);
  assert.equal(scheduler.evidence().refinementPrefetches, 2);
  assert.equal(reads.flat().filter((pageId) => pageId === 2).length, 1, "no second read");
  scheduler.unregisterProduct(9);
});

test("a read starts queued shard neighbours of other Products in the same wave", async () => {
  const original = fixture(4);
  const descriptor = original.descriptor;
  const calls = [];
  let active = 0;
  let peak = 0;
  const product = (generation, offsets) => ({
    descriptor,
    readPage() {
      throw Error("streaming must use the batch reader");
    },
    async readPages(ids) {
      calls.push({ generation, ids: [...ids], active: ++active });
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return ids.map((pageId) => ({
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: original.hash,
        decodedPageHash128: original.integrity,
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: original.page.slice().buffer
      }));
    },
    pageLocality(pageId) {
      return offsets[pageId] === undefined ? undefined : { key: "shard-a", offset: offsets[pageId], bytes: 100000 };
    },
    release() {}
  });
  // One read slot: without locality only the first Product's page could start.
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 1, maxInFlightBytes: 64 * 262144, adaptive: false });
  scheduler.registerProduct(3, 9, product(9, { 0: 0 }));
  scheduler.registerProduct(4, 10, product(10, { 0: 300000, 1: 5000000 }));
  scheduler.registerProduct(5, 11, product(11, { 0: 600000 }));
  // Queue the neighbours first while the single slot is busy with page 2 of 9.
  scheduler.ingestDemands([{ ...demand({ pageId: 2, currentViewMissing: true, priority: 9000 }) }]);
  scheduler.ingestDemands([
    { ...demand({ pageId: 0, currentViewMissing: true, priority: 10 }), productTableSlot: 4, productGeneration: 10 },
    { ...demand({ pageId: 1, currentViewMissing: true, priority: 10 }), productTableSlot: 4, productGeneration: 10 },
    { ...demand({ pageId: 0, currentViewMissing: true, priority: 10 }), productTableSlot: 5, productGeneration: 11 },
    { ...demand({ pageId: 0, predictive: true, priority: 10 }), productTableSlot: 3, productGeneration: 9 }
  ]);
  await scheduler.drainReads();
  // Page 0 of 9 has no current-view demand (predictive), so it never anchors
  // or rides with current-view reads; page 0 of 10 and 11 are within 1 MiB of
  // each other and start together; page 1 of 10 is 5 MB away and waits.
  const waves = calls.map((call) => `${call.generation}:${call.ids.join(",")}`);
  assert.deepEqual(waves, ["9:2", "10:0,1", "11:0", "9:0"], waves.join(" "));
  assert.equal(calls[2].active, 2, "the neighbour started while the anchor read was still in flight");
  assert.equal(peak, 2, "only the companion exceeds the single read slot");
  assert.equal(scheduler.evidence().localityCompanionPages, 1);
  for (const generation of [9, 10, 11]) scheduler.unregisterProduct(generation);
});

test("current-view pages far above the target error read in their own batch at the urgent class", async () => {
  const original = fixture(4);
  const descriptor = original.descriptor;
  const calls = [];
  const scheduler = new GeometryPageSchedulerV1({ maxConcurrentReads: 4, maxInFlightBytes: 4 * 262144, adaptive: false });
  scheduler.registerProduct(3, 9, {
    descriptor,
    readPage() {
      throw Error("streaming must use the batch reader");
    },
    async readPages(ids, _signal, urgency) {
      calls.push({ ids: [...ids], urgency });
      return ids.map((pageId) => ({
        productId: descriptor.productId,
        revision: 0,
        pageId,
        decodedHash128: original.hash,
        decodedPageHash128: original.integrity,
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
        bytes: original.page.slice().buffer
      }));
    },
    release() {}
  });
  scheduler.ingestDemands([
    demand({ pageId: 0, currentViewMissing: true, priority: 8 * 256 }),
    demand({ pageId: 1, currentViewMissing: true, priority: 4 * 256 }),
    demand({ pageId: 3, currentViewMissing: true, priority: 256 }),
    demand({ pageId: 2, predictive: true, priority: 8 * 256 })
  ]);
  await scheduler.drainReads();
  // Same Product and flags: without the urgent class pages 0, 1 and 3 would share
  // one batch. Four times the target error is not urgent and reads with the bulk.
  assert.deepEqual(calls, [
    { ids: [0], urgency: 0 },
    { ids: [1, 3], urgency: 1 },
    { ids: [2], urgency: 2 }
  ]);
  const totals = scheduler.evidence().waitTotals;
  assert.equal(totals.reads, 3);
  assert.equal(totals.urgentReads, 1);
  scheduler.unregisterProduct(9);
});
