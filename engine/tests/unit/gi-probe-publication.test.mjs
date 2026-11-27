import assert from "node:assert/strict";
import test from "node:test";
import { GiProbePublication } from "../../.test-dist/render/gi/GiProbePublication.js";

function command() {
  const observers = [];
  return {
    closed: false,
    observeSubmission(observer) { observers.push(observer); },
    submit(fence = Promise.resolve()) {
      this.closed = true;
      observers.forEach((observer) => observer.submitted(fence));
    },
    abort() {
      this.closed = true;
      observers.forEach((observer) => observer.aborted(new Error("abort")));
    },
    fail() {
      this.closed = true;
      observers.forEach((observer) => observer.failed(new Error("submission failed")));
    },
  };
}

test("World only publishes for the next serial; every View shares the frozen snapshot", async () => {
  const released = [];
  const world = new GiProbePublication(["first", "second"], (product) => released.push(product));
  const first = command();
  assert.equal(world.write(7, 1, first), "first");
  assert.equal(world.write(7, 1, first), null);
  first.submit();
  assert.equal(world.read(7, 1, command()), null);
  const retiredReader = command();
  const lastRead = Promise.withResolvers();
  assert.deepEqual(world.read(8, 1, retiredReader), { product: "first", generation: 1, epoch: 1 });
  const second = command();
  assert.equal(world.write(8, 1, second), "second");
  second.submit();
  const sibling = command();
  assert.deepEqual(world.read(8, 1, sibling), { product: "first", generation: 1, epoch: 1 });
  retiredReader.submit(lastRead.promise);
  sibling.abort();
  await Promise.resolve();
  const stalled = command();
  assert.equal(world.write(9, 1, stalled), null, "a submitted but unread fence is not reusable");
  lastRead.resolve();
  await lastRead.promise;
  assert.equal(world.write(9, 1, stalled), "first");
  assert.deepEqual(world.read(9, 1, stalled), { product: "second", generation: 2, epoch: 1 });
  stalled.abort();
  const retry = command();
  assert.equal(world.write(9, 1, retry), "first");
  retry.abort();
  const relight = command();
  assert.equal(world.read(10, 2, relight), null);
  assert.equal(world.write(10, 2, relight), "first");
  world.retire();
  assert.deepEqual(released, []);
  relight.submit();
  await Promise.resolve();
  assert.deepEqual(released, ["first", "second"]);
});

test("an inheriting epoch lends the previous snapshot until it publishes; a relit epoch does not", async () => {
  const world = new GiProbePublication(["a", "b", "c"], () => {});
  const first = command();
  world.write(1, 1, first);
  first.submit();
  world.inherit(2);
  const view = command();
  assert.deepEqual(world.read(2, 2, view), { product: "a", generation: 1, epoch: 1 });
  const seeded = command();
  assert.equal(world.write(2, 2, seeded), "b", "the lent snapshot slot is never written");
  seeded.submit();
  view.submit();
  await Promise.resolve();
  assert.deepEqual(world.read(3, 2, command()), { product: "b", generation: 2, epoch: 2 });
  assert.equal(world.read(4, 3, command()), null, "a lighting epoch restarts without inheritance");
});

test("failed submission poisons publication without lending candidate or retired slots", () => {
  const released = [];
  const world = new GiProbePublication([1, 2], (value) => released.push(value));
  const update = command();
  assert.equal(world.write(1, 3, update), 1);
  update.fail();
  assert.equal(world.read(2, 3, command()), null);
  assert.equal(world.write(2, 3, command()), null);
  world.retire();
  assert.deepEqual(released, []);
  world.deviceLost();
  world.deviceLost();
  assert.deepEqual(released, [1, 2]);
});

test("a submitted reader with a rejected fence never makes its slot reusable", async () => {
  const released = [];
  const world = new GiProbePublication([1, 2], (value) => released.push(value));
  const update = command();
  world.write(1, 3, update);
  update.submit();
  const reader = command();
  assert.equal(world.read(2, 3, reader)?.product, 1);
  reader.submit(Promise.reject(new Error("device fence failed")));
  await Promise.resolve();
  assert.equal(world.write(3, 3, command()), null);
  assert.equal(world.read(3, 3, command()), null);
  world.retire();
  assert.deepEqual(released, []);
  world.deviceLost();
  assert.deepEqual(released, [1, 2]);
});
