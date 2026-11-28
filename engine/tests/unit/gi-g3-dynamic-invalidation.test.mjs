import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_CACHE_INFLUENCE_RADIUS_M,
  GI_DIRTY_BOX_KIND_MATERIAL,
  GI_DIRTY_BOX_KIND_TRANSFORM,
  GI_DIRTY_BOX_LIMIT,
  GI_DYNAMIC_PATCH_THRESHOLD,
  GI_DYNAMIC_WINDOW_SERIALS,
  GiDynamicClassifier,
  giMergeDirtyBoxes,
  giPackDirtyBoxes,
} from "../../.test-dist/render/gi/GiDynamicClassifier.js";
import { GiChangeSources } from "../../.test-dist/render/gi/GiChangeSources.js";

test("G3a GiDynamicClassifier: single rigid move emits 1 local box without dynamic promotion", () => {
  const clf = new GiDynamicClassifier();
  const res = clf.observe(10, {
    kind: "ok",
    fromRevision: 1,
    toRevision: 2,
    entries: [{
      revision: 2,
      physicalSlot: 7,
      kind: "transform",
      oldWorldAabb: [0, 0, 0, 1, 1, 1],
      newWorldAabb: [2, 0, 0, 3, 1, 1],
    }],
  });
  assert.equal(res.requiresFullClear, false);
  assert.equal(res.needsInPlaceRefresh, true);
  assert.equal(res.dirtyBoxes.length, 1);
  assert.deepEqual(res.dirtyBoxes[0].min, [0, 0, 0]);
  assert.deepEqual(res.dirtyBoxes[0].max, [3, 1, 1]);
  assert.equal(res.dirtyBoxes[0].kind, GI_DIRTY_BOX_KIND_TRANSFORM);
  assert.equal(res.dirtyBoxes[0].influenceRadius, GI_CACHE_INFLUENCE_RADIUS_M);
  assert.equal(clf.isDynamic(7), false);
  assert.equal(res.dynamicCount, 0);
});

test("G3a GiDynamicClassifier: continuous motion promotes at N_dyn, silences churn, then demotes after W silent serials", () => {
  const clf = new GiDynamicClassifier();
  let totalBoxesAfterPromotion = 0;
  for (let s = 1; s <= 120; s++) {
    const res = clf.observe(s, {
      kind: "ok",
      fromRevision: s,
      toRevision: s + 1,
      entries: [{
        revision: s + 1,
        physicalSlot: 42,
        kind: "transform",
        oldWorldAabb: [s - 1, 0, 0, s, 1, 1],
        newWorldAabb: [s, 0, 0, s + 1, 1, 1],
      }],
    });
    assert.equal(res.requiresFullClear, false);
    if (s === GI_DYNAMIC_PATCH_THRESHOLD) {
      assert.equal(clf.isDynamic(42), true);
      assert.equal(res.maskDirty, true);
      assert.equal(res.dirtyBoxes.length, 1, "promotion emits 1 removal box");
    } else if (s > GI_DYNAMIC_PATCH_THRESHOLD) {
      assert.equal(clf.isDynamic(42), true);
      assert.equal(res.maskDirty, false);
      totalBoxesAfterPromotion += res.dirtyBoxes.length;
    }
  }
  assert.equal(totalBoxesAfterPromotion, 0, "already-dynamic motion must emit 0 dirty boxes");
  assert.equal(clf.promotions, 1);
  assert.equal(clf.demotions, 0);

  // Stop moving for W - 1 serials: still dynamic.
  for (let s = 121; s < 120 + GI_DYNAMIC_WINDOW_SERIALS; s++) {
    const res = clf.observe(s, { kind: "ok", fromRevision: 121, toRevision: 121, entries: [] });
    assert.equal(clf.isDynamic(42), true);
    assert.equal(res.dirtyBoxes.length, 0);
  }
  // At serial 120 + W: demotes back to static and emits 1 restore box.
  const restore = clf.observe(120 + GI_DYNAMIC_WINDOW_SERIALS, { kind: "ok", fromRevision: 121, toRevision: 121, entries: [] });
  assert.equal(clf.isDynamic(42), false);
  assert.equal(restore.maskDirty, true);
  assert.equal(restore.dirtyBoxes.length, 1);
  assert.equal(clf.demotions, 1);
});

