import assert from "node:assert/strict";
import { webCookTransferFixture } from "../helpers/web-cook-transfer-fixture.mjs";
import test from "node:test";

const { GeometryPageSchedulerV1 } = await import("../../.test-dist/gpu/GeometryPageScheduler.js");
const abi = await import("../../.test-dist/gpu/GeometryPageDemandAbiV1.js");

function source(reads, generation, overrides = {}) {
  const { descriptor, pages, hashes } = webCookTransferFixture(4, 0, 3);
  const result = (pageId) => ({
    productId: descriptor.productId,
    revision: 0,
    pageId,
    decodedHash128: hashes[pageId].subarray(0, 16),
    decodedPageHash128: hashes[pageId].subarray(0, 16),
    bytes: pages[pageId].slice().buffer,
    queryBytes: descriptor.queryPages[pageId].slice().buffer
  });
  return {
    descriptor,
    result,
    async readPage(pageId) {
      reads.push([generation, pageId]);
      return result(pageId);
    },
    release() {},
    ...overrides
  };
}

function demand(generation, slot, pageId, priority = 10) {
  return {
    productGeneration: generation,
    productTableSlot: slot,
    pageId,
    priority,
    currentViewMissing: false,
    shadow: false,
    predictive: false
  };
}

function packet(records) {
  const bytes = new Uint8Array(abi.GEOMETRY_PAGE_DEMAND_HEADER_BYTES + records.length * 16);
  bytes.set(
    abi.packGeometryPageDemandHeaderV1({
      attempted: records.length,
      capacity: records.length,
      overflow: 0,
      frameRevisionLow: 1,
      usageAttempted: 0,
      usageCapacity: 0,
      usageOverflow: 0
    })
  );
  records.forEach((record, i) =>
    bytes.set(abi.packGeometryPageDemandV1(record), abi.GEOMETRY_PAGE_DEMAND_HEADER_BYTES + i * 16)
  );
  return bytes;
}

async function settle(scheduler) {
  for (let i = 0; i < 30 && scheduler.evidence().inFlightBytes > 0; i++) {
    await scheduler.drainReads();
  }
  assert.equal(scheduler.evidence().inFlightBytes, 0);
}

test("numeric operations preserve global insertion ties and dynamic Product read/upload fairness", async () => {
  const reads = [],
    uploaded = [];
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 8192,
    maxUploadBytesPerFrame: 8192,
    adaptive: false
  });
  for (const generation of [0xfffffffe, 0x80000001, 2]) {
    scheduler.registerProduct(generation, generation, source(reads, generation));
  }
  const first = 0xfffffffe,
    second = 0x80000001;
  const pump = scheduler.pump;
  scheduler.pump = () => {}; // Arrange interleaved packets before read admission.
  for (const record of [
    demand(first, first, 0),
    demand(second, second, 0),
    demand(first, first, 1, 20),
    demand(second, second, 1, 20),
    demand(2, 2, 0)
  ])
    scheduler.ingestDemandReadback(packet([record]));
  scheduler.pump = pump;
  scheduler.pump();
  await settle(scheduler);
  const expected = [
    [first, 1],
    [second, 1],
    [2, 0],
    [first, 0],
    [second, 0]
  ];
  assert.deepEqual(reads, expected);
  scheduler.drainStageBudget({
    stagePage(_page, identity) {
      uploaded.push([identity.productGeneration, identity.pageId]);
    }
  });
  // Equal service counts return to global insertion order; urgency always wins.
  assert.deepEqual(uploaded, [
    [first, 1],
    [second, 1],
    [2, 0],
    [first, 0],
    [second, 0]
  ]);
  assert.equal(scheduler.evidence().staged, uploaded.length, "staging reserves every accepted page");
  for (const [generation, pageId] of uploaded) {
    assert.equal(scheduler.state(generation, pageId), "submitted");
    scheduler.commitPublication(generation, [pageId]);
    assert.equal(scheduler.state(generation, pageId), "resident");
  }
  assert.equal(scheduler.evidence().staged, 0);
  assert.equal(scheduler.evidence().pending, 0);
  scheduler.markRetiring(first, 0);
  scheduler.markRetired(first, 0);
  assert.equal(scheduler.state(first, 0), "absent");
  assert.equal(scheduler.state(second, 0), "resident", "same pageId belongs to a different full generation");
  scheduler.ingestDemandReadback(packet([demand(first, first, 0)]));
  await settle(scheduler);
  assert.equal(scheduler.state(first, 0), "upload-queued");
  assert.equal(reads.length, 6, "retired page can reload");
  for (const generation of [first, second, 2]) scheduler.unregisterProduct(generation);
  assert.equal(scheduler.evidence().verifiedBytes, 0);
});

