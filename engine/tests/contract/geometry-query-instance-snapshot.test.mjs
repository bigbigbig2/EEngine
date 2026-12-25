import assert from "node:assert/strict";
import test from "node:test";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { ChangeSignal } from "../../.test-dist/core/Signal.js";

globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 };

function fixture() {
  const buffers = [];
  let binding = {
    highWaterCount: 3,
    contentRevision: 2,
    mutationSerial: 0,
    instances: { size: 3 * 176 },
    identities: { size: 3 * 16 }
  };
  const device = {
    limits: { maxBufferSize: 4096, maxStorageBufferBindingSize: 4096 },
    lost: new Promise(() => {}),
    createBuffer(descriptor) {
      const buffer = {
        ...descriptor,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        }
      };
      buffers.push(buffer);
      return buffer;
    }
  };
  const world = {};
  const domain = { activeSlots: {}, count: 3, physicalSlots: Uint32Array.of(0, 1, 2) };
  const keys = new Uint32Array(domain.count * 3), flags = new Uint32Array(domain.count), lifetimes = Uint32Array.of(1, 2, 3);
  // Mirrors GpuScene: an uncommitted mutation is readable only by its owner.
  let pendingOwner = null;
  const scene = {
    queryBindings: (owner) => {
      if (pendingOwner !== null && owner !== pendingOwner)
        throw new Error("Query source snapshot requires its mutation command or a committed GpuScene boundary");
      return binding;
    },
    queryBindingsReadable: (owner) => pendingOwner === null || owner === pendingOwner,
    domain: () => Object.freeze({ ...domain }),
    hasDomain: () => true,
    effectiveContentRevision: () => binding.contentRevision,
    queryGeometryKeys: () => keys.slice(),
    queryInstanceFlags: () => flags.slice(),
    queryInstanceLifetimeGenerations: () => lifetimes.slice()
  };
  const command = () => ({
    device,
    closed: false,
    copies: [],
    observers: [],
    onBeforeFinish: new ChangeSignal(),
    onFinished: new ChangeSignal(),
    copyBufferToBuffer(...args) {
      this.copies.push(args);
    },
    observeSubmission(observer) {
      this.observers.push(observer);
    }
  });
  return {
    device,
    scene,
    world,
    buffers,
    command,
    mutate() {
      binding = { ...binding, contentRevision: binding.contentRevision + 1, mutationSerial: binding.mutationSerial + 1 };
    },
    remapMaterial() {
      binding = { ...binding, contentRevision: binding.contentRevision + 1, mutationSerial: binding.mutationSerial + 1,
        instances: { size: 3 * 176 }, identities: { size: 3 * 16 } };
      domain.activeSlots = {};
      flags[1] = 72;
    },
    changeLifetime() { lifetimes[1]++; },
    changeGeometry() { keys[4]++; },
    changePhysical() { domain.physicalSlots = Uint32Array.of(0, 2, 1); },
    beginMutation(owner) {
      pendingOwner = owner;
    },
    commitMutation() {
      pendingOwner = null;
    }
  };
}

test("query shards share exactly one immutable scene/lineage copy", () => {
  const f = fixture();
  const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world, new ResourceAccounting());
  const command = f.command();
  snapshot.encode(command);
  snapshot.encode(command);
  assert.equal(command.copies.length, 2);
  assert.equal(command.copies[0][4], 3 * 176);
  assert.equal(command.copies[1][4], 3 * 16);
  assert.throws(() => snapshot.encode(f.command()), /unsubmitted producer/);
  command.closed = true;
  command.observers[0].submitted(Promise.resolve());
  command.onFinished.send1(command);
  assert.equal(snapshot.encodedCommand, null, "submitted immutable source must not retain the frame command");
  f.mutate();
  const consumer = f.command();
  snapshot.encode(consumer);
  assert.equal(consumer.copies.length, 0, "later mutations do not overwrite the captured scene");
  assert.throws(() => snapshot.assertCurrent(consumer), /GpuScene changed/);
  snapshot.destroy();
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
});

test("query pre-submit guard rejects edits encoded after the snapshot copy", () => {
  const f = fixture();
  const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  const command = f.command();
  snapshot.encode(command);
  snapshot.assertCurrent(command);
  f.mutate();
  assert.throws(() => command.onBeforeFinish.send1Checked(command), /GpuScene changed/);
  command.observers[0].aborted(new Error("stale scene"));
  assert.equal(snapshot.valid, false);
});

test("another command's uncommitted scene mutation reads as stale, never as a thrown predicate", () => {
  const f = fixture();
  const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  const trailer = f.command();
  snapshot.encode(trailer);
  // The frame this trailing transaction joins owns a GpuScene mutation.
  const frame = f.command();
  f.beginMutation(frame);
  assert.equal(snapshot.isCurrent(trailer), false);
  // The pre-finish guard rejects the trailer with the retryable stale message.
  assert.throws(() => trailer.onBeforeFinish.send1Checked(trailer), /GpuScene changed after query capture/);
  f.commitMutation();
  // With no edit committed in between the capture is current again.
  assert.equal(snapshot.isCurrent(trailer), true);
  f.beginMutation(frame);
  f.mutate();
  f.commitMutation();
  assert.equal(snapshot.isCurrent(trailer), false);
  snapshot.destroy();
});

