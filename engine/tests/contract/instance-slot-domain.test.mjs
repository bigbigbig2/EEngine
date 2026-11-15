import assert from "node:assert/strict";
import test from "node:test";
import { InstanceSlotTable } from "../../.test-dist/gpu/InstanceSlotTable.js";
import { instanceSceneFixture, instanceSource } from "../helpers/instance-scene-fixture.mjs";
import {
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_DYNAMIC_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_FLAGS
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";

test("device loss permits final destruction of a stranded instance mutation, not live-device rollback", async () => {
  const f = instanceSceneFixture();
  f.scene.instantiate(instanceSource(4), f.command());
  assert.throws(() => f.scene.destroy(), /pending mutation/);
  f.lose({ reason: "destroyed" });
  await f.device.lost;
  f.scene.destroy();
  assert.equal(f.scene.evidence().allocatedBytes, 0);
  assert(f.buffers.every((buffer) => buffer.destroyed));
});

test("middle removal repairs only its compact-list hole and an abort never destroys the reused buffer", () => {
  const f = instanceSceneFixture();
  const initial = f.command();
  const handle = f.scene.instantiate(instanceSource(100), initial);
  initial.finish();
  initial.complete();
  const before = f.scene.domain(handle);
  const source = instanceSource(99);
  source.currentTransforms.set(instanceSource(1, 99).currentTransforms, 40 * 16);
  const retained = Int32Array.from({ length: 99 }, (_, i) => (i === 40 ? 99 : i));
  const aborted = f.command();
  f.scene.reconcile(handle, source, retained, 1, aborted);
  const writes = aborted.writes.filter((write) => write.target === before.activeSlots);
  assert.deepEqual(
    writes.map(({ offset, size }) => ({ offset, size })),
    [{ offset: 160, size: 4 }]
  );
  aborted.abort();
  assert.equal(before.activeSlots.destroyed, false);
  assert.equal(f.scene.domain(handle).activeSlots, before.activeSlots);
  assert.equal(new Uint32Array(before.activeSlots.bytes.buffer)[40], before.physicalSlots[40]);
  const retry = f.command();
  f.scene.reconcile(handle, source, retained, 1, retry);
  retry.finish();
  retry.complete();
  assert.equal(new Uint32Array(before.activeSlots.bytes.buffer)[40], before.physicalSlots[99]);
  assert.equal(f.scene.domain(handle).count, 99);
  f.scene.destroy();
});

test("one structural transaction combines removal, content, fields and addition without changing surviving lineage", async () => {
  const f = instanceSceneFixture();
  const initial = f.command();
  const handle = f.scene.instantiate(instanceSource(5), initial);
  initial.finish();
  initial.complete();
  const originalSlots = f.scene.domain(handle).physicalSlots.slice();
  const originalIdentities = f.scene.bindings().identities.bytes.slice();
  const originalRecords = f.scene.bindings().instances.bytes.slice();
  const next = instanceSource(5, 100);
  next.materialHandles.fill(17);
  next.debugIds = Uint32Array.of(10, 11, 12, 13, 14);
  next.flags = new Uint32Array(5).fill(GPU_INSTANCE_FLAGS.CastsShadow);
  const retained = Int32Array.of(4, 0, -1, 2, -1);
  const aborted = f.command();
  f.scene.reconcile(handle, next, retained, 1, aborted);
  assert.deepEqual(
    [...f.scene.domain(handle).physicalSlots].filter((_, i) => retained[i] >= 0),
    [originalSlots[4], originalSlots[0], originalSlots[2]]
  );
  assert.deepEqual(
    f.scene.bindings().instances.bytes,
    originalRecords,
    "unsubmitted writes must not touch live records"
  );
  aborted.abort();
  assert.deepEqual(f.scene.domain(handle).physicalSlots, originalSlots);
  assert.deepEqual(f.scene.bindings().identities.bytes, originalIdentities);
  assert.equal(f.scene.evidence().activeInstanceCount, 5);
  const committed = f.command();
  f.scene.reconcile(handle, next, retained, 1, committed);
  committed.finish();
  const slots = f.scene.domain(handle).physicalSlots;
  const view = new DataView(f.scene.bindings().instances.bytes.buffer);
  const ids = f.scene.bindings().identities.bytes;
  for (let i = 0; i < retained.length; i++) {
    const old = retained[i];
    if (old >= 0) {
      assert.equal(slots[i], originalSlots[old]);
      assert.deepEqual(
        ids.subarray(slots[i] * 16, slots[i] * 16 + 16),
        originalIdentities.subarray(originalSlots[old] * 16, originalSlots[old] * 16 + 16)
      );
    }
    const base = slots[i] * GPU_INSTANCE_RECORD_STRIDE;
    assert.equal(view.getUint32(base + GPU_INSTANCE_RECORD_OFFSETS.material_handle, true), 17);
    assert.equal(view.getUint32(base + GPU_INSTANCE_RECORD_OFFSETS.debug_id, true), 10 + i);
    assert.equal(view.getFloat32(base + GPU_INSTANCE_RECORD_OFFSETS.current_affine + 12, true), 100 + i);
    if (old < 0)
      assert.equal(
        view.getUint32(base + GPU_INSTANCE_RECORD_OFFSETS.motion_flags, true),
        GPU_INSTANCE_FLAGS.MotionInvalid
      );
  }
  assert.equal(f.scene.evidence().activeInstanceCount, 5);
  committed.complete();
  await Promise.resolve();
  const release = f.command();
  f.scene.release(handle, release);
  release.finish();
  release.complete();
  await Promise.resolve();
  f.scene.destroy();
});

test("structural reconciliation validates the whole mapping before admission and never publishes on abort", () => {
  const f = instanceSceneFixture();
  const start = f.command();
  const handle = f.scene.instantiate(instanceSource(3), start);
  start.finish();
  start.complete();
  const old = f.scene.domain(handle).physicalSlots.slice();
  for (const retained of [Int32Array.of(0, 0, -1), Int32Array.of(0, 1, 3), Int32Array.of(-2, 0, 1)]) {
    const command = f.command();
    assert.throws(
      () => f.scene.reconcile(handle, instanceSource(3), retained, 1, command),
      /retained ordinals/
    );
    assert.equal(command.writes.length, 0);
    command.abort();
    assert.deepEqual(f.scene.domain(handle).physicalSlots, old);
  }
  f.scene.destroy();
});

test("reconcile preserves the original previous transform through repeated same-frame motion and abort/retry", () => {
  const f = instanceSceneFixture();
  const first = f.command();
  const handle = f.scene.instantiate(instanceSource(2), first);
  first.finish();
  first.complete();
  const move = f.command();
  f.scene.patch(
    handle,
    {
      frameId: 5,
      transforms: { indices: Uint32Array.of(0), transforms: instanceSource(1, 10).currentTransforms }
    },
    move
  );
  move.finish();
  move.complete();
  for (const [abort, x] of [
    [true, 20],
    [false, 30]
  ]) {
    const command = f.command();
    f.scene.reconcile(handle, instanceSource(2, x), Int32Array.of(0, 1), 5, command);
    if (abort) {
      command.abort();
    } else {
      command.finish();
      command.complete();
      const slot = f.scene.domain(handle).physicalSlots[0];
      const view = new DataView(f.scene.bindings().instances.bytes.buffer);
      const base = slot * GPU_INSTANCE_RECORD_STRIDE;
      assert.equal(view.getFloat32(base + GPU_INSTANCE_RECORD_OFFSETS.current_affine + 12, true), 30);
      assert.equal(
        view.getFloat32(base + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine + 12, true),
        -30
      );
    }
  }
  f.scene.destroy();
});

test("non-tail physical slots remain quarantined until completion, stale generations cannot retire reuse", async () => {
  const table = new InstanceSlotTable(12);
  const a = table.reserve(3),
    b = table.reserve(3),
    c = table.reserve(3);
  a.commit();
  b.commit();
  c.commit();
  let resolve;
  const retirement = table.retire(
    b.slots,
    b.generations,
    new Promise((done) => {
      resolve = done;
    })
  );
  assert.equal(table.evidence().active, 6);
  assert.equal(table.evidence().retiring, 3);
  assert.throws(() => table.reserve(3), /fenced/);
  resolve();
  await retirement;
  const d = table.reserve(3);
  d.commit();
  assert.deepEqual([...d.slots].sort(), [...b.slots].sort());
  assert.ok(d.generations.every((value) => value > 1));
  assert.throws(() => table.retire(b.slots, b.generations, Promise.resolve()), /stale/);
  await table.retire(c.slots, c.generations, Promise.resolve());
  assert.equal(table.evidence().highWater, 7);
  await table.retire(d.slots, d.generations, Promise.resolve());
  await table.retire(a.slots, a.generations, Promise.resolve());
  assert.equal(table.evidence().highWater, 1);
  assert.equal(table.evidence().retiring, 0);
  table.destroy();
});

test("pre-submit abort is reusable, but submitted fence failure poisons rather than rolling back", async () => {
  const table = new InstanceSlotTable(8);
  const candidate = table.reserve(4);
  candidate.abort();
  candidate.abort();
  assert.equal(table.evidence().highWater, 1);
  const published = table.reserve(4);
  published.commit();
  assert.ok(published.generations.every((value, i) => value > candidate.generations[i]));
  await assert.rejects(
    table.retire(published.slots, published.generations, Promise.reject(new Error("device fault"))),
    /device fault/
  );
  assert.equal(table.evidence().retiring, 4);
  assert.equal(table.evidence().poisoned, true);
  assert.throws(() => table.reserve(1), /unpoisoned/);
  table.destroy();
});

test("GpuScene appends to a non-tail world, removes middle ordinals and never relocates surviving physical records", async () => {
  const f = instanceSceneFixture();
  const first = f.command();
  const a = f.scene.instantiate(instanceSource(4), first);
  first.finish();
  first.complete();
  const second = f.command();
  const b = f.scene.instantiate(instanceSource(4, 100), second);
  second.finish();
  second.complete();
  const oldA = f.scene.domain(a).physicalSlots.slice();
  const oldB = f.scene.domain(b).physicalSlots.slice();
  const append = f.command();
  f.scene.append(a, instanceSource(2, 200), new Uint32Array(4), append);
  assert.equal(f.scene.domain(a).count, 6);
  append.finish();
  append.complete();
  assert.deepEqual(f.scene.domain(a).physicalSlots.subarray(0, 4), oldA);
  assert.deepEqual(f.scene.domain(b).physicalSlots, oldB);

  const before = f.scene.domain(a).physicalSlots.slice();
  const remove = f.command();
  f.scene.remove(a, Uint32Array.of(1, 3), remove);
  assert.equal(f.scene.domain(a).count, 4);
  remove.abort();
  assert.deepEqual(f.scene.domain(a).physicalSlots, before);
  assert.equal(f.scene.evidence().activeInstanceCount, 10);
  const committed = f.command();
  f.scene.remove(a, Uint32Array.of(1, 3), committed);
  committed.finish();
  assert.equal(f.scene.domain(a).count, 4);
  assert.equal(f.scene.evidence().activeInstanceCount, 8);
  const survivors = f.scene.domain(a).physicalSlots;
  assert.deepEqual([...survivors].sort(), [before[0], before[2], before[4], before[5]].sort());
  assert.deepEqual(f.scene.domain(b).physicalSlots, oldB);
  const activeBytes = f.scene.domain(a).activeSlots.bytes;
  assert.deepEqual([...new Uint32Array(activeBytes.buffer).subarray(0, 4)], [...survivors]);
  committed.complete();
  await Promise.resolve();
  for (const handle of [a, b]) {
    const release = f.command();
    f.scene.release(handle, release);
    release.finish();
    release.complete();
    await Promise.resolve();
  }
  f.scene.destroy();
});

test("dense motion settlement coalesces bounded ranges and abort preserves committed records", () => {
  const f = instanceSceneFixture();
  const count = 32772;
  const source = instanceSource(count);
  source.debugIds = Uint32Array.from({ length: count }, (_, i) => 93 + i);
  source.motionFrameId = 0;
  source.deformationMotionValid = new Uint8Array(count);
  const create = f.command();
  const handle = f.scene.instantiate(source, create);
  create.finish();
  create.complete();
  const snapshot = f.scene.queryBindings().instances.bytes.slice();
  const batch = { frameId: 1, transforms: {
    indices: Uint32Array.from({ length: count - 2 }, (_, i) => i + 1),
    transforms: source.currentTransforms.subarray(16, (count - 1) * 16)
  } };
  const aborted = f.command();
  const pending = f.scene.patch(handle, batch, aborted);
  assert.equal(pending.dirtySpanCount, 2);
  assert(aborted.writes.every(write => write.size <= 6 * 1024 ** 2));
  aborted.abort();
  assert.deepEqual(f.scene.queryBindings().instances.bytes, snapshot);
  const retry = f.command();
  f.scene.patch(handle, batch, retry);
  retry.finish();
  retry.complete();
  const bytes = f.scene.queryBindings().instances.bytes;
  const view = new DataView(bytes.buffer);
  const slots = f.scene.domain(handle).physicalSlots;
  for (let index = 0; index < count; index++) {
    const at = slots[index] * GPU_INSTANCE_RECORD_STRIDE;
    assert.equal(view.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.debug_id, true), 93 + index);
    const untouched = index === 0 || index === count - 1;
    assert.equal(Boolean(view.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.motion_flags, true) &
      GPU_INSTANCE_FLAGS.MotionInvalid), untouched);
  }
  f.scene.destroy();
});

