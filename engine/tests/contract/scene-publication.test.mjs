import assert from "node:assert/strict";
import test from "node:test";
import { mat4 } from "gl-matrix";
import { ScenePublication, ScenePublicationSupersededError } from "../../.test-dist/gpu/ScenePublication.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { InstanceSet } from "../../.test-dist/scene/InstanceSet.js";
import { modelGeometryContent } from "../../.test-dist/scene/ModelInstance.js";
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
import { StartupViewAdmission } from "../../.test-dist/render/StartupViewAdmission.js";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 };

test("first-view sphere admission retains a sheared sphere intersecting the clipping plane", () => {
  const frustum = new Float32Array(24);
  frustum[0] = 1;
  const admission = new StartupViewAdmission({ update() {}, frustum }, 0);
  const transform = mat4.create();
  transform[4] = 1;
  transform[12] = -1.3;
  assert.equal(admission.intersectsBounds(transform, [0, 0, 0, 1]), true);
  transform[12] = -1.5;
  assert.equal(admission.intersectsBounds(transform, [0, 0, 0, 1]), false);
});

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
    Uint8Array.from({ length: 65 }, (_, i) => Number(i >= 2)),
  );
  assert.notEqual(grow.columns.geometryIndices.buffer, storage);
  grow.columns.geometryIndices[0] = 999;
  grow.abort();
  assert.deepEqual([...tail.columns.geometryIndices], [11, 30]);
  owner.clear();
  assert.equal(owner.evidence().bytes, 0);
});

function fixture(deferredReady = false, boundsSphere) {
  const material = new StandardMaterial();
  const definition = new ModelDefinition({
    nodes: [{ id: 0, parentId: null, localMatrix: mat4.create() }],
    primitives: [{ nodeId: 0, geometryIndex: 0, materialSlot: 0, ...(boundsSphere ? { boundsSphere } : {}) }],
    materials: [{ materialIndex: 0, alphaMode: "OPAQUE", doubleSided: false }],
  });
  const asset = ModelAsset.from(definition, {
    store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 }),
    task: { provider: { async *revisions() {} }, finish: async () => {}, release() {} },
    release() {},
  });
  const descriptor = triangleProductFixture().descriptor;
  const part = {
    shard: {
      descriptor,
      assetCount: 1,
      assetReferenceBegin: 0,
      productTableSlot: 1,
      productGeneration: 1,
      residency: {},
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
          hasTangent: false,
        },
      ],
    },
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
        },
      };
      if (deferredReady) {
        let finish;
        lease.ready = new Promise(resolve => finish = resolve);
        lease.complete = false;
        lease.finishReady = () => { lease.complete = true; lease.onChanged.emit(); finish(); };
      }
      leases.push(lease);
      return lease;
    },
  };
  const scene = new Scene(),
    set = new InstanceSet(asset);
  const publication = new ScenePublication(scene, content);
  scene.add(set);
  const commit = (candidate, aborted = false) =>
    candidate.commit({
      gpuDone: Promise.resolve(),
      observeSubmission(observer) {
        aborted ? observer.aborted(new Error("abort")) : observer.submitted(Promise.resolve());
      },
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
        },
      },
      {
        observeSubmission(observer) {
          aborted ? observer.aborted(new Error("abort")) : observer.submitted(Promise.resolve());
        },
      },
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
    },
  };
}

test("incremental preparation retains complete coarse rows and leases across view changes", async () => {
  const f = fixture();
  try {
    f.set.addMany(new Float32Array([...mat4.create(), ...mat4.create(), ...mat4.create()]));
    await f.publication.prepare();
    f.commit(await f.publication.build(() => 1));
    const acquired = f.leases.length;
    for (let frame = 2; frame < 5; frame++) {
      await f.publication.prepare(true, false);
      const next = await f.publication.build(() => frame);
      assert.equal(next.source.count, 3);
      assert.ok(next.source.flags.every((flags) => !(flags & GPU_INSTANCE_FLAGS.GeometryPending)));
      assert.deepEqual([...next.retained], [0, 1, 2]);
      f.commit(next);
    }
    assert.equal(f.leases.length, acquired, "camera changes must not reacquire coarse Models");
    assert.equal(f.publication.pendingModels, 0);
    assert.equal(f.publication.dirty, false);
  } finally {
    await f.dispose();
  }
});

