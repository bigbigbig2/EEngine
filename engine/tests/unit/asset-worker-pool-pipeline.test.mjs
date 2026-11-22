import assert from "node:assert/strict";
import test from "node:test";
import { AssetWorkerPool } from "../../.test-dist/assets/codec/AssetWorkerPool.js";

class FakeWorker {
  onmessage = null;
  onerror = null;
  onmessageerror = null;
  posted = [];
  terminated = false;

  postMessage(message, transfer = []) {
    this.posted.push({ message, transfer });
  }

  terminate() {
    this.terminated = true;
  }

  result(value) {
    this.onmessage?.({ data: value });
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function pool(options = {}) {
  const workers = [];
  const discarded = [];
  const instance = new AssetWorkerPool({
    maxWorkers: 1,
    maxInFlightEstimatedBytes: 100,
    pipelineDepth: 2,
    createWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    discardResult: (result) => discarded.push(result),
    ...options
  });
  return { instance, workers, discarded };
}

const task = (id, extra = {}) => ({
  request: { id },
  transfer: [],
  estimatedPeakBytes: 10,
  priority: 1,
  ...extra
});

const ids = (worker) =>
  worker.posted.filter((entry) => !entry.message.forget).map((entry) => entry.message.id);

test("pipelined tasks queue one deep behind a running pipelined task, in order", async () => {
  const { instance, workers } = pool();
  const a = instance.submit(task("a", { pipelined: true }));
  const b = instance.submit(task("b", { pipelined: true }));
  const c = instance.submit(task("c"));
  await tick();
  assert.equal(workers.length, 1);
  assert.deepEqual(ids(workers[0]), ["a", "b"], "b queues behind a; the plain task c does not");
  assert.equal(instance.evidence().activeWorkers, 1);
  assert.equal(instance.evidence().inFlightEstimatedBytes, 20);
  workers[0].result({ id: "a" });
  assert.deepEqual(await a, { id: "a" });
  await tick();
  assert.deepEqual(ids(workers[0]), ["a", "b"], "c waits until the Worker is idle");
  workers[0].result({ id: "b" });
  assert.deepEqual(await b, { id: "b" });
  await tick();
  assert.deepEqual(ids(workers[0]), ["a", "b", "c"]);
  workers[0].result({ id: "c" });
  assert.deepEqual(await c, { id: "c" });
  assert.equal(instance.evidence().activeWorkers, 0);
  assert.equal(instance.evidence().inFlightEstimatedBytes, 0);
});

test("depth 1 keeps the one-task-per-Worker behaviour", async () => {
  const { instance, workers } = pool({ pipelineDepth: 1 });
  const a = instance.submit(task("a", { pipelined: true }));
  const b = instance.submit(task("b", { pipelined: true }));
  await tick();
  assert.deepEqual(ids(workers[0]), ["a"]);
  workers[0].result({ id: "a" });
  await a;
  await tick();
  assert.deepEqual(ids(workers[0]), ["a", "b"]);
  workers[0].result({ id: "b" });
  await b;
});

test("cancelling a task with a live sibling discards its receipt and keeps the Worker", async () => {
  const { instance, workers, discarded } = pool();
  const controller = new AbortController();
  const a = instance.submit(task("a", { pipelined: true, signal: controller.signal }));
  const b = instance.submit(task("b", { pipelined: true }));
  await tick();
  assert.deepEqual(ids(workers[0]), ["a", "b"]);
  controller.abort();
  await assert.rejects(a, { name: "AbortError" });
  assert.equal(workers[0].terminated, false);
  assert.equal(instance.evidence().inFlightEstimatedBytes, 20, "a still runs and stays charged");
  workers[0].result({ id: "a" });
  assert.deepEqual(discarded, [{ id: "a" }]);
  workers[0].result({ id: "b" });
  assert.deepEqual(await b, { id: "b" });
  assert.equal(instance.evidence().inFlightEstimatedBytes, 0);
  assert.equal(instance.evidence().activeWorkers, 0);
});

test("cancelling every posted task stops the Worker", async () => {
  const { instance, workers } = pool();
  const first = new AbortController();
  const second = new AbortController();
  const a = instance.submit(task("a", { pipelined: true, signal: first.signal }));
  const b = instance.submit(task("b", { pipelined: true, signal: second.signal }));
  await tick();
  first.abort();
  await assert.rejects(a, { name: "AbortError" });
  assert.equal(workers[0].terminated, false);
  second.abort();
  await assert.rejects(b, { name: "AbortError" });
  assert.equal(workers[0].terminated, true);
  assert.equal(instance.evidence().inFlightEstimatedBytes, 0);
  assert.equal(instance.evidence().activeWorkers, 0);
});

test("a task whose directory is not yet committed to the Worker does not queue behind", async () => {
  // Committed directories are kept up to this budget once the Worker is idle.
  const { instance, workers } = pool({ maxRegistrationBytes: 64 });
  const directory = { key: "product", value: { descriptor: 1 }, bytes: 4 };
  const a = instance.submit(task("a", { pipelined: true, registrations: [directory] }));
  const b = instance.submit(task("b", { pipelined: true, registrations: [directory] }));
  await tick();
  assert.deepEqual(ids(workers[0]), ["a"], "b must not reuse a directory a is still installing");
  assert.equal(workers[0].posted[0].message.registrations.length, 1);
  workers[0].result({ id: "a" });
  await a;
  await tick();
  const c = instance.submit(task("c", { pipelined: true, registrations: [directory] }));
  await tick();
  assert.deepEqual(ids(workers[0]), ["a", "b", "c"], "after commit, c queues behind b");
  assert.equal(workers[0].posted[1].message.registrations.length, 0);
  assert.equal(workers[0].posted[2].message.registrations.length, 0);
  workers[0].result({ id: "b" });
  workers[0].result({ id: "c" });
  await Promise.all([b, c]);
});

test("a Worker failure rejects every task posted to it", async () => {
  const { instance, workers } = pool();
  const a = instance.submit(task("a", { pipelined: true }));
  const b = instance.submit(task("b", { pipelined: true }));
  await tick();
  workers[0].onerror?.({ message: "boom", preventDefault() {} });
  await assert.rejects(a, /boom/);
  await assert.rejects(b, /boom/);
  assert.equal(instance.evidence().inFlightEstimatedBytes, 0);
  assert.equal(instance.evidence().activeWorkers, 0);
});
