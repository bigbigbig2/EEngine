import test from "node:test";
import assert from "node:assert/strict";
import { xeGtaoNoiseIndex, buildXeGtaoHilbertLut } from "../../.test-dist/render/ao/XeGtaoNoise.js";
import { hilbertIndex } from "../oracle/xegtao-reference.mjs";

test("AO phases require actual accumulation, denoise, and submitted frame identity", () => {
  for (let frame = 0; frame < 129; frame++) {
    for (let passes = 0; passes <= 3; passes++) {
      assert.equal(xeGtaoNoiseIndex(frame, false, passes), 0);
      assert.equal(xeGtaoNoiseIndex(frame, true, passes), passes === 0 ? 0 : frame % 64);
    }
  }
  assert.throws(() => xeGtaoNoiseIndex(-1, true, 1), /frame index/);
  assert.throws(() => xeGtaoNoiseIndex(NaN, true, 1), /frame index/);
});

test("production Hilbert LUT is a complete source-equivalent 64x64 permutation", () => {
  const lut = buildXeGtaoHilbertLut();
  assert.equal(new Set(lut).size, 4096);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
    assert.equal(lut[y*64+x], hilbertIndex(x,y));
  }
});
