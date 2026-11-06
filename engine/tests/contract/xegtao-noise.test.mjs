import test from "node:test";
import assert from "node:assert/strict";
import { xeGtaoNoiseIndex, buildXeGtaoHilbertLut } from "../../.test-dist/render/ao/XeGtaoNoise.js";
import { hilbertIndex } from "../oracle/xegtao-reference.mjs";

test("Scalar AO owns temporal phases; directional phases require color reconstruction", () => {
  for (const mode of ["performance", "fast", "directional", "reference"]) {
    for (let frame = 0; frame < 129; frame++) {
      assert.equal(
        xeGtaoNoiseIndex(frame, false, mode),
        mode === "performance" || mode === "fast" ? frame % 64 : 0
      );
      assert.equal(xeGtaoNoiseIndex(frame, true, mode), frame % 64);
    }
  }
  assert.throws(() => xeGtaoNoiseIndex(-1, true, "fast"), /frame index/);
  assert.throws(() => xeGtaoNoiseIndex(NaN, true, "fast"), /frame index/);
});

test("production Hilbert LUT is a complete source-equivalent 64x64 permutation", () => {
  const lut = buildXeGtaoHilbertLut();
  assert.equal(new Set(lut).size, 4096);
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++) {
      assert.equal(lut[y * 64 + x], hilbertIndex(x, y));
    }
});
