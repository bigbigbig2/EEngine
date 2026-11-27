import assert from "node:assert/strict";
import test from "node:test";
import { giB1Box, giB1BounceReference } from "../oracle/reference/gi-b1-bounce-reference.mjs";

// Analytic anchors of the independent B1 one-bounce reference (no engine code involved).
const FLOOR = (albedo, emission) => giB1Box([400, 1, 400], [0, -0.5, 0], albedo, emission);
const DOWN = { position: [0, 1, 0], normal: [0, -1, 0] };
const close = (actual, expected, tolerance, label) => {
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(actual[c] - expected[c]) <= tolerance, `${label}[${c}] ${actual[c]} vs ${expected[c]}`);
  }
};

test("B1 reference: unobstructed receiver reads exactly the sky", () => {
  const [result] = giB1BounceReference([], [{ position: [0, 0, 0], normal: [0, 1, 0] }],
    { sky: [0.2, 0.4, 0.8], sun: null }, 256, 1);
  close(result.single, [0.2, 0.4, 0.8], 1e-12, "single");
  close(result.multi, [0.2, 0.4, 0.8], 1e-12, "multi");
});

test("B1 reference: emissive floor seen by a downward receiver gives Le", () => {
  const [result] = giB1BounceReference([FLOOR([0, 0, 0], [1.5, 0.5, 0.25])], [DOWN],
    { sky: [0, 0, 0], sun: null }, 4096, 2);
  // A 400 m floor 1 m below covers the hemisphere up to grazing rays (< 0.1% missing).
  close(result.paths.emission, [1.5, 0.5, 0.25], 0.002, "emission");
  close(result.single, result.multi, 1e-12, "no second bounce from a black floor");
});

test("B1 reference: sun bounce off a lit floor is albedo / pi * E, zero when the floor is shadowed", () => {
  const light = { sky: [0, 0, 0], sun: { direction: [0, 1, 0], irradiance: [3, 2, 1] } };
  const albedo = [0.8, 0.5, 0.2];
  const [lit] = giB1BounceReference([FLOOR(albedo)], [DOWN], light, 4096, 3);
  close(lit.paths.sunBounce, albedo.map((value, c) => value / Math.PI * light.sun.irradiance[c]), 0.003, "lit");
  // Opaque plate above the receiver shadows the whole floor near it from the overhead sun.
  const plate = giB1Box([400, 0.1, 400], [0, 3, 0], [0, 0, 0]);
  const [shadowed] = giB1BounceReference([FLOOR(albedo), plate], [DOWN], light, 1024, 4);
  close(shadowed.paths.sunBounce, [0, 0, 0], 0, "shadowed");
});
