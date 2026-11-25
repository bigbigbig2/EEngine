import test from "node:test";
import assert from "node:assert/strict";
import {
  VEGETATION_DERIVED_OVERFLOW_ASSERTIONS as A,
  runVegetationDerivedOverflowGpuOracle,
} from "../oracle/vegetation-derived-overflow-gpu.mjs";

test("vegetation derived-overflow oracle loads and declares M2-0-9 assertions", async () => {
  for (const key of ["no-hole", "no-oob", "derived_dropped", "coverage-bit", "plant_culled", "vsm", "hzb"]) {
    assert.ok(A.some((a) => a.startsWith(key)), key);
  }
  assert.equal(typeof runVegetationDerivedOverflowGpuOracle, "function");
  if (typeof navigator === "undefined" || !navigator.gpu) return; // no WebGPU device in node: skip run
});