test("first-view admission preserves committed models and zero-budget preparation cannot admit a hidden sibling", async () => {
  const fixtures = Array.from({ length: 3 }, () => fixture(false, [0, 0, 0, 1]));
  const owner = fixtures[0];
  try {
    for (const [index, sibling] of fixtures.entries()) {
      sibling.set.addMany(mat4.fromTranslation(mat4.create(), [index * 10, 0, 0]));
      if (sibling !== owner) owner.scene.add(sibling.set);
    }
    await owner.publication.prepare(true, true, { intersectsBounds: (transform) => transform[12] === 0 });
    const first = await owner.publication.build(() => 1);
    assert.equal(first.source.count, 1);
    owner.commit(first);
    assert.equal(owner.publication.pendingModels, 2);
    await owner.publication.prepare(true, true, undefined, 0);
    const unchanged = await owner.publication.build(() => 2);
    assert.equal(unchanged.source.count, 1);
    owner.commit(unchanged);
    assert.equal(owner.publication.pendingModels, 2);
    await owner.publication.prepare(true, true, { intersectsBounds: (transform) => transform[12] === 10 });
    const secondView = await owner.publication.build(() => 3);
    assert.equal(secondView.source.count, 2);
    owner.commit(secondView);
    await owner.publication.prepare(true, true, undefined, 1);
    const remaining = await owner.publication.build(() => 4);
    assert.equal(remaining.source.count, 3);
    owner.commit(remaining);
    assert.equal(owner.publication.hasUnpublishedModels(), false);
  } finally {
    for (const sibling of fixtures.slice(1)) owner.scene.remove(sibling.set);
    for (const sibling of fixtures) await sibling.dispose();
  }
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

test("a new directory epoch reconstructs the complete authored coarse membership", () => {
  const directory = new WorldModelDirectory(() => {});
  const content = () => ({ identity: {}, retain: () => () => {} });
  const first = content(),
    second = content();
  try {
    directory.publish(
      [first, second].map((value, i) => ({
        key: String(i),
        content: value,
        transform: mat4.create(),
        flags: 7,
      })),
    );
    assert.equal(directory.isReady, true);
    assert.deepEqual(new Set(directory.coarseContents()), new Set([first, second]));
    assert.equal(directory.coarseIdentities.size, 2);
  } finally {
    directory.destroy();
  }
});

test("CPU membership deltas retain shared content once and fail atomically before release", async () => {
  let retained = 0;
  const directory = new WorldModelDirectory(() => {});
  const content = () => ({
    identity: {},
    retain() {
      retained++;
      return () => retained--;
    },
  });
  const first = content(),
    second = content();
  const row = (key, content) => ({ key, content, transform: mat4.create(), flags: 7 });
  try {
    directory.publish(Array.from({ length: 128 }, (_, i) => row(String(i), i % 2 ? first : second)));
    assert.equal(retained, 2);
    directory.patch([row("51", first)], ["2"]);
    assert.equal(directory.evidence().authoredRows, 127);
    assert.equal(directory.modelCount, 2);
    const broken = {
      identity: {},
      retain() {
        throw new Error("source retired");
      },
    };
    assert.throws(() => directory.patch([row("1", broken)], ["0"]), /source retired/);
    assert.equal(directory.evidence().authoredRows, 127);
    assert.equal(retained, 2);
    assert.equal(directory.contains(broken.identity), false);
  } finally {
    directory.destroy();
  }
  assert.equal(retained, 0);
});

test("directory replacement at the model slot limit uses released slots without rejecting complete membership", () => {
  const directory = new WorldModelDirectory(() => {});
  const contents = Array.from({ length: 65536 }, () => ({ identity: {}, retain: () => () => {} }));
  const matrix = mat4.create();
  try {
    directory.publish(
      contents.map((content, index) => ({ key: String(index), content, transform: matrix, flags: 7 })),
    );
    const replacement = { identity: {}, retain: () => () => {} };
    directory.patch([{ key: "0", content: replacement, transform: matrix, flags: 7 }], []);
    assert.equal(directory.modelCount, 65536);
    assert.equal(directory.contains(contents[0].identity), false);
    assert.equal(directory.contains(replacement.identity), true);
    assert.throws(
      () => directory.patch([{ key: "extra", content: contents[0], transform: matrix, flags: 7 }], []),
      /slot capacity/,
    );
    assert.equal(directory.modelCount, 65536);
  } finally {
    directory.destroy();
  }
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
      changesSince: (r) => f.set.changesSince(r),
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
    assert.equal(
      delta.appearanceUnchanged,
      true,
      "instance membership does not invalidate native appearance",
    );
    assert.equal(removed.source.currentTransforms[2 * 16 + 12], 127);
    f.commit(removed, true);
    assert.deepEqual(
      first.source.currentTransforms,
      baseline,
      "aborting must restore the aliased committed columns",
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
      "unaffected dense ordinals must survive hole repair and retry",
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
    new Uint32Array(),
  );
  initial.commit();
  assert.throws(
    () => owner.beginDelta(3, [{ index: 0, previous: 1, changed: false }], new Uint32Array()),
    /collides/,
  );
  assert.throws(() => owner.beginDelta(2, [], new Uint32Array([0])), /incomplete/);
  assert.throws(
    () => owner.beginDelta(4, [{ index: 0, previous: -1, changed: true }], new Uint32Array()),
    /initialization/,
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
      "a same-frame recapture must not zero the previous sample",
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
      },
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
  const f = fixture(),
    node = f.asset.instantiate();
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
  } finally {
    node.dispose();
    await f.dispose();
  }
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

test("complete arrival batches preserve previously published coarse coverage", async () => {
  const f = fixture();
  try {
    f.set.addMany(mat4.create());
    await f.publication.prepare();
    f.commit(await f.publication.build(() => 1));
    f.set.addMany(mat4.create());
    await f.publication.prepare(true, false);
    const arrival = await f.publication.build(() => 2);
    assert.equal(arrival.source.count, 2);
    assert.ok(arrival.source.flags.every((flags) => !(flags & GPU_INSTANCE_FLAGS.GeometryPending)));
    assert.equal(arrival.isCurrent(), true);
    f.commit(arrival);
    assert.equal(f.publication.pendingModels, 0);
  } finally {
    await f.dispose();
  }
});

test("source supersession during a yielded row build retains retry proof before a prepared result exists", async () => {
  const f = fixture();
  const clock = globalThis.performance;
  let tick = 0;
  try {
    f.set.addMany(Float32Array.from(Array.from({ length: 129 }, () => [...mat4.create()]).flat()));
    await f.publication.prepare();
    // Force the existing CPU slice boundary, then change real Scene authoring
    // while build has yielded. No prepared candidate has been returned yet.
    globalThis.performance = { now: () => (tick += 3) };
    const mutation = new Promise((resolve) =>
      setTimeout(() => {
        f.set.addMany(mat4.fromTranslation(mat4.create(), [7, 0, 0]));
        resolve();
      }, 0),
    );
    let failure;
    await assert.rejects(
      f.publication.build(() => 1),
      (error) => {
        failure = error;
        return error instanceof ScenePublicationSupersededError && error.isSuperseded();
      },
    );
    await mutation;
    f.publication.candidate.release();
    assert.equal(failure.isSuperseded(), true, "sparse rollback cannot erase the reason to retry");
    assert.equal(f.publication.error, undefined, "source supersession is not a terminal publication failure");
    globalThis.performance = clock;
    await f.publication.prepare();
    const retry = await f.publication.build(() => 2);
    assert.equal(retry.source.count, 130, "retry includes the real mutation without dropping existing rows");
    f.commit(retry);
  } finally {
    globalThis.performance = clock;
    await f.dispose();
  }
});

test("a newer source during yielded complete coarse arrival retries without terminal failure", async () => {
  const f = fixture(),
    other = fixture();
  const clock = globalThis.performance;
  let tick = 0;
  try {
    const matrices = Float32Array.from(Array.from({ length: 129 }, () => [...mat4.create()]).flat());
    f.set.addMany(matrices);
    await f.publication.prepare();
    f.commit(await f.publication.build(() => 1));
    other.set.addMany(matrices);
    f.scene.add(other.set);
    await f.publication.prepare(true, false);
    globalThis.performance = { now: () => (tick += 3) };
    const mutation = new Promise((resolve) =>
      setTimeout(() => {
        f.set.addMany(mat4.create());
        resolve();
      }, 0),
    );
    await assert.rejects(
      f.publication.build(() => 2),
      (error) => error instanceof ScenePublicationSupersededError && error.isSuperseded(),
    );
    await mutation;
    f.publication.candidate.release();
    assert.equal(f.publication.error, undefined);
    globalThis.performance = clock;
    await f.publication.prepare();
    const retry = await f.publication.build(() => 3);
    assert.equal(retry.source.count, 259);
    assert.ok([...retry.source.flags].every((flags) => !(flags & GPU_INSTANCE_FLAGS.GeometryPending)));
    f.commit(retry);
  } finally {
    globalThis.performance = clock;
    f.scene.remove(other.set);
    await f.dispose();
    await other.dispose();
  }
});

test("incremental arrival batching waits for complete Models and wakes on the final tail", async () => {
  const f = fixture(true), siblings = Array.from({ length: 31 }, () => fixture());
  try {
    f.set.addMany(mat4.create());
    for (const sibling of siblings) { sibling.set.addMany(mat4.create()); f.scene.add(sibling.set); }
    const pending = f.publication.prepare(true, false);
    assert.equal(f.leases.length, 32);
    f.leases[0].finishReady();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.publication.preparing, true, "one arrival cannot force a whole-world preparation");
    for (const lease of f.leases.slice(1)) lease.finishReady();
    await pending;
    const batch = await f.publication.build(() => 1);
    assert.equal(batch.source.count, 32);
    f.commit(batch);
    assert.equal(f.publication.pendingModels, 0);
    assert.equal(f.publication.arrivedModels.size, 0);
    assert.equal(f.publication.arrivalsChanged, undefined);
  } finally {
    for (const sibling of siblings) f.scene.remove(sibling.set);
    await f.dispose(); for (const sibling of siblings) await sibling.dispose();
  }
});

test("a bounded arrival tail progresses without a full batch and withdrawal cancels its wait", async () => {
  const f = fixture(true), sibling = fixture();
  try {
    f.set.addMany(mat4.create()); sibling.set.addMany(mat4.create()); f.scene.add(sibling.set);
    const pending = f.publication.prepare(true, false);
    f.leases[0].finishReady();
    await pending;
    const first = await f.publication.build(() => 1);
    assert.equal(first.source.count, 1, "publish one complete Model, never its incomplete sibling");
    f.commit(first);
    assert.equal(f.publication.pendingModels, 1);
    const waiting = f.publication.prepare(true, false);
    f.publication.cancelPreparation(new Error("source withdrawn"));
    await assert.rejects(waiting, /withdrawn/);
    assert.equal(f.publication.arrivalsChanged, undefined);
    assert.equal(f.publication.preparing, false);
  } finally { f.scene.remove(sibling.set); await f.dispose(); await sibling.dispose(); }
});

test("pending count is scoped to committed identities across equal-count replacement and retry", async () => {
  const owner = fixture(), sibling = fixture();
  try {
    owner.set.addMany(mat4.create());
    await owner.publication.prepare();
    owner.commit(await owner.publication.build(() => 1));
    assert.equal(owner.publication.pendingModels, 0);

    owner.scene.remove(owner.set);
    sibling.set.addMany(mat4.create());
    owner.scene.add(sibling.set);
    await owner.publication.prepare();
    const candidate = await owner.publication.build(() => 2);
    assert.equal(owner.publication.modelDirectory.modelCount, 1);
    assert.equal(owner.publication.pendingModels, 1);
    assert.equal(owner.publication.pendingModels, 1);
    owner.commit(candidate, true);
    assert.equal(owner.publication.pendingModels, 1, "aborted candidate cannot advance the published count");

    await owner.publication.prepare();
    owner.commit(await owner.publication.build(() => 3));
    assert.equal(owner.publication.pendingModels, 0);
    assert.equal(owner.publication.hasUnpublishedModels(), false);
  } finally {
    owner.scene.remove(sibling.set);
    await owner.dispose();
    await sibling.dispose();
  }
});
