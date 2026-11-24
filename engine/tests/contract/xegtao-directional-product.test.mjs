import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { XE_GTAO_NEUTRAL_DIRECTIONAL } from "../../.test-dist/render/ao/XeGtaoDirectionalAbi.js";

globalThis.GPUBufferUsage ??= { STORAGE: 128 };

test("neutral directional product carries exact visibility one", () => {
  assert.equal(XE_GTAO_NEUTRAL_DIRECTIONAL >>> 24, 255);
});

test("fixed modes define all work budgets and scalar/native formats without adaptive fields", async () => {
  const { AO_PROFILES } = await import("../../.test-dist/render/ao/AmbientOcclusionSettings.js");
  const { xeGtaoMainWgsl } = await import("../../.test-dist/shaders/xegtao/xegtao_main.js");
  const expected = {
    performance: [2, 8, 0, "r8unorm"],
    fast: [2, 12, 1, "r8unorm"],
    directional: [2, 18, 1, "r32uint"],
    reference: [1, 54, 3, "r32uint"]
  };
  for (const [mode, budget] of Object.entries(expected)) {
    const p = AO_PROFILES[mode];
    assert.deepEqual([p.rate, p.slices * p.steps * 2, p.filters, p.format], budget);
    const code = xeGtaoMainWgsl(mode);
    assert.equal(code.includes("let t0 ="), p.directional);
    assert.equal(code.includes("fn xe_rotate_bent"), p.directional);
    assert.equal(code.includes("pow((f32(step)"), false);
  }
});

test("scrambled scalar prefixes cover both dimensions without a spatial Latin period", async () => {
  const { scalarSampleSequence } = await import("../oracle/xegtao-reference.mjs");
  for (const pixel of [
    [0, 0],
    [2, 5],
    [97, 113]
  ]) {
    const values = Array.from({ length: 64 }, (_, frame) => scalarSampleSequence(...pixel, frame));
    for (let dimension = 0; dimension < 2; dimension++) {
      assert.equal(new Set(values.map((value) => Math.floor(value[dimension] * 64))).size, 64);
    }
    assert.notDeepEqual(values[0], scalarSampleSequence(pixel[0] + 3, pixel[1], 0));
  }
});