test("a trailer finishing inside a frame that holds an uncommitted mutation keeps its captured revision", () => {
  const f = fixture();
  const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  const trailer = f.command();
  snapshot.encode(trailer);
  const frame = f.command();
  f.beginMutation(frame);
  // The frame finishes its trailers before committing its own mutation.
  assert.doesNotThrow(() => trailer.onFinished.send1(trailer));
  assert.equal(snapshot.encodedCommand, null);
  f.commitMutation();
  assert.equal(snapshot.isCurrent(f.command()), true, "unchanged scene: the captured revision is still current");
  f.beginMutation(frame);
  f.mutate();
  f.commitMutation();
  assert.equal(snapshot.isCurrent(f.command()), false, "the frame's committed edit makes the capture stale");
  snapshot.destroy();
});

test("query preparation detects scene changes; abort and failed submission have distinct ownership", async () => {
  const f = fixture();
  const stale = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  f.mutate();
  const command = f.command();
  assert.throws(() => stale.encode(command), /GpuScene changed/);
  assert.equal(command.copies.length, 0);
  stale.destroy();
  const aborted = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  const abortCommand = f.command();
  aborted.encode(abortCommand);
  abortCommand.observers[0].aborted(new Error("cancel"));
  assert.equal(aborted.valid, false);
  assert.equal(aborted.sourceSnapshot.destroyed, true);
  const failed = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  const submitted = f.command();
  failed.encode(submitted);
  submitted.closed = true;
  submitted.observers[0].submitted(Promise.reject(new Error("fence failure")));
  await Promise.resolve();
  assert.equal(failed.valid, false);
  assert.equal(failed.sourceSnapshot.destroyed, false, "failed fence quarantines allocation");
  failed.destroy();
});

test("candidate query copy is tied to its mutation command and detects an aborted ABA", () => {
  const f = fixture();
  const command = f.command();
  const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world, undefined, command);
  assert.throws(() => snapshot.encode(f.command()), /mutation command/);
  assert.equal(command.copies.length, 0);
  snapshot.encode(command);
  assert.equal(command.copies.length, 2);
  command.observers[0].aborted(new Error("cancel candidate"));
  assert.equal(snapshot.valid, false);

  let serial = 4;
  const stable = f.scene.queryBindings();
  f.scene.queryBindings = () => ({ ...stable, mutationSerial: serial });
  const stale = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  // The mutation was aborted, so content revision and buffer identity are the
  // same. Its admission serial still prevents this prepared copy from an ABA.
  serial++;
  assert.throws(() => stale.encode(f.command()), /GpuScene changed/);
  stale.destroy();
});

test("material remap refreshes identical ordinal, geometry and lifetime even after table replacement", () => {
  const f = fixture();
  const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
  const producer = f.command();
  snapshot.encode(producer);
  producer.closed = true;
  producer.onFinished.send1(producer);
  f.remapMaterial();
  const consumer = f.command();
  assert.equal(snapshot.isCurrent(consumer), false);
  assert.equal(snapshot.refreshInPlace(consumer), false, "ordinary fast path cannot assume replacement identity");
  assert.equal(snapshot.refreshInPlace(consumer, true), true);
  assert.equal(snapshot.isCurrent(consumer), true, "same-command remap must be publishable");
  assert.equal(snapshot.instanceFlags[1], 72);
  assert.equal(consumer.copies.length, 2, "real compact source and parallel lineage are refreshed");
  assert.deepEqual(consumer.copies.map(c => c[4]), [3 * 176, 3 * 16]);
  consumer.observers[0].aborted(new Error("cancel material"));
  assert.equal(snapshot.instanceFlags[1], 0, "rollback recovers the original classification");
  assert.equal(snapshot.isCurrent(f.command()), false, "aborted remap does not claim the new directory");
  snapshot.destroy();
});

test("material remap refuses geometry, physical slot and lifetime ABA changes", () => {
  for (const mutation of ["changeLifetime", "changeGeometry", "changePhysical"]) {
    const f = fixture();
    const snapshot = new GeometryQueryInstanceSnapshot(f.device, f.scene, f.world);
    const producer = f.command();
    snapshot.encode(producer);
    producer.closed = true;
    producer.onFinished.send1(producer);
    f.remapMaterial();
    f[mutation]();
    const c = f.command();
    assert.equal(snapshot.refreshInPlace(c, true), false, mutation);
    assert.equal(c.copies.length, 0, mutation);
    assert.equal(snapshot.isCurrent(c), false, mutation);
    assert.notEqual(snapshot.staleReason(c), null, mutation);
    snapshot.destroy();
  }
});