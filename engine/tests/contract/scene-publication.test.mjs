import assert from "node:assert/strict";
import test from "node:test";
import { mat4 } from "gl-matrix";
import { ScenePublication } from "../../.test-dist/gpu/ScenePublication.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { InstanceSet } from "../../.test-dist/scene/InstanceSet.js";
import { ModelAsset } from "../../.test-dist/assets/ModelAsset.js";
import { ModelDefinition } from "../../.test-dist/assets/ModelDefinition.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { Signal } from "../../.test-dist/core/Signal.js";
import { GeometryPublicationColumns } from "../../.test-dist/gpu/GeometryPublicationColumns.js";
import { geometrySceneDelta } from "../../.test-dist/gpu/GeometrySceneDelta.js";
import { WorldModelDirectory } from "../../.test-dist/gpu/WorldModelDirectory.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 };

// Encoded-resource fake only: tests below exercise publication transactions,
// not GPU selection. The actual directory shader has separate GPU validation.
function directoryDevice() {
  return {
    lost: new Promise(() => {}),
    limits: { maxBufferSize: 1 << 27, maxStorageBufferBindingSize: 1 << 27 },
    queue: { writeBuffer() {} },
    createBuffer({ size, label }) {
      return { size, label, destroy() {} };
    },
    createBindGroupLayout(value) {
      return value;
    },
    createPipelineLayout(value) {
      return value;
    },
    createShaderModule(value) {
      return value;
    },
    async createComputePipelineAsync(value) {
      return value;
    }
  };
}

test("publication columns repair moved rows from immutable scratch and undo only the candidate", () => {
  const owner = new GeometryPublicationColumns();
  const initial = owner.begin(3, new Int32Array([-1, -1, -1]), new Uint8Array([1, 1, 1]));
  initial.columns.geometryIndices.set([10, 20, 30]);
  initial.columns.currentTransforms[12] = 7;
  initial.commit();
  const storage = initial.columns.geometryIndices.buffer;
  const swap = owner.begin(3, new Int32Array([2, 0, 1]), new Uint8Array(3));
  assert.deepEqual([...swap.columns.geometryIndices], [30, 10, 20]);
  assert.equal(swap.columns.currentTransforms[28], 7);
  assert.equal(swap.columns.geometryIndices.buffer, storage);
  assert.throws(() => owner.begin(0, new Int32Array(), new Uint8Array()), /already/);
  swap.abort();
  assert.deepEqual([...initial.columns.geometryIndices], [10, 20, 30]);
  const tail = owner.begin(2, new Int32Array([0, 2]), new Uint8Array([1, 0]));
  tail.columns.geometryIndices[0] = 11;
  tail.commit();
  assert.deepEqual([...tail.columns.geometryIndices], [11, 30]);
  assert.throws(() => owner.begin(2, new Int32Array([0, 0]), new Uint8Array(2)), /unique/);
  const grow = owner.begin(
    65,
    Int32Array.from({ length: 65 }, (_, i) => (i < 2 ? i : -1)),
    Uint8Array.from({ length: 65 }, (_, i) => Number(i >= 2))
  );
  assert.notEqual(grow.columns.geometryIndices.buffer, storage);
  grow.columns.geometryIndices[0] = 999;
  grow.abort();
  assert.deepEqual([...tail.columns.geometryIndices], [11, 30]);
  owner.clear();
  assert.equal(owner.evidence().bytes, 0);
});