test("GpuScene 100k records, 100 dirty transforms and a middle 10k region use bounded writes", async () => {
  const f = instanceSceneFixture();
  const create = f.command();
  const world = f.scene.instantiate(instanceSource(100_000), create);
  create.finish();
  create.complete();
  const slots = f.scene.domain(world).physicalSlots.slice();
  const patch = f.command();
  const changes = instanceSource(100, 300_000);
  const result = f.scene.patch(
    world,
    {
      frameId: 1,
      transforms: {
        indices: Uint32Array.from({ length: 100 }, (_, i) => i * 997),
        transforms: changes.currentTransforms
      }
    },
    patch
  );
  assert.equal(result.transformCount, 100);
  assert.equal(result.uploadedBytes, 100 * GPU_INSTANCE_DYNAMIC_RECORD_STRIDE);
  assert.equal(patch.writes.length, 100);
  patch.abort();
  const retry = f.command();
  f.scene.patch(
    world,
    {
      frameId: 1,
      transforms: { indices: Uint32Array.of(1), transforms: instanceSource(1, 123).currentTransforms }
    },
    retry
  );
  retry.finish();
  retry.complete();
  const remove = f.command();
  f.scene.remove(
    world,
    Uint32Array.from({ length: 10_000 }, (_, i) => i + 40_000),
    remove
  );
  remove.finish();
  const domain = f.scene.domain(world);
  assert.equal(domain.count, 90_000);
  assert.equal(f.scene.evidence().activeInstanceCount, 90_000);
  const members = new Set(domain.physicalSlots);
  assert.equal(members.size, 90_000);
  assert.ok(slots.subarray(0, 40_000).every((slot) => members.has(slot)));
  assert.ok(slots.subarray(40_000, 50_000).every((slot) => !members.has(slot)));
  assert.ok(slots.subarray(50_000).every((slot) => members.has(slot)));
  assert.ok(
    remove.writes.reduce((n, write) => n + write.size, 0) <= 10_000 * (GPU_INSTANCE_RECORD_STRIDE + 4)
  );
  assert.equal(remove.writes.length, 2, "one coalesced active-list patch and one retired-record clear");
  remove.complete();
  await Promise.resolve();
  const release = f.command();
  f.scene.release(world, release);
  release.finish();
  release.complete();
  await Promise.resolve();
  f.scene.destroy();
});

