import assert from "node:assert/strict";
import test from "node:test";
import { mat4 } from "gl-matrix";
import { InstanceSet } from "../../.test-dist/scene/InstanceSet.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Node3D } from "../../.test-dist/scene/Node3D.js";
import { captureRenderSource } from "../../.test-dist/scene/RenderSource.js";
import { ModelAsset } from "../../.test-dist/assets/ModelAsset.js";
import { ModelDefinition } from "../../.test-dist/assets/ModelDefinition.js";
import { canonicalizeSceneGeometryV1 } from "../../.test-dist/assets/geometry-product/SceneGeometryCanonicalizerV1.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";

function fixture() {
  let releases = 0;
  const definition = new ModelDefinition({
    nodes: [{ id: 0, parentId: null, localMatrix: mat4.create() }],
    primitives: [{ nodeId: 0, geometryIndex: 0, materialSlot: 0 }],
    materials: [{ materialIndex: 0, alphaMode: "OPAQUE", doubleSided: false }]
  });
  const asset = ModelAsset.from(definition, {
    store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 }),
    task: { provider: { async *revisions() {} }, finish: async () => {}, release() {} },
    release() {
      releases++;
    }
  });
  return { asset, releases: () => releases };
}
function matrices(count, x = 0) {
  const result = new Float32Array(count * 16);
  for (let i = 0; i < count; i++) {
    result.set(mat4.fromTranslation(mat4.create(), [x + i, i % 7, 0]), i * 16);
  }
  return result;
}

test("100k placements share one model and 100 edits yield only 100 owned records per reader", async () => {
  const { asset, releases } = fixture();
  const regions = Array.from({ length: 10 }, () => new InstanceSet(asset));
  const handles = regions.map((region, i) => region.addMany(matrices(10_000, i * 10_000)));
  const revisions = regions.map((region) => region.revision);
  assert.equal(
    regions.reduce((n, region) => n + region.count, 0),
    100_000
  );
  assert.ok(regions.every((region) => region.snapshot().models[0].definition === asset.definition));
  assert.ok(regions.every((region) => !("children" in region) && !("root" in region)));

  const region = regions[2];
  const input = matrices(100, 500_000);
  region.setTransforms(handles[2].subarray(0, 100), input);
  input.fill(0);
  const first = region.changesSince(revisions[2]);
  const second = region.changesSince(revisions[2]);
  assert.equal(first.kind, "delta");
  assert.equal(first.upserts.ids.length, 100);
  assert.equal(first.upserts.transforms.length, 1600);
  assert.equal(first.upserts.transforms[12], 500_000);
  first.upserts.transforms.fill(0);
  assert.equal(second.upserts.transforms[12], 500_000);
  assert.equal(region.changesSince(region.revision).upserts.ids.length, 0);

  const untouched = regions[9].snapshot();
  regions[4].dispose();
  assert.equal(
    regions.reduce((n, value) => n + value.count, 0),
    90_000
  );
  assert.deepEqual(regions[9].snapshot().ids, untouched.ids);
  assert.deepEqual(regions[9].snapshot().transforms, untouched.transforms);
  assert.equal(regions[4].evidence().arrayBytes, 0);
  asset.release();
  assert.equal(releases(), 0);
  for (const value of regions) value.dispose();
  await asset.released;
  assert.equal(releases(), 1);
});

test("non-tail removal compacts storage without changing live IDs, and reuse rejects stale IDs", async () => {
  const { asset } = fixture();
  const set = new InstanceSet(asset, { maxInstances: 8 });
  const ids = set.addMany(matrices(8));
  set.removeMany(Float64Array.of(ids[1], ids[3], ids[1]));
  assert.equal(set.count, 6);
  assert.throws(() => set.setTransforms(Float64Array.of(ids[1]), matrices(1)), /stale/);
  const next = set.addMany(matrices(2, 100));
  assert.equal(set.count, 8);
  assert.ok(next.every((id) => !ids.includes(id)));
  for (const id of [ids[0], ids[2], ids[4], ids[5], ids[6], ids[7]]) {
    const snapshot = set.snapshot();
    assert.equal(snapshot.transforms[snapshot.ids.indexOf(id) * 16 + 12], id - 1);
  }
  set.dispose();
  asset.release();
  await asset.released;
});

test("ID generation is not truncated at u32, repeated unload/reload bounds array capacity", async () => {
  const { asset } = fixture();
  const set = new InstanceSet(asset, { historyCapacity: 4 });
  let id;
  const matrix = matrices(1);
  for (let i = 0; i < 4100; i++) {
    id = set.addMany(matrix)[0];
    if (i < 4099) set.removeMany(Float64Array.of(id));
  }
  assert.ok(id > 0xffffffff);
  assert.ok(Number.isSafeInteger(id));
  assert.equal(set.snapshot().ids[0], id);
  assert.ok(set.evidence().capacity <= 16);
  assert.ok(set.evidence().historyBytes <= 4 * 8);
  assert.throws(() => set.removeMany(Float64Array.of(1)), /stale/);
  set.dispose();
  asset.release();
  await asset.released;
});

