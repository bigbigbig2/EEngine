import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_CACHE_INFLUENCE_RADIUS_M,
  GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
  GI_DIRTY_BOX_KIND_MATERIAL,
  GI_DIRTY_BOX_KIND_SKY,
  GI_DIRTY_BOX_KIND_TRANSFORM,
  GI_DIRTY_EVENT_LOCAL_LIGHT,
  GI_DIRTY_EVENT_MATERIAL,
  GI_DIRTY_EVENT_SKY,
  GI_DIRTY_EVENT_TRANSFORM,
  GI_DIRTY_EVENT_OCCLUDER_MOTION,
  GI_DIRTY_PAGE_BOXES_WORD_OFFSET,
  GI_DIRTY_PAGE_SPAN_M,
  GI_DYNAMIC_PATCH_THRESHOLD,
  GI_DYNAMIC_WINDOW_SERIALS,
  GiDynamicClassifier,
  giDirtyBoxEventMask,
  giDirtyPageBucket,
  giPackDirtyBoxes,
} from "../../.test-dist/render/gi/GiDynamicClassifier.js";
import { GiChangeSources } from "../../.test-dist/render/gi/GiChangeSources.js";
import { GI_LIGHT_TYPE_POINT, giDiffLightSnapshots } from "../../.test-dist/render/gi/GiLightGrid.js";
import { giSurfaceCacheOwnerWgsl, GI_SURFACE_CACHE_DIRTY_DEBT_BIT } from "../../.test-dist/shaders/gi/gi_surface_cache.js";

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