test("generation cancellation drops verified/retiring operations but retains residents; unregister releases source", async () => {
  let released = 0;
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 8192,
    maxUploadBytesPerFrame: 8192,
    adaptive: false
  });
  scheduler.registerProduct(
    3,
    9,
    source([], 9, {
      release() {
        released++;
      }
    })
  );
  scheduler.ingestDemands([demand(9, 3, 0), demand(9, 3, 1), demand(9, 3, 2)]);
  await settle(scheduler);
  scheduler.drainStageBudget({ stagePage() {} }, 2 * 176);
  assert.equal(scheduler.state(9, 2), "upload-queued");
  scheduler.commitPublication(9, [0, 1]);
  scheduler.markRetiring(9, 0);
  scheduler.cancelGeneration(9);
  assert.equal(scheduler.state(9, 0), "absent");
  assert.equal(scheduler.state(9, 1), "resident");
  assert.equal(scheduler.state(9, 2), "absent");
  assert.equal(scheduler.evidence().verifiedBytes, 0);
  assert.equal(scheduler.evidence().cancelled, 2);
  scheduler.unregisterProduct(9);
  assert.equal(scheduler.state(9, 1), "absent");
  assert.equal(released, 1);
  assert.equal(scheduler.evidence().cancelled, 3);
});

test("late cancelled IO cannot overwrite an operation with the same generation/page after re-registration", async () => {
  let resolveRead, signal;
  const old = source([], 9, {
    readPage(_pageId, readSignal) {
      signal = readSignal;
      return new Promise((resolve) => {
        resolveRead = resolve;
      });
    }
  });
  const scheduler = new GeometryPageSchedulerV1({
    maxConcurrentReads: 1,
    maxInFlightBytes: 8192,
    maxUploadBytesPerFrame: 8192,
    adaptive: false
  });
  scheduler.registerProduct(3, 9, old);
  scheduler.ingestDemands([demand(9, 3, 0)]);
  scheduler.unregisterProduct(9);
  assert.equal(signal.aborted, true);
  scheduler.registerProduct(4, 9, source([], 9));
  scheduler.ingestDemands([demand(9, 4, 0)]);
  resolveRead(old.result(0));
  await settle(scheduler);
  assert.equal(scheduler.state(9, 0), "upload-queued");
  assert.equal(scheduler.evidence().verifiedBytes, 260);
  assert.equal(scheduler.evidence().lateResults, 1);
  const uploaded = [];
  scheduler.drainStageBudget({
    stagePage(_page, identity) {
      uploaded.push(identity.productTableSlot);
    }
  });
  assert.deepEqual(uploaded, [4]);
  scheduler.unregisterProduct(9);
});

test("downstream admission is the single queue: full credit serialises reads in priority order, released credit runs them together", async () => {
  const run = async (open) => {
    const reads = [];
    let active = 0,
      peak = 0;
    const listeners = new Set();
    const room = { bytes: open ? 1 << 20 : 0 };
    const scheduler = new GeometryPageSchedulerV1({
      maxConcurrentReads: 4,
      maxInFlightBytes: 1 << 20,
      maxUploadBytesPerFrame: 1 << 20,
      maxReadBatchPages: 1,
      adaptive: false,
      admission: {
        fits: (bytes) => bytes <= room.bytes,
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }
      }
    });
    const base = source(reads, 5);
    scheduler.registerProduct(5, 5, {
      ...base,
      async readPage(pageId) {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        return base.readPage(pageId);
      }
    });
    const pump = scheduler.pump;
    scheduler.pump = () => {};
    for (const [pageId, priority] of [[0, 10], [1, 30], [2, 20], [3, 40]]) {
      scheduler.ingestDemandReadback(packet([demand(5, 5, pageId, priority)]));
    }
    scheduler.pump = pump;
    scheduler.pump();
    await settle(scheduler);
    return { reads, peak, deferrals: scheduler.evidence().admissionDeferrals };
  };
  const held = await run(false);
  assert.deepEqual(held.reads, [[5, 3], [5, 1], [5, 2], [5, 0]], "held reads keep priority order");
  assert.equal(held.peak, 1, "with credit full only the always-admitted single read runs");
  assert.ok(held.deferrals >= 3, "the rest wait at the scheduler, not inside downstream credit");
  const open = await run(true);
  assert.equal(open.peak, 4, "with credit available reads run together up to the read slots");
  assert.equal(open.deferrals, 0);
});
test("while the camera moves staging is capped per frame, never below one complete page", async () => {
  const run = async (cameraState) => {
    const reads = [];
    const staged = [];
    const scheduler = new GeometryPageSchedulerV1({
      maxConcurrentReads: 4,
      maxInFlightBytes: 1 << 20,
      maxUploadBytesPerFrame: 1 << 20,
      maxMovingUploadBytesPerFrame: 1,
      adaptive: false
    });
    scheduler.registerProduct(7, 7, source(reads, 7));
    scheduler.setPressure({ cameraState });
    scheduler.ingestDemandReadback(packet([0, 1, 2, 3].map((pageId) => demand(7, 7, pageId))));
    await settle(scheduler);
    scheduler.drainStageBudget({
      stagePage(_page, identity) {
        staged.push(identity.pageId);
      }
    });
    return { staged: staged.length, capped: scheduler.evidence().movingUploadCapped };
  };
  const stable = await run("stable");
  const moving = await run("moving");
  assert.equal(stable.staged, 4, "a stable camera stages every ready page");
  assert.equal(stable.capped, 0);
  assert.equal(moving.staged, 1, "a 1-byte moving cap still admits one complete page per frame");
  assert.equal(moving.capped, 1);
});