test("query snapshots compact complete world membership and cannot include another world's records", async () => {
  const f = instanceSceneFixture();
  const c1 = f.command();
  const a = f.scene.instantiate(instanceSource(3, 10), c1);
  c1.finish();
  c1.complete();
  const c2 = f.command();
  const b = f.scene.instantiate(instanceSource(2, 100), c2);
  c2.finish();
  c2.complete();
  const ca = new GeometryQueryInstanceSnapshot(f.device, f.scene, a);
  const cb = new GeometryQueryInstanceSnapshot(f.device, f.scene, b);
  assert.equal(ca.count, 3);
  assert.equal(cb.count, 2);
  const copy = f.command();
  ca.encode(copy);
  cb.encode(copy);
  copy.finish();
  copy.complete();
  const x = (snapshot, i) =>
    new DataView(snapshot.sourceSnapshot.bytes.buffer).getFloat32(i * GPU_INSTANCE_RECORD_STRIDE + 76, true);
  assert.deepEqual([x(ca, 0), x(ca, 1), x(ca, 2)], [10, 11, 12]);
  assert.deepEqual([x(cb, 0), x(cb, 1)], [100, 101]);
  const remove = f.command();
  f.scene.remove(a, Uint32Array.of(1), remove);
  remove.finish();
  remove.complete();
  await Promise.resolve();
  assert.equal(ca.isCurrent(f.command()), false);
  const replacement = new GeometryQueryInstanceSnapshot(f.device, f.scene, a);
  assert.equal(replacement.count, 2);
  const next = f.command();
  replacement.encode(next);
  next.finish();
  next.complete();
  assert.deepEqual([x(replacement, 0), x(replacement, 1)], [10, 12]);
  assert.deepEqual([x(ca, 0), x(ca, 1), x(ca, 2)], [10, 11, 12], "old snapshot bytes are immutable");
  const release = f.command();
  f.scene.release(a, release);
  release.finish();
  release.complete();
  assert.equal(replacement.isCurrent(f.command()), false);
  await Promise.resolve();
  ca.destroy();
  cb.destroy();
  replacement.destroy();
  f.scene.destroy();
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
});