function fixture() {
  const material = new StandardMaterial();
  const definition = new ModelDefinition({
    nodes: [{ id: 0, parentId: null, localMatrix: mat4.create() }],
    primitives: [{ nodeId: 0, geometryIndex: 0, materialSlot: 0 }],
    materials: [{ materialIndex: 0, alphaMode: "OPAQUE", doubleSided: false }]
  });
  const asset = ModelAsset.from(definition, {
    store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 }),
    task: { provider: { async *revisions() {} }, finish: async () => {}, release() {} },
    release() {}
  });
  const descriptor = triangleProductFixture().descriptor;
  const part = {
    shard: {
      descriptor,
      assetCount: 1,
      assetReferenceBegin: 0,
      productTableSlot: 1,
      productGeneration: 1,
      residency: {}
    },
    geometryIndices: [0],
    localAssets: [0],
    appearance: {
      materials: [material],
      profiles: [
        {
          hasAuthoredVertexColor: false,
          hasUv0: false,
          hasUv1: false,
          hasUv2: false,
          hasNormal: false,
          hasTangent: false
        }
      ]
    }
  };
  const leases = [];
  const content = {
    registerWorld() {},
    async releaseWorld() {},
    async pruneCache() {},
    acquire(content) {
      const release = content.retain();
      let released = false;
      const lease = {
        content,
        onChanged: new Signal(),
        metadataReady: Promise.resolve(),
        ready: Promise.resolve(),
        revision: 1,
        complete: true,
        error: undefined,
        parts: [part],
        publish() {},
        async release(fence) {
          await fence;
          if (!released) {
            released = true;
            release();
          }
        }
      };
      leases.push(lease);
      return lease;
    }
  };
  const scene = new Scene(),
    set = new InstanceSet(asset);
  const publication = new ScenePublication(scene, content, directoryDevice());
  scene.add(set);
  const commit = (candidate, aborted = false) =>
    candidate.commit({
      gpuDone: Promise.resolve(),
      observeSubmission(observer) {
        aborted ? observer.aborted(new Error("abort")) : observer.submitted(Promise.resolve());
      }
    });
  const fields = (frame, aborted = false, committedOnly = false) => {
    if (committedOnly) {
      publication.capturePublishedMotion(frame);
    } else {
      assert.equal(publication.captureFields(frame), true);
    }
    let batch;
    publication.encodeFields(
      {
        queuePatch(_scene, value) {
          batch = value;
        },
        encodePendingPatch() {
          return null;
        }
      },
      {
        observeSubmission(observer) {
          aborted ? observer.aborted(new Error("abort")) : observer.submitted(Promise.resolve());
        }
      }
    );
    return batch ?? { frameId: frame };
  };
  return {
    asset,
    scene,
    set,
    publication,
    commit,
    fields,
    leases,
    async dispose() {
      await publication.dispose(Promise.resolve());
      set.dispose();
      asset.release();
      await asset.released;
    }
  };
}

test("view demand changes readiness without deleting known authored rows or physical lineage", async () => {
  const f = fixture();
  try {
    f.set.addMany(new Float32Array([...mat4.create(), ...mat4.create(), ...mat4.create()]));
    await f.publication.prepare();
    const first = await f.publication.build(() => 1);
    f.commit(first);
    await f.publication.prepare(false, false);
    const dormant = await f.publication.build(() => 2);
    assert.equal(dormant.source.count, 3);
    assert.ok(dormant.source.flags.every((flags) => (flags & GPU_INSTANCE_FLAGS.GeometryPending) !== 0));
    assert.deepEqual([...dormant.retained], [0, 1, 2]);
    f.commit(dormant);
    await f.publication.prepare();
    const restored = await f.publication.build(() => 3);
    assert.equal(restored.source.count, 3);
    assert.ok(restored.source.flags.every((flags) => (flags & GPU_INSTANCE_FLAGS.GeometryPending) === 0));
    assert.deepEqual([...restored.retained], [0, 1, 2]);
    f.commit(restored);
  } finally { await f.dispose(); }
});

test("a command abort is distinct from a newer authored publication", async () => {
  const f = fixture();
  try {
    f.set.addMany(mat4.create());
    await f.publication.prepare();
    const aborted = await f.publication.build(() => 1);
    assert.equal(aborted.isSuperseded(), false);
    f.commit(aborted, true);
    assert.equal(aborted.isCurrent(), false);
    assert.equal(aborted.isSuperseded(), false, "release must not trigger an endless authoring retry");
    f.set.addMany(mat4.create());
    assert.equal(aborted.isSuperseded(), true);
    await f.publication.prepare();
    const retry = await f.publication.build(() => 2);
    assert.equal(retry.source.count, 2);
    f.commit(retry);
  } finally {
    await f.dispose();
  }
});

test("recovery demand replays CPU identities within current membership without preloading the world", () => {
  const directory = new WorldModelDirectory(directoryDevice(), () => {});
  const content = () => ({ identity: {}, retain: () => () => {} });
  const first = content(),
    second = content(),
    retired = content();
  try {
    directory.restoreDemand(new Set([second.identity, retired.identity]));
    directory.publish(
      [first, second].map((value, i) => ({
        key: String(i),
        content: value,
        transform: mat4.create(),
        flags: 7
      }))
    );
    assert.equal(directory.explicitPreload, false);
    assert.equal(directory.demandKnown, true);
    assert.deepEqual([...directory.demandedContents()], [second]);
    assert.throws(() => directory.restoreDemand(new Set()), /precede/);
  } finally {
    directory.destroy();
  }
});