test("G3a GiDynamicClassifier: material patch emits MATERIAL box; structural/overflow forces full clear", () => {
  const clf = new GiDynamicClassifier();
  const mat = clf.observe(5, {
    kind: "ok",
    fromRevision: 1,
    toRevision: 2,
    entries: [{
      revision: 2,
      physicalSlot: 3,
      kind: "material",
      oldWorldAabb: [-1, 0, -1, 1, 2, 1],
      newWorldAabb: [-1, 0, -1, 1, 2, 1],
    }],
  });
  assert.equal(mat.requiresFullClear, false);
  assert.equal(mat.dirtyBoxes.length, 1);
  assert.equal(mat.dirtyBoxes[0].kind, GI_DIRTY_BOX_KIND_MATERIAL);

  const structural = clf.observe(6, {
    kind: "ok",
    fromRevision: 2,
    toRevision: 3,
    entries: [{ revision: 3, physicalSlot: 0, kind: "structural", oldWorldAabb: null, newWorldAabb: null }],
  });
  assert.equal(structural.requiresFullClear, true);

  const overflow = clf.observe(7, { kind: "overflow", fromRevision: 3, toRevision: 3000 });
  assert.equal(overflow.requiresFullClear, true);
});

test("G3a giMergeDirtyBoxes & giPackDirtyBoxes enforce N_box=64 bound and preserve containment", () => {
  const raw = [];
  for (let i = 0; i < 150; i++) {
    raw.push({
      min: [i * 0.5, 0, 0],
      max: [i * 0.5 + 0.4, 1, 1],
      kind: i % 5 === 0 ? GI_DIRTY_BOX_KIND_MATERIAL : GI_DIRTY_BOX_KIND_TRANSFORM,
      influenceRadius: GI_CACHE_INFLUENCE_RADIUS_M,
    });
  }
  const { boxes, merges } = giMergeDirtyBoxes(raw, GI_DIRTY_BOX_LIMIT);
  assert.equal(boxes.length, GI_DIRTY_BOX_LIMIT);
  assert.equal(merges, 150 - GI_DIRTY_BOX_LIMIT);
  // Every input box must be contained in at least one merged output box.
  for (const r of raw) {
    const covered = boxes.some(
      (b) =>
        b.min[0] <= r.min[0] + 1e-6 && b.max[0] >= r.max[0] - 1e-6 &&
        b.min[1] <= r.min[1] + 1e-6 && b.max[1] >= r.max[1] - 1e-6 &&
        b.min[2] <= r.min[2] + 1e-6 && b.max[2] >= r.max[2] - 1e-6
    );
    assert.equal(covered, true);
  }
  const packed = giPackDirtyBoxes(boxes);
  assert.equal(packed.count, GI_DIRTY_BOX_LIMIT);
  assert.equal(packed.data.byteLength, GI_DIRTY_BOX_LIMIT * 32);
});

test("G3a GiChangeSources (anchor A1): localGeometryOnly sets geometryLocal without incrementing clears", () => {
  const cs = new GiChangeSources();
  const base = {
    sunDirection: [0, 1, 0],
    sunIrradiance: [1, 1, 1],
    environmentEpoch: 1,
    physical: false,
    lightEpoch: 1,
    materialIdentity: 1,
    materialRevision: 1,
    contentRevision: 1,
    leaseSerial: 1,
  };
  assert.equal(cs.observe(base).cold, true);
  const localEv = cs.observe({ ...base, contentRevision: 2, localGeometryOnly: true });
  assert.equal(localEv.geometry, true);
  assert.equal(localEv.geometryLocal, true);
  assert.equal(localEv.clear, false);
  assert.equal(cs.counters.clears, 0);

  const fullEv = cs.observe({ ...base, contentRevision: 3, localGeometryOnly: false });
  assert.equal(fullEv.geometry, true);
  assert.equal(fullEv.geometryLocal, false);
  assert.equal(fullEv.clear, true);
  assert.equal(cs.counters.clears, 1);
});
