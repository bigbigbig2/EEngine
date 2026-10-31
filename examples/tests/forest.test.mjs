import assert from "node:assert/strict";
import test from "node:test";
import { forestRegionTransforms } from "../shared/forest.mjs";

test("forest fixture produces deterministic 100k complete affine placements in ten regions", () => {
  let total = 0;
  for (let region = 0; region < 10; region++) {
    const transforms = forestRegionTransforms(region);
    assert.equal(transforms.length, 10_000 * 16);
    assert.deepEqual(transforms, forestRegionTransforms(region));
    assert.equal(transforms[12], region * 200);
    assert.equal(transforms[9999 * 16 + 14], 99);
    for (let i = 0; i < 10_000; i++) {
      const at = i * 16;
      assert.deepEqual(
        [transforms[at], transforms[at + 5], transforms[at + 10], transforms[at + 15]],
        [1, 1, 1, 1]
      );
      assert.equal(transforms[at + 13], 0);
    }
    total += transforms.length / 16;
  }
  assert.equal(total, 100_000);
  assert.throws(() => forestRegionTransforms(-1), RangeError);
});