test("directory deltas retain stable model slots and upload only changed or moved rows within capacity", async () => {
  const gpu = directoryDevice(), writes = [], buffers = [];
  const allocate = gpu.createBuffer;
  gpu.createBuffer = descriptor => { const buffer = allocate(descriptor); buffers.push(buffer); return buffer; };
  gpu.queue.writeBuffer = (buffer, offset, bytes) => writes.push({ buffer, offset, bytes: bytes.byteLength });
  const directory = new WorldModelDirectory(gpu, () => {});
  let retained = 0;
  const content = () => ({ identity: {}, retain() { retained++; return () => retained--; } });
  const first = content(), second = content();
  const row = (key, value, x = 0) => ({ key, content: value, transform: mat4.fromTranslation(mat4.create(), [x, 0, 0]), flags: 7 });
  try {
    directory.publish(Array.from({ length: 128 }, (_, index) => row(String(index), index % 2 ? first : second)));
    assert.equal(retained, 2);
    const count = buffers.length, storage = buffers.at(-1);
    writes.length = 0;
    directory.patch([row("51", first, 10)], []);
    assert.equal(buffers.length, count);
    assert.equal(writes.reduce((sum, value) => sum + value.bytes, 0), 32);
    assert.equal(writes[0].buffer, storage);
    writes.length = 0;
    directory.patch([], ["2"]);
    assert.equal(writes.reduce((sum, value) => sum + value.bytes, 0), 32);
    assert.equal(directory.evidence().authoredRows, 127);
    assert.equal(directory.modelCount, 2);
  } finally { directory.destroy(); }
  await Promise.resolve();
  assert.equal(retained, 0);
});

test("directory replacement at the model slot limit uses released slots without rejecting complete membership", () => {
  const directory = new WorldModelDirectory(directoryDevice(), () => {});
  const contents = Array.from({ length: 65536 }, () => ({ identity: {}, retain: () => () => {} }));
  const matrix = mat4.create();
  try {
    directory.publish(contents.map((content, index) => ({ key: String(index), content, transform: matrix, flags: 7 })));
    const replacement = { identity: {}, retain: () => () => {} };
    directory.patch([{ key: "0", content: replacement, transform: matrix, flags: 7 }], []);
    assert.equal(directory.modelCount, 65536);
    assert.equal(directory.contains(contents[0].identity), false);
    assert.equal(directory.contains(replacement.identity), true);
    assert.throws(() => directory.patch([{ key: "extra", content: contents[0], transform: matrix, flags: 7 }], []), /slot capacity/);
    assert.equal(directory.modelCount, 65536);
  } finally { directory.destroy(); }
});

test("one source owner publishes compact models and arbitrary typed producers with stable hole repair", async () => {
  const f = fixture();
  const model = f.asset.instantiate();
  try {
    const matrices = new Float32Array(5 * 16);
    for (let i = 0; i < 5; i++) matrices.set(mat4.fromTranslation(mat4.create(), [i, 0, 0]), i * 16);
    const ids = f.set.addMany(matrices);
    const external = {
      get generation() {
        return f.set.generation;
      },
      get revision() {
        return f.set.revision;
      },
      get disposed() {
        return f.set.disposed;
      },
      snapshot: () => f.set.snapshot(),
      changesSince: (r) => f.set.changesSince(r)
    };
    f.scene.remove(f.set);
    f.scene.add(external, model);
    await f.publication.prepare();
    const first = await f.publication.build(() => 0);
    assert.equal(first.source.count, 6);
    f.commit(first);
    f.set.removeMany(ids.subarray(2, 3));
    await f.publication.prepare();
    const next = await f.publication.build(() => 1);
    assert.equal(next.source.count, 5);
    assert.equal([...next.retained].filter((old, i) => old !== i).length, 1);
    assert.equal(new Set(next.retained).size, 5);
    f.commit(next);
    assert.equal(f.leases.length, 1, "compact and typed producers share the same content lease");
  } finally {
    f.scene.remove(model);
    model.dispose();
    await f.dispose();
  }
});

