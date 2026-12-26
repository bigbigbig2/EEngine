import test from "node:test";
import assert from "node:assert/strict";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  worldWpoAssetMembership, worldWpoAuxLayout, worldWpoLocalPadding,
  WORLD_WPO_AUX_MAGIC
} from "../../.test-dist/gpu/WorldWpoAuxAbi.js";

test("exact WPO source membership deduplicates shared geometry but not Product generations", () => {
  const active = GPU_INSTANCE_FLAGS.Active;
  const wind = active | GPU_INSTANCE_FLAGS.WindAnimated;
  const source = {
    geometryKeys: Uint32Array.of(1, 3, 5, 1, 3, 5, 1, 4, 5, 1, 3, 6, 2, 3, 5),
    instanceFlags: Uint32Array.of(wind, wind, wind, active, GPU_INSTANCE_FLAGS.WindAnimated)
  };
  assert.deepEqual([...worldWpoAssetMembership(source)], ["1/3/5", "1/4/5"]);
  source.instanceFlags[3] = wind;
  assert.deepEqual([...worldWpoAssetMembership(source)], ["1/3/5", "1/4/5", "1/3/6"]);
  assert.throws(() => worldWpoAssetMembership({...source, geometryKeys: Uint32Array.of(1)}), RangeError);
});

test("WPO auxiliary rows are sparse, unambiguous, complete and budget-admitted", () => {
  const rows = [
    {directoryBase: 256, row: 0, triangleCount: 1, firstTri: 14},
    {directoryBase: 1280, row: 17, triangleCount: 128, firstTri: 110}
  ];
  const plan = worldWpoAuxLayout(rows, "one|other", 4096);
  const dataBegin = 4 + rows.length * 5;
  const secondRow = dataBegin + 1 + 6;
  const words = secondRow + 1 + 128 * 6;
  assert.equal(plan.wordCount, words);
  assert.equal(plan.triangleCount, 129);
  assert.deepEqual([...plan.directoryWords], [
    WORLD_WPO_AUX_MAGIC, 2, dataBegin, words,
    256, 0, dataBegin, 1, 14,
    1280, 17, secondRow, 128, 110
  ]);
  assert.equal(worldWpoAuxLayout([], "", 16).wordCount, 4);
  assert.throws(() => worldWpoAuxLayout(rows, "one|other", words * 4 - 1), RangeError);
  assert.throws(() => worldWpoAuxLayout([rows[1], rows[0]], "", 4096), RangeError);
  assert.throws(() => worldWpoAuxLayout([rows[0], rows[0]], "", 4096), RangeError);
  assert.throws(() => worldWpoAuxLayout([{...rows[0], triangleCount:129}], "", 4096), RangeError);
});

test("world displacement projects through full inverse row norms, including shear and mirrored nonuniform scale", () => {
  const inverse = [-2, 0.3, 0, 11, 1, 0.5, 0, -7, 0, 0.8, 3, 4];
  const radius = 1.5;
  const padding = worldWpoLocalPadding(inverse, radius);
  for (let axis=0;axis<3;axis++) {
    const row = [inverse[axis], inverse[axis+4], inverse[axis+8]];
    const norm=Math.hypot(...row);
    const extremal = row.map(v=>v*radius/norm);
    const projection=extremal.reduce((sum,v,j)=>sum+v*row[j],0);
    assert.ok(Math.abs(projection-padding[axis])<1e-12);
    for (const displacement of [[radius,0,0],[0,-radius,0],[0,0,radius],[0.5,1,0.5]]) {
      assert.ok(Math.abs(displacement.reduce((sum,v,j)=>sum+v*row[j],0))<=padding[axis]+1e-12);
    }
  }
  assert.deepEqual(worldWpoLocalPadding(inverse,0),[0,0,0]);
  assert.throws(()=>worldWpoLocalPadding(inverse,-1),RangeError);
});
