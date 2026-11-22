import assert from "node:assert/strict";
import test from "node:test";
import { RangeStageStore, StagedRangeClient } from "../../.test-dist/assets/RangeIoStaging.js";
import { AssetWorkerPool } from "../../.test-dist/assets/codec/AssetWorkerPool.js";

/** Production staging store and client over real MessageChannels (review 10.11, D1). */

const bytesOf = (length, seed = 1) => Uint8Array.from({ length }, (_, at) => (at * 7 + seed) & 255);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function link(store, client = 1) {
  const channel = new MessageChannel();
  store.connect(client, channel.port1);
  return { client: new StagedRangeClient([channel.port2]), port: channel.port2 };
}

test("claims before and after the fetch completes receive exact independent slices", async () => {
  const store = new RangeStageStore();
  const { client } = link(store);
  try {
    store.open(1);
    const early = client.claim(0, 1, 10, 20);
    await settle();
    const payload = bytesOf(64);
    assert.equal(store.fulfil(1, payload.slice().buffer), true);
    assert.equal(store.stagedBytes, 64);
    const late = client.claim(0, 1, 40, 24);
    const [a, b] = await Promise.all([early, late]);
    assert.deepEqual([...a], [...payload.subarray(10, 30)]);
    assert.deepEqual([...b], [...payload.subarray(40, 64)]);
    a[0] ^= 255;
    const again = await client.claim(0, 1, 10, 1);
    assert.equal(again[0], payload[10], "each consumer owns a copy; the staged envelope is unchanged");
  } finally {
    client.close();
  }
});

test("a claim that overtakes its open is parked; a claim after release fails as aborted", async () => {
  const store = new RangeStageStore();
  const { client } = link(store);
  try {
    store.open(1);
    const overtaking = client.claim(0, 2, 0, 4);
    await settle();
    store.open(2);
    store.fulfil(2, bytesOf(8, 3).buffer);
    assert.deepEqual([...(await overtaking)], [...bytesOf(8, 3).subarray(0, 4)]);
    store.release(2);
    assert.equal(store.stagedBytes, 0);
    await assert.rejects(client.claim(0, 2, 0, 4), (error) => error.name === "AbortError");
    assert.throws(() => store.open(2), /increasing order/);
  } finally {
    client.close();
  }
});

test("failures, releases and bounds reach every waiting claim with their own kind", async () => {
  const store = new RangeStageStore();
  const { client } = link(store);
  try {
    store.open(1);
    store.open(2);
    store.open(3);
    const failed = client.claim(0, 1, 0, 1);
    const released = client.claim(0, 2, 0, 1);
    await settle();
    store.fail(1, "server did not honor byte range (200)", false);
    store.release(2);
    await assert.rejects(failed, /server did not honor byte range/);
    await assert.rejects(released, (error) => error.name === "AbortError");
    store.fulfil(3, bytesOf(16).buffer);
    await assert.rejects(client.claim(0, 3, 10, 7), /exceeds its envelope/);
    await assert.rejects(client.claim(1, 3, 0, 1), /not connected/);
    store.fail(3, "late failure", false);
    assert.equal(
      (await client.claim(0, 3, 0, 16)).byteLength,
      16,
      "a fetched envelope cannot fail afterwards",
    );
    assert.equal(store.fulfil(2, bytesOf(4).buffer), false, "a released id never stages bytes");
  } finally {
    client.close();
  }
});

test("a disconnected decode Worker leaves no waiters; closing a client rejects its claims", async () => {
  const store = new RangeStageStore();
  const first = link(store, 1);
  const second = link(store, 2);
  store.open(1);
  const orphan = first.client.claim(0, 1, 0, 2);
  const survivor = second.client.claim(0, 1, 2, 2);
  await settle();
  store.disconnect(1);
  first.client.close();
  await assert.rejects(orphan, (error) => error.name === "AbortError");
  store.fulfil(1, bytesOf(4, 9).buffer);
  assert.deepEqual([...(await survivor)], [...bytesOf(4, 9).subarray(2, 4)]);
  assert.equal(second.client.pendingClaims, 0);
  second.client.close();
});

test("a discard-on-cancel task is not terminated with its Worker; others still are", async () => {
  const workers = [];
  const removed = [];
  const pool = new AssetWorkerPool({
    maxWorkers: 1,
    maxInFlightEstimatedBytes: 100,
    pipelineDepth: 2,
    createWorker: () => {
      const worker = {
        onmessage: null,
        terminated: false,
        posted: [],
        postMessage(message) {
          this.posted.push(message);
        },
        terminate() {
          this.terminated = true;
        },
      };
      workers.push(worker);
      return worker;
    },
    onWorkerRemoved: (worker) => removed.push(worker),
  });
  const abort = new AbortController();
  const staged = pool.submit({
    request: { id: 1 },
    transfer: [],
    estimatedPeakBytes: 1,
    priority: 1,
    signal: abort.signal,
    discardOnCancel: true,
  });
  await settle();
  abort.abort();
  await assert.rejects(staged, (error) => error.name === "AbortError");
  assert.equal(workers[0].terminated, false);
  workers[0].onmessage({ data: { late: true } });
  const plainAbort = new AbortController();
  const plain = pool.submit({
    request: { id: 2 },
    transfer: [],
    estimatedPeakBytes: 1,
    priority: 1,
    signal: plainAbort.signal,
  });
  await settle();
  plainAbort.abort();
  await assert.rejects(plain, (error) => error.name === "AbortError");
  assert.equal(workers[0].terminated, true);
  assert.deepEqual(removed, [workers[0]]);
  pool.dispose();
});