test("G3a GiDynamicClassifier: continuous motion promotes at N_dyn, silences SDF churn but publishes transport, then demotes after W silent serials", () => {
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
      assert.equal(res.sdfDirtyBoxes.length,0,"Plane-2 stays independent of optical changes");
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
  assert.equal(restore.dirtyBoxes.length, 1);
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

test("C3 spatial-page dirty bitmask: 48+48, 64+64, and 256+256 (512-box pressure) preserve 100% exact coverage without 64-box truncation or corridor merges", () => {
  for (const perKind of [48, 64, 256]) {
    const clf = new GiDynamicClassifier();
    const cs = new GiChangeSources();
    const baseState = {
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
    cs.observe(baseState);

    const geomEntries = Array.from({ length: perKind }, (_, i) => ({
      revision: 2,
      physicalSlot: i + 1,
      kind: i % 4 === 0 ? "material" : "transform",
      oldWorldAabb: [i * 12, 0, 0, i * 12 + 1, 1, 1],
      newWorldAabb: [i * 12, 0, 0, i * 12 + 1, 1, 1],
    }));
    const gStep = clf.observe(2, { kind: "ok", fromRevision: 1, toRevision: 2, entries: geomEntries });
    assert.equal(gStep.requiresFullClear, false);
    assert.equal(gStep.dirtyBoxes.length, perKind);

    const prevLights = Array.from({ length: perKind }, (_, i) => ({
      id: 1000 + i,
      type: GI_LIGHT_TYPE_POINT,
      posOrDir: [i * 12, 2, 20],
      colorIntensity: [5, 5, 5],
      range: 3,
      spotDir: [0, -1, 0],
      coneCos: -1,
      penumbraCos: -1,
      radius: 0.1,
      importance: 5,
    }));
    const nextLights = prevLights.map((l) => ({
      ...l,
      colorIntensity: [20, 10, 5],
    }));
    const lDiff = giDiffLightSnapshots(prevLights, nextLights);
    assert.equal(lDiff.fullReset, false, `${perKind}+${perKind}: local lights must not trigger full reset`);
    assert.equal(lDiff.dirtyBoxes.length, perKind);

    const ev = cs.observe({
      ...baseState,
      contentRevision: 2,
      lightEpoch: 2,
      localGeometryOnly: !gStep.requiresFullClear && gStep.needsInPlaceRefresh,
    });
    assert.equal(ev.clear, false, `${perKind}+${perKind}: full table clear must be 0`);
    assert.equal(cs.counters.clears, 0);

    const skyBox = {
      min: [-2, 10, -2],
      max: [2, 14, 2],
      kind: GI_DIRTY_BOX_KIND_SKY,
      influenceRadius: 3.5,
      eventMask: GI_DIRTY_EVENT_SKY,
    };
    const combined = [...gStep.dirtyBoxes, ...lDiff.dirtyBoxes, skyBox];
    assert.equal(combined.length, perKind * 2 + 1);
    const packed = giPackDirtyBoxes(combined);
    assert.equal(packed.count, perKind * 2 + 1, "linear compaction must not truncate at 64 boxes");
    assert.equal(packed.merges, 0, "disjoint boxes <= 1,024 must incur 0 cross-room pairwise merges");
    assert.equal(
      packed.unionEventMask,
      GI_DIRTY_EVENT_TRANSFORM | GI_DIRTY_EVENT_MATERIAL | GI_DIRTY_EVENT_LOCAL_LIGHT | GI_DIRTY_EVENT_SKY
    );

    const gpuBoxes = [];
    for (let i = 0; i < packed.count; i++) {
      const o = i * 8;
      gpuBoxes.push({
        min: [packed.data[o], packed.data[o + 1], packed.data[o + 2]],
        eventMask: Math.round(packed.data[o + 3]),
        max: [packed.data[o + 4], packed.data[o + 5], packed.data[o + 6]],
        influenceRadius: packed.data[o + 7],
      });
    }

    for (const rawBox of combined) {
      const reqMask = giDirtyBoxEventMask(rawBox);
      const covering = gpuBoxes.find(
        (gb) =>
          boxContainsBox(gb, rawBox) &&
          (gb.eventMask & reqMask) === reqMask &&
          gb.influenceRadius + 1e-5 >= rawBox.influenceRadius
      );
      assert.ok(
        covering !== undefined,
        `${perKind}+${perKind}: missing coverage for box kind=${rawBox.kind} [${rawBox.min}]..[${rawBox.max}]`
      );
      const cx = Math.floor(((rawBox.min[0] + rawBox.max[0]) * 0.5) / GI_DIRTY_PAGE_SPAN_M);
      const cy = Math.floor(((rawBox.min[1] + rawBox.max[1]) * 0.5) / GI_DIRTY_PAGE_SPAN_M);
      const cz = Math.floor(((rawBox.min[2] + rawBox.max[2]) * 0.5) / GI_DIRTY_PAGE_SPAN_M);
      const bk = giDirtyPageBucket(cx, cy, cz);
      assert.notEqual(
        packed.pageBitmask[bk >>> 5] & (1 << (bk & 31)),
        0,
        "L1 512 B spatial-page bitmask must mark every dirty page"
      );
      assert.equal(
        packed.bucketMeta[bk] & reqMask,
        reqMask,
        "bucketMeta must preserve independent transform/material/light/sky reason bits"
      );
    }

    // Verify GPU spatial-page lookup at clean corridor points ([i*12+6, 0.5, 10] and [5000, 500, 5000]):
    // 0 false invalidations (0 corridor wipe) and O(1) average AABB checks even under 513-box pressure!
    const cleanProbes = [
      [5000, 500, 5000],
      ...Array.from({ length: 16 }, (_, k) => [k * 12 + 6, 0.5, 10]),
    ];
    let totalChecks = 0;
    for (const p of cleanProbes) {
      const bk = giDirtyPageBucket(
        Math.floor(p[0] / GI_DIRTY_PAGE_SPAN_M),
        Math.floor(p[1] / GI_DIRTY_PAGE_SPAN_M),
        Math.floor(p[2] / GI_DIRTY_PAGE_SPAN_M)
      );
      if ((packed.pageBitmask[bk >>> 5] & (1 << (bk & 31))) !== 0) {
        const meta = packed.bucketMeta[bk];
        const refLen = meta >>> 8;
        const refBase = packed.gpuWords[4 + 128 + 4096 + bk];
        for (let r = 0; r < refLen; r++) {
          totalChecks++;
          const gb = gpuBoxes[packed.gpuWords[refBase + r]];
          const cx = Math.max(gb.min[0], Math.min(p[0], gb.max[0]));
          const cy = Math.max(gb.min[1], Math.min(p[1], gb.max[1]));
          const cz = Math.max(gb.min[2], Math.min(p[2], gb.max[2]));
          const d2 = (p[0] - cx) ** 2 + (p[1] - cy) ** 2 + (p[2] - cz) ** 2;
          assert.ok(d2 > gb.influenceRadius ** 2, `clean point [${p}] must suffer 0 corridor wipe`);
        }
      }
    }
    assert.ok(
      totalChecks / cleanProbes.length <= 12,
      `average AABB checks per clean point (${totalChecks / cleanProbes.length}) must stay O(1) << ${packed.count}`
    );
  }
});

test("C2/C3 dirty-debt & spatial-page bitmask WGSL contract: unscheduled dirty cells retain GI_SURFACE_CACHE_DIRTY_DEBT_BIT and handle all 4 reason bits", () => {
  assert.equal(GI_SURFACE_CACHE_DIRTY_DEBT_BIT, 1 << 23);
  const wgsl = giSurfaceCacheOwnerWgsl(true);
  assert.match(wgsl, /GI_SURFACE_CACHE_DIRTY_DEBT_BIT/);
  assert.match(wgsl, /gi_surface_cache_counters\[18\]/);
  assert.match(wgsl, /fn gi_surface_cache_dirty_page_bucket/);
  assert.match(wgsl, /\(eventMask & 1u\) != 0u/);
  assert.match(wgsl, /\(eventMask & 2u\) != 0u/);
  assert.match(wgsl, /\(eventMask & 4u\) != 0u/);
  assert.match(wgsl, /eventMask & \(8u \| 128u\)/);
  assert.match(wgsl,/GI_SURFACE_CACHE_STALE_DIRECT/);
});

test("C3 f32 reciprocal boundary: negative multiples of 3.5 (-10.5, -14.0, -35.0) match GPU floor(cellPos * f32(1/3.5))", () => {
  const invSpanF32 = Math.fround(1 / GI_DIRTY_PAGE_SPAN_M);
  for (const x of [-10.5, -14.0, -21.0, -35.0, -73.5]) {
    const packed = giPackDirtyBoxes([{
      min: [x, -10.5, -10.5],
      max: [x + 0.5, -10.0, -10.0],
      kind: GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
      influenceRadius: 0,
      eventMask: GI_DIRTY_EVENT_LOCAL_LIGHT,
    }]);
    const gpuPx = Math.floor(Math.fround(Math.fround(x) * invSpanF32));
    const gpuPy = Math.floor(Math.fround(Math.fround(-10.5) * invSpanF32));
    const bk = giDirtyPageBucket(gpuPx, gpuPy, gpuPy);
    assert.notEqual(
      packed.pageBitmask[bk >>> 5] & (1 << (bk & 31)),
      0,
      `GPU f32 page (${gpuPx},${gpuPy},${gpuPy}) for x=${x} must be set in pageBitmask`
    );
  }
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
  assert.equal(rot.sdfDirtyBoxes.length,0);
  const tiny=patch(6,a,[.000001,0,0,1.000001,1,1]);
  assert.equal(tiny.hasMacroOccluderMotion,true);
  assert.ok(tiny.dirtyBoxes.some(b=>b.min[0]<=0&&b.max[0]>=1.000001));
  const idle=clf.observe(7,{kind:"ok",fromRevision:revision,toRevision:revision,entries:[]});
  assert.equal(idle.hasMacroOccluderMotion,false);
  assert.equal(idle.dirtyBoxes.length,0);
});

test("R5.09: actual emitter source support is lossless in private dirty-page payload",()=>{
  const boxes=[{min:[1,2,3],max:[2,3,4],kind:GI_DIRTY_BOX_KIND_LOCAL_LIGHT,eventMask:GI_DIRTY_EVENT_OCCLUDER_MOTION,influenceRadius:0}];
  const sources=[{center:[0,1,2],radius:.05,reach:8},{center:[20,30,40],radius:2,reach:3e30}];
  const packed=giPackDirtyBoxes(boxes,sources), words=packed.gpuWords;
  const f=new Float32Array(words.buffer);
  const offset=GI_DIRTY_PAGE_BOXES_WORD_OFFSET+packed.count*8;
  assert.equal(words[1]>>>16,2);
  assert.equal(words[1]&65535,packed.dirtyBucketCount);
  assert.equal(words[2],offset+16);
  assert.deepEqual(Array.from(f.slice(offset,offset+3)),sources[0].center);
  assert.ok(f[offset+3]>=sources[0].radius&&f[offset+4]>=sources[0].reach);
  assert.deepEqual(Array.from(f.slice(offset+8,offset+11)),sources[1].center);
  assert.ok(f[offset+12]>=sources[1].reach);
  const overflow=giPackDirtyBoxes(boxes,Array.from({length:10000},()=>sources[0]));
  assert.equal(overflow.gpuWords[1]>>>16,65535,"explicit conservative invalidation, no truncated source support");
  assert.equal(overflow.count,1,"do not erase geometry by merging a huge fallback box");
});