test("a middle removal has a complete sparse edit domain and abort restores rows, columns and motion", async () => {
  const f = fixture();
  try {
    const matrices = new Float32Array(128 * 16);
    for (let index = 0; index < 128; index++)
      matrices.set(mat4.fromTranslation(mat4.create(), [index, 0, 0]), index * 16);
    const ids = f.set.addMany(matrices);
    await f.publication.prepare();
    const first = await f.publication.build(() => 1);
    f.commit(first);
    const storage = first.source.currentTransforms.buffer;
    const baseline = first.source.currentTransforms.slice();
    f.set.removeMany(ids.subarray(2, 3));
    await f.publication.prepare();
    const removed = await f.publication.build(() => 2);
    const delta = geometrySceneDelta(removed.source);
    assert.deepEqual(delta.edits, [{ index: 2, previous: 127, changed: false }]);
    assert.deepEqual([...delta.removed], [2]);
    assert.equal(delta.changed.length, 0);
    assert.equal(removed.source.currentTransforms.buffer, storage);
    assert.equal(removed.source.materials, first.source.materials);
    assert.equal(removed.source.geometryProfiles, first.source.geometryProfiles);
    assert.equal(delta.appearanceUnchanged, true, "instance membership does not invalidate native appearance");
    assert.equal(removed.source.currentTransforms[2 * 16 + 12], 127);
    f.commit(removed, true);
    assert.deepEqual(
      first.source.currentTransforms,
      baseline,
      "aborting must restore the aliased committed columns"
    );
    await f.publication.prepare();
    const retry = await f.publication.build(() => 3);
    assert.equal(retry.source.count, 127);
    assert.deepEqual(geometrySceneDelta(retry.source).edits, delta.edits);
    f.commit(retry);
    f.set.setTransforms(ids.subarray(50, 51), mat4.fromTranslation(mat4.create(), [500, 0, 0]));
    const update = f.fields(4);
    assert.equal(
      update.transforms.indices[0],
      50,
      "unaffected dense ordinals must survive hole repair and retry"
    );
    assert.equal(retry.source.currentTransforms[50 * 16 + 12], 500);
  } finally {
    await f.dispose();
  }
});

test("sparse column receipt rejects lost coverage, duplicate sources and implicit newborn rows", () => {
  const owner = new GeometryPublicationColumns();
  const initial = owner.beginDelta(
    3,
    [0, 1, 2].map((index) => ({ index, previous: -1, changed: true })),
    new Uint32Array()
  );
  initial.commit();
  assert.throws(
    () => owner.beginDelta(3, [{ index: 0, previous: 1, changed: false }], new Uint32Array()),
    /collides/
  );
  assert.throws(() => owner.beginDelta(2, [], new Uint32Array([0])), /incomplete/);
  assert.throws(
    () => owner.beginDelta(4, [{ index: 0, previous: -1, changed: true }], new Uint32Array()),
    /initialization/
  );
  owner.clear();
});

test("newborn and moved motion settle once on a later successful sample; abort preserves the pending baseline", async () => {
  const f = fixture();
  try {
    const ids = f.set.addMany(mat4.create());
    await f.publication.prepare();
    f.commit(await f.publication.build(() => 5));
    assert.equal(f.fields(5).transforms, undefined, "same logical frame must retain newborn invalid motion");
    assert.deepEqual([...f.fields(6, true).transforms.indices], [0]);
    assert.deepEqual([...f.fields(6).transforms.indices], [0], "aborted settling must retry");
    assert.equal(f.fields(7).transforms, undefined, "steady instances do not upload every frame");
    f.set.setTransforms(ids, mat4.fromTranslation(mat4.create(), [2, 0, 0]));
    assert.equal(f.fields(8).transforms.transforms[12], 2);
    assert.equal(
      f.fields(8).transforms,
      undefined,
      "a same-frame recapture must not zero the previous sample"
    );
    assert.equal(f.fields(9).transforms.transforms[12], 2);
    assert.equal(f.fields(10).transforms, undefined);
  } finally {
    await f.dispose();
  }
});

