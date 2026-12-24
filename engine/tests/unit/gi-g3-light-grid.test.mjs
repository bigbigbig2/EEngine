import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_LIGHT_GRID_COARSE_SPAN,
  GI_LIGHT_GRID_GLOBAL_MAX,
  GI_LIGHT_GRID_K_LIGHT,
  GI_LIGHT_GRID_RECORD_WORDS,
  GI_LIGHT_TYPE_DIRECTIONAL,
  GI_LIGHT_TYPE_POINT,
  GI_LIGHT_TYPE_SPOT,
  giBuildLightGridCpu,
  giDiffLightSnapshots,
  giTwoTierRisSampleCpu,
} from "../../.test-dist/render/gi/GiLightGrid.js";
import { giWorldSdfPageCoord, giWorldSdfRingSlot } from "../../.test-dist/render/gi/GiWorldSdf.js";

function makePoint(id, pos, color, range, radius = 0) {
  const lum = 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
  return {
    id,
    type: GI_LIGHT_TYPE_POINT,
    posOrDir: pos,
    colorIntensity: color,
    range,
    spotDir: [0, -1, 0],
    coneCos: -1,
    penumbraCos: -1,
    radius,
    importance: lum * Math.max(range + radius, 1),
  };
}

function makeDirectional(id, intensity) {
  return {
    id,
    type: GI_LIGHT_TYPE_DIRECTIONAL,
    posOrDir: [0, 1, 0],
    colorIntensity: [intensity, intensity, intensity],
    range: 0,
    spotDir: [0, -1, 0],
    coneCos: -1,
    penumbraCos: -1,
    radius: 0,
    importance: intensity * 100,
  };
}

test("G3b giBuildLightGridCpu: finite point lights bin into exact overlapping coarse pages (including range + radius)", () => {
  const origin = giWorldSdfPageCoord([0, 0, 0], 1);
  const light = makePoint(1, [1.4, 1.4, 1.4], [10, 8, 6], 1.0);
  const res = giBuildLightGridCpu([light], origin);
  assert.equal(res.lightCount, 1);
  assert.equal(res.globalCount, 0);
  assert.equal(res.pageOverflows, 0);

  const slot0 = giWorldSdfRingSlot([0, 0, 0], 23);
  const slotFar = giWorldSdfRingSlot([5, 5, 5], 23);
  assert.equal(res.pageCounts[slot0], 1);
  assert.equal(res.pageIndices[slot0 * GI_LIGHT_GRID_K_LIGHT], 0);
  assert.equal(res.pageCounts[slotFar], 0);

  // Spherical emitter at x = 3.2 with range = 0.2 (< 0.3 distance to x = 3.5 page boundary) and radius = 0.4
  // reaches x = 3.8 in page [1, 0, 0] via range + radius = 0.6!
  const sphereLight = makePoint(2, [3.2, 1.4, 1.4], [5, 5, 5], 0.2, 0.4);
  const sphereRes = giBuildLightGridCpu([sphereLight], origin);
  const slotNextX = giWorldSdfRingSlot([1, 0, 0], 23);
  assert.equal(sphereRes.pageCounts[slotNextX], 1, "range + radius must bin spherical light into adjacent coarse page");
});

test("G3b giBuildLightGridCpu: overflow keeps Top-K acceleration tier and lossless tail pool (100% compensated)", () => {
  const origin = giWorldSdfPageCoord([0, 0, 0], 1);
  const lights = [];
  for (let i = 0; i < 40; i++) {
    lights.push(makePoint(i + 1, [1.4, 1.4, 1.4], [i + 1, i + 1, i + 1], 1.0));
  }
  for (let i = 0; i < 70; i++) {
    lights.push(makeDirectional(1000 + i, i + 1));
  }
  const res = giBuildLightGridCpu(lights, origin);
  assert.equal(res.pageOverflows, 8);
  assert.equal(res.globalOverflows, 6);
  assert.equal(res.globalCount, GI_LIGHT_GRID_GLOBAL_MAX);
  assert.equal(res.globalTailCount, 6);
  assert.equal(res.recordOverflow, 0);
  assert.ok(res.displacedImportance > 0);
  assert.equal(res.compensatedImportance, res.displacedImportance);
  const slot0 = giWorldSdfRingSlot([0, 0, 0], 23);
  assert.equal(res.pageCounts[slot0], GI_LIGHT_GRID_K_LIGHT);
  assert.equal(res.pageIndices[slot0 * GI_LIGHT_GRID_K_LIGHT], 39);
  assert.equal(res.pageTailMeta[slot0 * 2 + 1], 8);
});

