import assert from "node:assert/strict";
import test from "node:test";
import { createOfflineGate } from "../../tools/offline-work.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("offline gate admits at most its limit, in FIFO order", async () => {
  const gate = createOfflineGate(2);
  let active = 0,
    peak = 0;
  const order = [];
  const releases = [];
  const runs = [0, 1, 2, 3, 4].map((id) =>
    gate.run(async () => {
      order.push(id);
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => releases.push(resolve));
      active--;
      return id;
    })
  );
  for (let step = 0; step < 5; step++) {
    await tick();
    assert.ok(active <= 2);
    releases.shift()?.();
  }
  await tick();
  while (releases.length) releases.shift()();
  assert.deepEqual(await Promise.all(runs), [0, 1, 2, 3, 4]);
  assert.deepEqual(order, [0, 1, 2, 3, 4]);
  assert.equal(peak, 2);
});

test("offline gate releases its slot on failure and drops aborted waiters", async () => {
  const gate = createOfflineGate(1);
  let release;
  const holder = gate.run(() => new Promise((resolve) => (release = resolve)));
  const abort = new AbortController();
  const waiter = gate.run(() => assert.fail("aborted waiter must not run"), abort.signal);
  abort.abort(new Error("cancelled"));
  await assert.rejects(waiter, /cancelled/);
  release();
  await holder;
  await assert.rejects(
    gate.run(async () => {
      throw new Error("work failed");
    }),
    /work failed/
  );
  assert.equal(await gate.run(async () => "after failure"), "after failure");
  assert.throws(() => createOfflineGate(0), /Invalid offline gate limit/);
});