test("bulk edits validate all IDs and matrices atomically; duplicates use the final value", async () => {
  const { asset } = fixture();
  const set = new InstanceSet(asset, { maxInstances: 4 });
  const ids = set.addMany(matrices(3));
  const original = set.snapshot();
  assert.throws(() => set.setTransforms(Float64Array.of(ids[0], 99), matrices(2, 20)), /stale/);
  assert.throws(() => set.removeMany(Float64Array.of(ids[0], 99)), /stale/);
  assert.throws(() => set.setFlags(ids.subarray(0, 2), Uint32Array.of(0, 1 << 7)), /non-authoring/);
  const malformed = matrices(2);
  malformed[31] = 0;
  assert.throws(() => set.setTransforms(ids.subarray(0, 2), malformed), /affine/);
  const overflow = matrices(2);
  overflow[3] = Infinity;
  assert.throws(() => set.addMany(overflow), /capacity|finite/);
  assert.equal(set.revision, original.revision);
  assert.deepEqual(set.snapshot().transforms, original.transforms);
  set.setTransforms(Float64Array.of(ids[1], ids[1]), matrices(2, 100));
  const snapshot = set.snapshot();
  assert.equal(snapshot.transforms[snapshot.ids.indexOf(ids[1]) * 16 + 12], 101);
  set.dispose();
  asset.release();
  await asset.released;
});

test("bounded history requests a snapshot and independent read cursors never consume each other", async () => {
  const { asset } = fixture();
  const set = new InstanceSet(asset, { historyCapacity: 2 });
  const ids = set.addMany(matrices(3));
  assert.equal(set.changesSince(0).kind, "snapshot-required");
  const from = set.revision;
  set.setTransforms(Float64Array.of(ids[0]), matrices(1, 50));
  const delta = set.changesSince(from);
  set.removeMany(Float64Array.of(ids[1]));
  assert.equal(delta.upserts.ids.length, 1);
  assert.equal(delta.upserts.transforms[12], 50);
  assert.deepEqual(set.changesSince(from).removed, Float64Array.of(ids[1]));
  set.setTransforms(Float64Array.of(ids[0]), matrices(1, 60));
  assert.equal(set.changesSince(from).kind, "snapshot-required");
  assert.equal(set.changesSince(-1).kind, "snapshot-required");
  assert.equal(set.changesSince(set.revision + 1).kind, "snapshot-required");
  set.dispose();
  asset.release();
  await asset.released;
});

test("captured content survives source/application release; invalid external columns do not leak leases", async () => {
  const { asset, releases } = fixture();
  const set = new InstanceSet(asset);
  set.addMany(matrices(1));
  const captured = captureRenderSource(set);
  set.dispose();
  asset.release();
  assert.equal(captured.snapshot.models[0].definition.primitives.length, 1);
  assert.equal(releases(), 0);
  captured.release();
  captured.release();
  await asset.released;
  assert.equal(releases(), 1);
  assert.throws(() => set.addMany(matrices(0)), /disposed/);
  assert.throws(() => captureRenderSource(set), /disposed/);

  const other = fixture();
  const source = new InstanceSet(other.asset);
  source.addMany(matrices(2));
  const external = {
    generation: 1,
    revision: 1,
    disposed: false,
    snapshot() {
      const snapshot = source.snapshot();
      return { ...snapshot, ids: Float64Array.of(1, 1) };
    }
  };
  assert.throws(() => captureRenderSource(external), /duplicate/);
  external.snapshot = () => ({ ...source.snapshot(), modelIndices: Uint32Array.of(0, 4) });
  assert.throws(() => captureRenderSource(external), /out of range/);
  external.snapshot = () => {
    external.revision++;
    return source.snapshot();
  };
  assert.throws(() => captureRenderSource(external), /changed/);
  source.dispose();
  other.asset.release();
  await other.asset.released;
});

test("Scene membership is independent across readers, disposal withdraws without disposing content or Nodes", async () => {
  const { asset } = fixture();
  const set = new InstanceSet(asset);
  const node = new Node3D();
  const a = new Scene(),
    b = new Scene();
  set.addMany(matrices(2));
  a.add(node, set);
  b.add(set);
  assert.equal(a.sources[0], set);
  assert.equal(b.sources[0], set);
  assert.throws(
    () => canonicalizeSceneGeometryV1(a),
    /unified source publisher/,
    "the unfinished ordinary publisher must reject bulk sources rather than silently omit them"
  );
  assert.equal(a.nodeCount, 2);
  a.remove(set);
  assert.equal(a.sources.length, 0);
  assert.equal(b.sources.length, 1);
  assert.equal(set.disposed, false);
  a.add(set);
  a.dispose();
  a.dispose();
  assert.equal(a.disposed, true);
  assert.equal(node.parent, null);
  assert.equal(set.disposed, false);
  assert.equal(b.sources.length, 1);
  assert.throws(() => a.add(set), /disposed/);
  b.add(node);
  set.dispose();
  assert.equal(b.sources.length, 0);
  b.dispose();
  asset.release();
  await asset.released;
});

test("content cache identity follows shared ownership rather than a handle, definition or URL spelling", async () => {
  const { asset } = fixture();
  const handle = asset.acquire();
  const model = asset.instantiate();
  const independent = ModelAsset.from(asset.definition, {
    store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 }),
    task: { provider: { async *revisions() {} }, finish: async () => {}, release() {} },
    release() {}
  });
  assert.equal(asset._contentIdentity, handle._contentIdentity);
  assert.equal(model._contentIdentity, handle._contentIdentity);
  assert.notEqual(independent._contentIdentity, handle._contentIdentity);
  asset.release();
  assert.throws(() => asset._contentIdentity, /released/);
  model.dispose();
  handle.release();
  independent.release();
  await Promise.all([asset.released, independent.released]);
});