test("capture failure clears pending state and a corrected source can prepare without acknowledging the failed candidate", async () => {
  const f = fixture();
  try {
    f.set.addMany(mat4.create());
    const external = {
      generation: 1,
      revision: 1,
      disposed: false,
      snapshot() {
        throw new Error("source capture failed");
      },
      changesSince() {
        throw new Error("unused");
      }
    };
    f.scene.add(external);
    await assert.rejects(f.publication.prepare(), /source capture failed/);
    assert.equal(f.publication.preparing, false);
    f.scene.remove(external);
    await f.publication.prepare();
    const candidate = await f.publication.build(() => 1);
    f.scene.remove(f.set);
    assert.equal(candidate.isCurrent(), false);
    f.commit(candidate, true);
    await f.publication.prepare();
    const empty = await f.publication.build(() => 1);
    assert.equal(empty.source.count, 0);
    empty.commitEmpty(Promise.resolve());
    assert.equal(f.publication.error, undefined);
  } finally {
    await f.dispose();
  }
});

test("a node withdrawn during a prepared structural candidate cannot survive in the light directory after abort", async () => {
  const f = fixture(), node = f.asset.instantiate();
  try {
    f.set.addMany(mat4.create());
    await f.publication.prepare();
    f.commit(await f.publication.build(() => 1));
    f.scene.add(node);
    await f.publication.prepare();
    const pending = await f.publication.build(() => 2);
    assert.equal(pending.source.count, 2);
    f.scene.remove(node);
    f.commit(pending, true);
    await f.publication.prepare();
    const retry = await f.publication.build(() => 3);
    assert.equal(retry.source.count, 1);
    assert.equal(f.publication.modelDirectory.evidence().authoredRows, 1);
    f.commit(retry);
  } finally { node.dispose(); await f.dispose(); }
});

test("publication motion uses the submit frame after asynchronous preparation", async () => {
  const f = fixture();
  try {
    f.set.addMany(mat4.create());
    await f.publication.prepare();
    let frame = 4;
    const candidate = await f.publication.build(() => frame);
    frame = 9;
    f.commit(candidate);
    assert.equal(f.fields(9).transforms, undefined);
    assert.deepEqual([...f.fields(10).transforms.indices], [0]);
    assert.equal(f.fields(11).transforms, undefined);
  } finally {
    await f.dispose();
  }
});

test("old-world motion settles without admitting a pending structural placement", async () => {
  const f = fixture();
  try {
    f.set.addMany(mat4.create());
    await f.publication.prepare();
    f.commit(await f.publication.build(() => 3));
    f.set.addMany(mat4.fromTranslation(mat4.create(), [7, 0, 0]));
    assert.equal(f.publication.captureFields(4), false);
    assert.deepEqual([...f.fields(4, true, true).transforms.indices], [0]);
    assert.deepEqual([...f.fields(4, false, true).transforms.indices], [0]);
    assert.equal(f.fields(5, false, true).transforms, undefined);
    assert.equal(f.publication.captureFields(5), false, "motion settling cannot acknowledge new membership");
    await f.publication.prepare();
    const candidate = await f.publication.build(() => 5);
    assert.equal(candidate.source.count, 2);
  } finally {
    await f.dispose();
  }
});

test("loading intent does not starve complete arrivals, but returning demand cannot drop published coverage", async () => {
  const f = fixture();
  try {
    f.set.addMany(mat4.create());
    await f.publication.prepare();
    const arrival = await f.publication.build(() => 1);
    f.publication.modelDirectory.preloadAll(false);
    assert.equal(arrival.isCurrent(), true,
      "a view-demand change cannot invalidate an otherwise complete authored Model batch");
    f.commit(arrival);
    assert.equal(f.publication.dirty, true, "new intent must still be serviced after this commit");

    await f.publication.prepare(true, false);
    const eviction = await f.publication.build(() => 2);
    assert.equal(eviction.source.count, 1, "authored membership remains complete while readiness changes");
    assert.ok(eviction.source.flags[0] & GPU_INSTANCE_FLAGS.GeometryPending);
    f.publication.modelDirectory.preloadAll(true);
    assert.equal(eviction.isCurrent(), false,
      "a frozen eviction cannot remove an already drawn Model that becomes required again");
    f.commit(eviction, true);
    assert.equal(eviction.isSuperseded(), true,
      "row rollback cannot erase the frozen demand supersession witness or stop automatic retry");
    await f.publication.prepare();
    const retry = await f.publication.build(() => 3);
    assert.equal(retry.source.count, 1);
    f.commit(retry);
  } finally { await f.dispose(); }
});
