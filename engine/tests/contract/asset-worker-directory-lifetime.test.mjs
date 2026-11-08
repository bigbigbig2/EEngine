import assert from "node:assert/strict";
import test from "node:test";
import { AssetWorkerPool } from "../../.test-dist/assets/codec/AssetWorkerPool.js";
import { CookedAssetCredit } from "../../.test-dist/assets/codec/CookedAssetCredit.js";

class DirectoryWorker {
  directories = new Set();
  cloned = [];
  terminated = false;
  gate = null;
  postMessage(message) {
    if (message.forget) { this.directories.delete(message.forget); return; }
    for (const entry of message.registrations ?? []) {
      this.directories.add(entry.key);
      this.cloned.push(entry.key);
    }
    const deliver = () => this.onmessage?.({ data: { ok: !message.fail,
      complete: message.names.every(name => this.directories.has(name)) } });
    if (message.hold) this.gate = deliver;
    else queueMicrotask(deliver);
  }
  terminate() { this.terminated = true; }
}
function setup() {
  const workers = [];
  const pool = new AssetWorkerPool({ maxWorkers: 1, maxInFlightEstimatedBytes: 256,
    maxRegistrationBytes: 64, acceptRegistrations: result => result.ok,
    createWorker: () => { const worker = new DirectoryWorker(); workers.push(worker); return worker; } });
  const submit = (names, options = {}) => pool.submit({ request: { names, ...options }, transfer: [],
    registrations: names.map(key => ({ key, value: { key }, bytes: 64 })),
    estimatedPeakBytes: options.peak ?? names.length * 64 + 32, priority: 0 });
  return { pool, workers, submit };
}

test("immutable directory clones are reused, evicted, and restored within the actual task budget", async () => {
  const { pool, workers, submit } = setup();
  try {
    assert.equal((await submit(["a"])).complete, true);
    assert.equal((await submit(["a"])).complete, true);
    assert.deepEqual(workers[0].cloned, ["a"]);
    assert.equal((await submit(["b"])).complete, true);
    assert.equal(pool.evidence().registeredBytes, 64);
    assert.equal((await submit(["a"])).complete, true);
    assert.deepEqual(workers[0].cloned, ["a", "b", "a"]);
    assert.equal((await submit(["a"], { peak: 256 })).complete, true,
      "a maximum-size task must reclaim idle directory credit rather than deadlock");
    assert.equal(pool.evidence().inFlightEstimatedBytes, 0);
    assert.equal(pool.evidence().registeredBytes, 64);
  } finally { pool.dispose(); }
});

test("a session forgotten while verification is active cannot reinstall its metadata after completion", async () => {
  const { pool, workers, submit } = setup();
  try {
    const pending = submit(["closed"], { hold: true });
    while (!workers[0]?.gate) await new Promise(resolve => setTimeout(resolve, 0));
    pool.forgetRegistration("closed");
    workers[0].gate();
    assert.equal((await pending).complete, true, "the already admitted sibling still consumes a complete directory");
    assert.equal(pool.evidence().registeredBytes, 0);
    assert.equal(workers[0].directories.size, 0);
    await submit(["closed"]);
    assert.deepEqual(workers[0].cloned, ["closed", "closed"]);
  } finally { pool.dispose(); }
});

test("failed authentication cannot create a cache hit for a later retry", async () => {
  const { pool, workers, submit } = setup();
  try {
    await submit(["a"], { fail: true });
    assert.equal(pool.evidence().registeredBytes, 0);
    assert.equal((await submit(["a"])).complete, true);
    assert.deepEqual(workers[0].cloned, ["a", "a"]);
    await assert.rejects(pool.submit({ request: {}, transfer: [], registrations: [
      { key: "unpaid", value: {}, bytes: 65 }
    ], estimatedPeakBytes: 64, priority: 0 }), /include incoming directory bytes/);
  } finally { pool.dispose(); }
});

test("retained directories share input/ready credit and relinquish it for a maximum cold task", async () => {
  let pool;
  const credit = new CookedAssetCredit({ total: 256, encoded: 0, ready: 0 },
    () => pool.releaseIdleRegistrations());
  pool = new AssetWorkerPool({ maxWorkers: 1, maxInFlightEstimatedBytes: 256,
    maxRegistrationBytes: 128, retainRegistration: bytes => credit.tryAcquireTotal(bytes),
    createWorker: () => new DirectoryWorker() });
  try {
    const input = await credit.acquire({ total: 96, encoded: 0, ready: 0 }, 0, new AbortController().signal);
    await pool.submit({ request: { names: ["cached"] }, transfer: [],
      registrations: [{ key: "cached", value: {}, bytes: 64 }], estimatedPeakBytes: 96, priority: 0 });
    input();
    assert.equal(credit.evidence().used.total, 64, "cache is charged after input/result ownership ends");
    const cold = await credit.acquire({ total: 256, encoded: 0, ready: 0 }, 0, new AbortController().signal);
    assert.equal(pool.evidence().registeredBytes, 0, "idle metadata cannot deadlock a full-size import");
    assert.equal(credit.evidence().used.total, 256);
    assert.equal(credit.tryAcquireTotal(1), undefined, "optional cache cannot exceed the existing budget");
    cold();
    assert.equal(credit.evidence().used.total, 0);
  } finally { pool.dispose(); }
});
