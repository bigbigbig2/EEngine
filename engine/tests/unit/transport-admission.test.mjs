import test from "node:test";
import assert from "node:assert/strict";
import { GpuVramGovernor } from "../../.test-dist/gpu/GpuVramGovernor.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { GiGpuOwner } from "../../.test-dist/render/gi/GiGpuOwner.js";

test("transport charges asynchronous owners until publication, failure or cancellation", async () => {
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, { budgetBytes: 1024, softWatermarkBytes: 900 });
  const job = Promise.withResolvers();
  const owner = governor.createTransportOwner(700, async () => {
    await job.promise;
    return accounting.created({ kind: "buffer", owner: "local", bytes: 640 });
  });
  assert.equal(governor.transportAvailableBytes, 200);
  let invoked = false;
  await assert.rejects(governor.createTransportOwner(201, async () => { invoked = true; }), RangeError);
  assert.equal(invoked, false);
  await assert.rejects(governor.createTransportOwner(200, async () => { throw Error("PSO"); }), /PSO/);
  assert.equal(governor.transportReservedBytes, 700);
  job.resolve();
  const handle = await owner;
  assert.equal(governor.transportReservedBytes, 0);
  assert.equal(governor.transportAvailableBytes, 260);
  accounting.setRetired(handle, true);
  assert.equal(governor.transportAvailableBytes, 260);
  accounting.destroyed(handle);
  assert.equal(governor.transportAvailableBytes, 900);
});

test("unbudgeted transport growth observes the overlap limit and last consumer fence", async () => {
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, { normalTransientOverlapBytes: 256 });
  const device = {
    lost: new Promise(() => {}),
    createBuffer: descriptor => ({ ...descriptor, destroy() {} })
  };
  const owner = new GiGpuOwner(device, "test", 192, accounting);
  owner.allocate("active", 192, 0);
  const fence = Promise.withResolvers();
  let observer;
  owner.observe({ device, closed: false, observeSubmission(value) { observer = value; } });
  const retired = owner.retire();
  assert.equal(governor.transportAvailableBytes, 64);
  observer.submitted(fence.promise);
  await Promise.resolve();
  assert.equal(governor.transportAvailableBytes, 64);
  fence.resolve();
  await retired;
  assert.equal(governor.transportAvailableBytes, 256);
  assert.equal(accounting.totalBytes, 0);
});
