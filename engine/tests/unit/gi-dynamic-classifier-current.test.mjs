import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_CACHE_INFLUENCE_RADIUS_M, GI_DIRTY_BOX_KIND_LOCAL_LIGHT, GI_DIRTY_BOX_KIND_MATERIAL,
  GI_DIRTY_BOX_KIND_TRANSFORM, GI_DIRTY_EVENT_TRANSFORM, GI_DIRTY_EVENT_MATERIAL, GI_DIRTY_EVENT_OCCLUDER_MOTION,
  GI_DYNAMIC_PATCH_THRESHOLD, GI_DYNAMIC_WINDOW_SERIALS, GI_RECENT_TRANSFORM_TTL_SERIALS,
  GiDynamicClassifier, giDirtyBoxEventMask,
} from "../../.test-dist/render/gi/GiDynamicClassifier.js";

function boxContainsBox(outer, inner, eps = 1e-5) {
  return (
    outer.min[0] <= inner.min[0] + eps &&
    outer.min[1] <= inner.min[1] + eps &&
    outer.min[2] <= inner.min[2] + eps &&
    outer.max[0] >= inner.max[0] - eps &&
    outer.max[1] >= inner.max[1] - eps &&
    outer.max[2] >= inner.max[2] - eps
  );
}

function pointInsideBox(p, box) {
  return (
    p[0] >= box.min[0] &&
    p[0] <= box.max[0] &&
    p[1] >= box.min[1] &&
    p[1] <= box.max[1] &&
    p[2] >= box.min[2] &&
    p[2] <= box.max[2]
  );
}

test("C2 / G3a GiDynamicClassifier: rigid move emits disjoint old and new AABBs without wiping the intermediate corridor", () => {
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
      newWorldAabb: [20, 0, 0, 21, 1, 1],
    }],
  });
  assert.equal(res.requiresFullClear, false);
  assert.equal(res.needsInPlaceRefresh, true);
  assert.equal(res.dirtyBoxes.length, 2, "disjoint rigid move must emit separate old and new AABBs");
  assert.deepEqual(res.dirtyBoxes[0].min, [0, 0, 0]);
  assert.deepEqual(res.dirtyBoxes[0].max, [1, 1, 1]);
  assert.deepEqual(res.dirtyBoxes[1].min, [20, 0, 0]);
  assert.deepEqual(res.dirtyBoxes[1].max, [21, 1, 1]);
  for (const b of res.dirtyBoxes) {
    assert.equal(b.kind, GI_DIRTY_BOX_KIND_TRANSFORM);
    assert.equal(giDirtyBoxEventMask(b), GI_DIRTY_EVENT_TRANSFORM);
    assert.equal(b.influenceRadius, GI_CACHE_INFLUENCE_RADIUS_M);
    // Mid-corridor stationary point [10, 0.5, 0.5] must NOT be deleted!
    assert.equal(pointInsideBox([10, 0.5, 0.5], b), false);
  }
  assert.equal(clf.isDynamic(7), false);
  assert.equal(res.dynamicCount, 0);
});

test("G3a GiDynamicClassifier: continuous motion promotes at N_dyn, publishes actual transport bounds, then expires only risk membership", () => {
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
      assert.equal(res.dirtyBoxes.length, 2, "promotion emits separate old and new removal boxes");
    } else if (s > GI_DYNAMIC_PATCH_THRESHOLD) {
      assert.equal(clf.isDynamic(42), true);
      assert.equal(res.maskDirty, false);
      totalBoxesAfterPromotion += res.dirtyBoxes.length;
      assert.ok(res.dirtyBoxes.every(b=>giDirtyBoxEventMask(b)===GI_DIRTY_EVENT_OCCLUDER_MOTION));
      assert.equal(res.hasMacroOccluderMotion,true);
    }
  }
  assert.equal(totalBoxesAfterPromotion, 2*(120-GI_DYNAMIC_PATCH_THRESHOLD), "every actual dynamic patch publishes old/new optical bounds");
  assert.equal(clf.promotions, 1);
  assert.equal(clf.demotions, 0);

  for (let s = 121; s < 120 + GI_DYNAMIC_WINDOW_SERIALS; s++) {
    const res = clf.observe(s, { kind: "ok", fromRevision: 121, toRevision: 121, entries: [] });
    assert.equal(clf.isDynamic(42), true);
    assert.equal(res.dirtyBoxes.length, 0);
  }
  const restore = clf.observe(120 + GI_DYNAMIC_WINDOW_SERIALS, { kind: "ok", fromRevision: 121, toRevision: 121, entries: [] });
  assert.equal(clf.isDynamic(42), false);
  assert.equal(restore.maskDirty, true);
  assert.equal(restore.dirtyBoxes.length, 0, "risk expiry cannot invalidate unchanged WRF geometry");
  assert.equal(restore.hasMacroOccluderMotion, false);
  assert.equal(clf.demotions, 1);
});

test("G3a GiDynamicClassifier: material patch emits single MATERIAL box when AABB is unchanged; structural/overflow forces full clear", () => {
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
  assert.equal(giDirtyBoxEventMask(mat.dirtyBoxes[0]), GI_DIRTY_EVENT_MATERIAL);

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

test("R5.09: same AABB rotation, tiny translation and idle are separate real optical events",()=>{
  const clf=new GiDynamicClassifier();
  let revision=0;
  const patch=(serial,oldWorldAabb,newWorldAabb)=>clf.observe(serial,{kind:"ok",fromRevision:revision,toRevision:++revision,entries:[{revision,physicalSlot:9,kind:"transform",oldWorldAabb,newWorldAabb}]});
  const a=[0,0,0,1,1,1];
  for(let i=1;i<=4;i++)patch(i,a,a);
  assert.equal(clf.isDynamic(9),true);
  const rot=patch(5,a,a);
  assert.equal(rot.hasMacroOccluderMotion,true);
  assert.equal(rot.dirtyBoxes.length,1);
  assert.equal(giDirtyBoxEventMask(rot.dirtyBoxes[0]),GI_DIRTY_EVENT_OCCLUDER_MOTION);
  const tiny=patch(6,a,[.000001,0,0,1.000001,1,1]);
  assert.equal(tiny.hasMacroOccluderMotion,true);
  assert.ok(tiny.dirtyBoxes.some(b=>b.min[0]<=0&&b.max[0]>=1.000001));
  const idle=clf.observe(7,{kind:"ok",fromRevision:revision,toRevision:revision,entries:[]});
  assert.equal(idle.hasMacroOccluderMotion,false);
  assert.equal(idle.dirtyBoxes.length,0);
});

test("current one-shot risk expiration is not a new geometry event", () => {
  const classifier = new GiDynamicClassifier();
  const res = classifier.observe(1, { kind:"ok", fromRevision:0, toRevision:1,
    entries:[{revision:1,physicalSlot:7,kind:"transform",oldWorldAabb:[0,0,0,1,1,1],newWorldAabb:[1,0,0,2,1,1]}] });
  assert.ok(res.hasMacroOccluderMotion);
  assert.ok(classifier.isRecentlyTransformed(7));
  const expire = classifier.observe(1+GI_RECENT_TRANSFORM_TTL_SERIALS, {kind:"ok",fromRevision:1,toRevision:1,entries:[]});
  assert.ok(expire.recentMaskDirty);
  assert.equal(classifier.isRecentlyTransformed(7), false);
  assert.equal(expire.dirtyBoxes.length,0);
  assert.equal(expire.hasMacroOccluderMotion,false);
});