test("B3 multi-light boundaries (31/32/33 per-page, 63/64/65 global, 1100 > 1024 total): lossless reachability & unbiased 2-tier RIS", () => {
  const origin = giWorldSdfPageCoord([0, 0, 0], 1);
  const slot0 = giWorldSdfRingSlot([0, 0, 0], 23);
  let state = 0x87654321;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };

  // 1) Page boundaries 31, 32, 33 — specifically where the lowest-importance 33rd light (displaced from Top-32!)
  //    is the SOLE unoccluded/close contributor at a receiver (`evalIrradiance` > 0 only on the weakest light!).
  for (const pageN of [31, 32, 33]) {
    const pageLights = Array.from({ length: pageN }, (_, i) =>
      makePoint(i + 1, [1.75, 1.75, 1.75], [100 - i, 100 - i, 100 - i], 1.0)
    );
    const built = giBuildLightGridCpu(pageLights, origin);
    assert.equal(built.pageOverflows, Math.max(0, pageN - 32));
    assert.equal(built.pageTailMeta[slot0 * 2 + 1], Math.max(0, pageN - 32));
    assert.equal(built.compensatedImportance, built.displacedImportance);
    const soleContributorIdx = pageN - 1; // lowest importance -> in tailPool when pageN === 33!
    let acc = 0;
    const trials = 16000;
    for (let t = 0; t < trials; t++) {
      acc += giTwoTierRisSampleCpu(built, slot0, (idx) => (idx === soleContributorIdx ? 7.5 : 0), nextU32);
    }
    const mean = acc / trials;
    assert.ok(
      Math.abs(mean - 7.5) / 7.5 < 0.03,
      `Page boundary N=${pageN} sole tail contributor biased or dropped: mean=${mean} vs 7.5`
    );
  }

  // 2) Global boundaries 63, 64, 65 — where the 65th (lowest-importance) global light is active alongside Top-64!
  for (const globN of [63, 64, 65]) {
    const globLights = Array.from({ length: globN }, (_, i) => makeDirectional(500 + i, 100 - i));
    const built = giBuildLightGridCpu(globLights, origin);
    assert.equal(built.globalOverflows, Math.max(0, globN - 64));
    assert.equal(built.globalTailCount, Math.max(0, globN - 64));
    const trueIrr = globLights.map((_, i) => 0.5 + (i === globN - 1 ? 12.0 : 0.2));
    const exactSum = trueIrr.reduce((a, b) => a + b, 0);
    let acc = 0;
    const trials = 24000;
    for (let t = 0; t < trials; t++) {
      acc += giTwoTierRisSampleCpu(built, slot0, (idx) => trueIrr[idx] ?? 0, nextU32);
    }
    const relErr = Math.abs(acc / trials - exactSum) / exactSum;
    assert.ok(relErr < 0.03, `Global boundary N=${globN} 2-tier RIS error ${(relErr * 100).toFixed(2)}% >= 3%`);
  }

  // 3) >1024 total lights boundary (1,100 lights: 1,060 distant lights + 40 local lights at slot0 where #1,099 is in tail):
  const manyLights = [];
  for (let i = 0; i < 1060; i++) {
    manyLights.push(makePoint(i + 1, [30.0, 30.0, 30.0], [5, 5, 5], 1.0));
  }
  for (let i = 0; i < 40; i++) {
    manyLights.push(makePoint(2000 + i, [1.4, 1.4, 1.4], [50 - i, 50 - i, 50 - i], 1.2));
  }
  const built1100 = giBuildLightGridCpu(manyLights, origin);
  assert.equal(built1100.lightCount, 1100, "All 1,100 lights must be uploaded without 1024-cap truncation");
  assert.equal(built1100.recordOverflow, 0);
  assert.equal(built1100.recordData.length, 1100 * GI_LIGHT_GRID_RECORD_WORDS);
  let tail1100Acc = 0;
  for (let t = 0; t < 16000; t++) {
    tail1100Acc += giTwoTierRisSampleCpu(built1100, slot0, (idx) => (idx === 1099 ? 4.0 : 0.1), nextU32);
  }
  const exact1100 = 39 * 0.1 + 4.0;
  assert.ok(Math.abs(tail1100Acc / 16000 - exact1100) / exact1100 < 0.035);
});

test("G3b giDiffLightSnapshots: finite light move emits local boxes only; directional/infinite change requests fullReset", () => {
  const a = [makePoint(1, [0, 2, 0], [5, 5, 5], 4), makePoint(2, [20, 2, 0], [5, 5, 5], 4)];
  const b = [makePoint(1, [1, 2, 0], [5, 5, 5], 4), makePoint(2, [20, 2, 0], [5, 5, 5], 4)];
  const diff = giDiffLightSnapshots(a, b);
  assert.equal(diff.fullReset, false);
  assert.equal(diff.dirtyBoxes.length, 2, "only moved light emits old + new boxes; untouched light emits 0");
  for (const box of diff.dirtyBoxes) {
    assert.ok(box.max[0] < 10);
  }

  const c = [...b, {
    id: 99,
    type: GI_LIGHT_TYPE_SPOT,
    posOrDir: [0, 5, 0],
    colorIntensity: [2, 2, 2],
    range: 0,
    spotDir: [0, -1, 0],
    coneCos: 0.7,
    penumbraCos: 0.85,
    radius: 0,
    importance: 2,
  }];
  const full = giDiffLightSnapshots(b, c);
  assert.equal(full.fullReset, true);
});

test("G3b giBuildLightGridCpu: 200m camera drift preserves exact coarse page alignment (3.5m span)", () => {
  const camPos = [200, 14, -180];
  const origin = giWorldSdfPageCoord(camPos, 1);
  const expectedPage = [
    Math.floor(camPos[0] / GI_LIGHT_GRID_COARSE_SPAN),
    Math.floor(camPos[1] / GI_LIGHT_GRID_COARSE_SPAN),
    Math.floor(camPos[2] / GI_LIGHT_GRID_COARSE_SPAN),
  ];
  assert.deepEqual(origin, expectedPage);

  const lightPos = [
    (origin[0] + 0.5) * GI_LIGHT_GRID_COARSE_SPAN,
    (origin[1] + 0.5) * GI_LIGHT_GRID_COARSE_SPAN,
    (origin[2] + 0.5) * GI_LIGHT_GRID_COARSE_SPAN,
  ];
  const res = giBuildLightGridCpu([makePoint(7, lightPos, [12, 10, 8], 1.2)], origin);
  const slot = giWorldSdfRingSlot(origin, 23);
  assert.equal(res.pageCounts[slot], 1);
  assert.equal(res.pageIndices[slot * GI_LIGHT_GRID_K_LIGHT], 0);
  assert.ok(GI_LIGHT_GRID_COARSE_SPAN > 3.49 && GI_LIGHT_GRID_COARSE_SPAN < 3.51);
});