test("fallible public submission notifications cannot prevent instance ownership settling; failure poisons the epoch", () => {
  const f = instanceSceneFixture();
  const command = f.command();
  command.onFinished.addOne(() => {
    throw new Error("public listener failed");
  });
  f.scene.instantiate(instanceSource(1), command);
  assert.throws(() => command.finish(), /public listener failed/);
  assert.equal(f.scene.evidence().activeInstanceCount, 1);
  assert.equal(f.scene.evidence().pendingMutation, null);
  command.abort();
  assert.equal(f.scene.evidence().activeInstanceCount, 1, "submitted failure cannot roll back records");
  assert.throws(() => f.scene.instantiate(instanceSource(1), f.command()), /unpoisoned/);
  command.complete();
  f.scene.destroy();
});

test("aborted handles stay stale and append after compaction does not duplicate live lineage", async () => {
  const f = instanceSceneFixture();
  const aborted = f.command();
  const stale = f.scene.instantiate(instanceSource(4), aborted);
  aborted.abort();
  const create = f.command();
  const handle = f.scene.instantiate(instanceSource(4), create);
  create.finish();
  create.complete();
  assert.throws(() => f.scene.domain(stale), /stale/);
  const remove = f.command();
  f.scene.remove(handle, Uint32Array.of(0, 1), remove);
  remove.finish();
  remove.complete();
  await Promise.resolve();
  const append = f.command();
  f.scene.append(handle, instanceSource(1), new Uint32Array(2), append);
  append.finish();
  append.complete();
  const domain = f.scene.domain(handle);
  assert.equal(domain.count, 3);
  const words = new Uint32Array(f.scene.bindings().identities.bytes.buffer);
  const tuples = [...domain.physicalSlots].map((slot) =>
    [...words.subarray(slot * 4, slot * 4 + 4)].join("/")
  );
  assert.equal(new Set(tuples).size, 3);
  const release = f.command();
  f.scene.release(handle, release);
  release.finish();
  release.complete();
  await Promise.resolve();
  f.scene.destroy();
  assert.equal(f.scene.evidence().allocatedBytes, 0);
  assert.equal(f.scene.evidence().retiringBytes, 0);
});

test("empty world has an explicit membership domain and an empty independent query snapshot", () => {
  const f = instanceSceneFixture();
  const create = f.command();
  const handle = f.scene.instantiate(instanceSource(0), create);
  create.finish();
  create.complete();
  assert.equal(f.scene.domain(handle).count, 0);
  const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, handle);
  const copy = f.command();
  snapshot.encode(copy);
  copy.finish();
  copy.complete();
  assert.equal(snapshot.count, 0);
  snapshot.destroy();
  f.scene.destroy();
});
