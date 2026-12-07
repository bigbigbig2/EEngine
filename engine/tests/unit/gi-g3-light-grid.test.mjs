import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_LIGHT_GRID_COARSE_SPAN,
  GI_LIGHT_GRID_GLOBAL_MAX,
  GI_LIGHT_GRID_K_LIGHT,
  GI_LIGHT_TYPE_DIRECTIONAL,
  GI_LIGHT_TYPE_POINT,
  GI_LIGHT_TYPE_SPOT,
  giBuildLightGridCpu,
  giDiffLightSnapshots,
} from "../../.test-dist/render/gi/GiLightGrid.js";
import { giWorldSdfPageCoord, giWorldSdfRingSlot } from "../../.test-dist/render/gi/GiWorldSdf.js";

function makePoint(id, pos, color, range) {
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
    radius: 0,
    importance: lum * Math.max(range, 1),
  };
}

test("G3b giBuildLightGridCpu: finite point lights bin into exact overlapping coarse pages only", () => {
  const origin = giWorldSdfPageCoord([0, 0, 0], 1);
  const light = makePoint(1, [1.4, 1.4, 1.4], [10, 8, 6], 1.0); // fits strictly inside coarse page [0, 0, 0]
  const res = giBuildLightGridCpu([light], origin);
  assert.equal(res.lightCount, 1);
  assert.equal(res.globalCount, 0);
  assert.equal(res.pageOverflows, 0);

  const slot0 = giWorldSdfRingSlot([0, 0, 0], 23);
  const slotFar = giWorldSdfRingSlot([5, 5, 5], 23);
  assert.equal(res.pageCounts[slot0], 1);
  assert.equal(res.pageIndices[slot0 * GI_LIGHT_GRID_K_LIGHT], 0);
  assert.equal(res.pageCounts[slotFar], 0);
});

test("G3b giBuildLightGridCpu: infinite-range & directional lights route to global list; overflow keeps top importance (anchor A7)", () => {
  const origin = giWorldSdfPageCoord([0, 0, 0], 1);
  const lights = [];
  // 40 finite point lights all at [1.4, 1.4, 1.4] -> page overflow = 40 - 32 = 8
  for (let i = 0; i < 40; i++) {
    lights.push(makePoint(i + 1, [1.4, 1.4, 1.4], [i + 1, i + 1, i + 1], 1.0));
  }
  // 70 directional lights -> global overflow = 70 - 64 = 6
  for (let i = 0; i < 70; i++) {
    lights.push({
      id: 1000 + i,
      type: GI_LIGHT_TYPE_DIRECTIONAL,
      posOrDir: [0, 1, 0],
      colorIntensity: [i + 1, i + 1, i + 1],
      range: 0,
      spotDir: [0, -1, 0],
      coneCos: -1,
      penumbraCos: -1,
      radius: 0,
      importance: (i + 1) * 100,
    });
  }
  const res = giBuildLightGridCpu(lights, origin);
  assert.equal(res.pageOverflows, 8);
  assert.equal(res.globalOverflows, 6);
  assert.equal(res.globalCount, GI_LIGHT_GRID_GLOBAL_MAX);
  const slot0 = giWorldSdfRingSlot([0, 0, 0], 23);
  assert.equal(res.pageCounts[slot0], GI_LIGHT_GRID_K_LIGHT);
  // Highest importance finite light (index 39) must be first in the page list!
  assert.equal(res.pageIndices[slot0 * GI_LIGHT_GRID_K_LIGHT], 39);
});

