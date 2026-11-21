import assert from "node:assert/strict";
import test from "node:test";
import { AssetWorkerPool } from "../../.test-dist/assets/codec/AssetWorkerPool.js";
import { CookedAssetCredit } from "../../.test-dist/assets/codec/CookedAssetCredit.js";

class FakeWorker {
  onmessage = null;
  onerror = null;
  onmessageerror = null;
  posted = [];
  terminated = false;

  postMessage(message) {
    this.posted.push(message);
  }

  terminate() {
    this.terminated = true;
  }

  result(value) {
    this.onmessage?.({ data: value });
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const ids = (worker) => worker.posted.filter((message) => !message.forget).map((message) => message.id);
const forgets = (worker) =>
  worker.posted.filter((message) => message.forget).map((message) => message.forget);

function pool(options = {}) {
  const workers = [];
  const instance = new AssetWorkerPool({
    maxWorkers: 2,
    maxInFlightEstimatedBytes: 1000,
    maxRegistrationBytes: 256,
    createWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    ...options
  });
  return { instance, workers };
}

const task = (id, keys, extra = {}) => ({
  request: { id },
  transfer: [],
  estimatedPeakBytes: 100,
  priority: 1,
  registrations: keys.map((key) => ({ key, value: { key }, bytes: 32 })),
  ...extra
});

test("partial reclaim drops idle directories oldest first, only as many as needed", async () => {
  const { instance, workers } = pool({ maxWorkers: 1 });
  for (const key of ["a", "b", "c"]) {
    const done = instance.submit(task(key, [key]));
    await tick();
    workers[0].result({ id: key });
    await done;
  }
  assert.equal(instance.evidence().registeredBytes, 96);
  instance.releaseIdleRegistrations(40);
  assert.deepEqual(forgets(workers[0]), ["a", "b"], "two 32-byte directories cover 40 bytes");
  assert.equal(instance.evidence().registeredBytes, 32);
  assert.equal(instance.evidence().registrationEvictions, 2);
  instance.releaseIdleRegistrations();
  assert.equal(instance.evidence().registeredBytes, 0);
});

test("credit refuses an optional cache only when the oldest waiter lacks total bytes", async () => {
  const credit = new CookedAssetCredit({ total: 100, encoded: 10, ready: 0 });
  const signal = new AbortController().signal;
  const input = await credit.acquire({ total: 10, encoded: 10, ready: 0 }, 0, signal);
  // Waits on encoded bytes, not on total.
  const waiting = credit.acquire({ total: 10, encoded: 5, ready: 0 }, 0, signal);
  await tick();
  assert.equal(credit.evidence().waiting, 1);
  assert.equal(credit.totalShortfall(), 0);
  const cache = credit.tryAcquireTotal(50);
  assert.ok(cache, "a cache beside an encoded-bound waiter is allowed");
  assert.equal(credit.tryAcquireTotal(40), undefined, "but never into the waiter's total share");
  input();
  const release = await waiting;
  assert.equal(credit.evidence().used.total, 60);
  release();
  cache();
  assert.equal(credit.evidence().used.total, 0);
});

test("a total-bound waiter reports its shortfall and reclaim receives it", async () => {
  const asked = [];
  const credit = new CookedAssetCredit({ total: 100, encoded: 100, ready: 0 }, (bytes) => asked.push(bytes));
  const signal = new AbortController().signal;
  const held = await credit.acquire({ total: 70, encoded: 0, ready: 0 }, 0, signal);
  const waiting = credit.acquire({ total: 50, encoded: 0, ready: 0 }, 0, signal);
  await tick();
  assert.deepEqual(asked, [20]);
  assert.equal(credit.totalShortfall(), 20);
  assert.equal(credit.tryAcquireTotal(1), undefined);
  held();
  (await waiting)();
  assert.equal(credit.totalShortfall(), 0);
});
