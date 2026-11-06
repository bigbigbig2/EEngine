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
    acquire(content) {
      const release = content.retain();
      let released = false;
      const lease = {
        content,
        ready: Promise.resolve(),
        revision: 1,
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
  const publication = new ScenePublication(scene, content);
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
    return batch;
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