test("G3b giDiffLightSnapshots: finite light move emits local boxes only; directional/infinite change requests fullReset", () => {
  const a = [makePoint(1, [0, 2, 0], [5, 5, 5], 4), makePoint(2, [20, 2, 0], [5, 5, 5], 4)];
  const b = [makePoint(1, [1, 2, 0], [5, 5, 5], 4), makePoint(2, [20, 2, 0], [5, 5, 5], 4)];
  const diff = giDiffLightSnapshots(a, b);
  assert.equal(diff.fullReset, false);
  assert.equal(diff.dirtyBoxes.length, 2, "only moved light emits old + new boxes; untouched light emits 0");
  // Distant light at x=20 must not be inside the dirty boxes of light 1 (x in [-4, 5])
  for (const box of diff.dirtyBoxes) {
    assert.ok(box.max[0] < 10);
  }

  const c = [...b, {
    id: 99,
    type: GI_LIGHT_TYPE_SPOT,
    posOrDir: [0, 5, 0],
    colorIntensity: [2, 2, 2],
    range: 0, // infinite range
    spotDir: [0, -1, 0],
    coneCos: 0.7,
    penumbraCos: 0.85,
    radius: 0,
    importance: 2,
  }];
  const full = giDiffLightSnapshots(b, c);
  assert.equal(full.fullReset, true);
});

test("G3b RIS estimator math matches exact analytical multi-light irradiance sum within 2%", () => {
  // Exact JS mirror of gi_surface_cache_update_trace's M=4 RIS estimator over 12 lights
  const lights = Array.from({ length: 12 }, (_, i) => ({
    irr: (i + 1) * 0.35 + (i === 9 ? 8.0 : 0),
  }));
  const trueSum = lights.reduce((s, l) => s + l.irr, 0);
  const candTotal = lights.length;
  const draws = 4;
  let state = 0x12345678;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  let acc = 0;
  const trials = 20000;
  for (let tr = 0; tr < trials; tr++) {
    let wSum = 0, chosenIrr = 0, chosenW = 0;
    for (let m = 0; m < draws; m++) {
      const pick = nextU32() % candTotal;
      const irr = lights[pick].irr;
      const w = irr * candTotal;
      wSum += w;
      const u = nextU32() / 4294967295;
      if (w > 0 && u * wSum < w) {
        chosenIrr = irr;
        chosenW = irr;
      }
    }
    const est = wSum > 0 && chosenW > 0 ? chosenIrr * ((wSum / draws) / chosenW) : 0;
    acc += est;
  }
  const meanEst = acc / trials;
  const relErr = Math.abs(meanEst - trueSum) / trueSum;
  assert.ok(relErr < 0.02, `RIS estimator biased: mean=${meanEst.toFixed(4)} vs true=${trueSum.toFixed(4)} (err=${(relErr * 100).toFixed(2)}%)`);
  assert.ok(GI_LIGHT_GRID_COARSE_SPAN > 3.49 && GI_LIGHT_GRID_COARSE_SPAN < 3.51);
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

  // Place a finite point light at the center of that coarse page and verify exact ring-slot hit.
  const lightPos = [
    (origin[0] + 0.5) * GI_LIGHT_GRID_COARSE_SPAN,
    (origin[1] + 0.5) * GI_LIGHT_GRID_COARSE_SPAN,
    (origin[2] + 0.5) * GI_LIGHT_GRID_COARSE_SPAN,
  ];
  const res = giBuildLightGridCpu([makePoint(7, lightPos, [12, 10, 8], 1.2)], origin);
  assert.equal(res.lightCount, 1);
  const slot = giWorldSdfRingSlot(origin, 23);
  assert.equal(res.pageCounts[slot], 1);
  assert.equal(res.pageIndices[slot * GI_LIGHT_GRID_K_LIGHT], 0);
});

test("G3b giDiffLightSnapshots: light radius change invalidates local box", () => {
  const a = [makePoint(1, [0, 2, 0], [5, 5, 5], 4)];
  const b = [{ ...makePoint(1, [0, 2, 0], [5, 5, 5], 4), radius: 0.75 }];
  const diff = giDiffLightSnapshots(a, b);
  assert.equal(diff.fullReset, false);
  assert.equal(diff.dirtyBoxes.length, 2);
});
