import assert from "node:assert/strict";
import test from "node:test";
import { wrfDirtyRegion, wrfRegionWork } from "../../.test-dist/render/gi/WorldRadianceField.js";

test("old and new swept boxes are covered in local voxel coordinates", () => {
  const r = wrfDirtyRegion([-32,-16,-32], 0.25, [
    { min: [0,0,0], max: [0.25,0.25,0.25] },
    { min: [0.5,0,0], max: [1,0.25,0.25] },
  ]);
  assert.deepEqual(r, { min: [30,14,30], max: [39,20,36] });
  assert.deepEqual(wrfRegionWork(r), { voxels: 324, rays: 288 });
});
test("outside can be ignored, unknown bounds are full and clipped edge keeps stamped cells", () => {
  assert.equal(wrfDirtyRegion([0,0,0],1,[{min:[100,100,100],max:[101,101,101]}]),null);
  const full=wrfDirtyRegion([0,0,0],1,[]);
  assert.deepEqual(wrfRegionWork(full),{voxels:131072,rays:16384});
  assert.deepEqual(wrfDirtyRegion([0,0,0],1,[{min:[-20,-20,-20],max:[0,0,0]}]),{ min:[0,0,0],max:[3,3,3] });
  assert.deepEqual(wrfDirtyRegion([0,0,0],1,[{min:[NaN,0,0],max:[1,1,1]}]),full);
});
