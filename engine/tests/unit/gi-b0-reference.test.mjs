import assert from "node:assert/strict";
import test from "node:test";
import { GI_B0_PANELS, GI_B0_RAYS, GI_B0_RED_WALL, giB0PanelCorners } from "../oracle/fixtures/gi-b0.mjs";
import {
  giB0ExactHit,
  giB0ReferenceBounce,
  giB0ReferenceTriangles,
} from "../oracle/reference/gi-b0-reference.mjs";

test("B0 geometry anchors have the predicted exact first crossing", () => {
  const triangles = giB0ReferenceTriangles(GI_B0_PANELS);
  for (const ray of GI_B0_RAYS) {
    const hit = giB0ExactHit(triangles, ray.origin, ray.direction, ray.limit);
    if (ray.expected.kind === "hit") {
      assert.equal(hit?.id, ray.expected.id, ray.name);
      assert.equal(hit.front, ray.expected.front, ray.name);
      assert.ok(Math.abs(hit.t - ray.expected.t) < 1e-12, ray.name);
      assert.ok(
        hit.normal.every((value, axis) => value === ray.expected.normal[axis]),
        ray.name,
      );
    } else if (ray.expected.kind !== "unknown") {
      assert.equal(hit, null, ray.name);
    } else if (ray.missing) {
      assert.equal(hit?.id, 11, "physical front wall is still present when its distance page is missing");
      const backOnly = giB0ExactHit(
        triangles.filter((triangle) => triangle.panel.id === 22),
        ray.origin,
        ray.direction,
      );
      assert.equal(backOnly?.id, 22, "resident back wall is not a substitute for the missing front wall");
    }
  }
});

test("B0 red wall is outside the initial camera but contributes a one-bounce red signal", () => {
  const fixture = GI_B0_RED_WALL;
  const { eye, tanHalfFov } = fixture.camera;
  for (const corner of giB0PanelCorners(fixture.panels[0])) {
    assert.ok(corner[0] - eye[0] > (eye[2] - corner[2]) * tanHalfFov);
  }
  for (const point of fixture.receiver.points) {
    const depth = (eye[2] - point[2]) * tanHalfFov;
    assert.ok(Math.abs(point[0] - eye[0]) < depth && Math.abs(point[1] - eye[1]) < depth);
  }
  const measure = (panels, lighting, seed = fixture.seed) =>
    giB0ReferenceBounce(
      panels,
      fixture.receiver,
      lighting,
      fixture.samplesPerPoint,
      fixture.skySamplesAtHit,
      seed,
    );
  const noSun = measure([], fixture.lighting);
  const both = measure(fixture.panels, fixture.lighting);
  const sun = measure(fixture.panels, { ...fixture.lighting, sky: [0, 0, 0] });
  const sky = measure(fixture.panels, { ...fixture.lighting, sun: null });
  const neutral = measure(
    fixture.panels.map((panel) => ({ ...panel, diffuse: fixture.neutralDiffuse })),
    fixture.lighting,
  );
  const independent = measure(fixture.panels, fixture.lighting, fixture.checkSeed);
  for (let channel = 0; channel < 3; channel++) {
    assert.ok(
      Math.abs(noSun.diffuse[channel] - fixture.lighting.sky[channel]) < 1e-12,
      "empty sky reproduces D = L_env",
    );
    assert.ok(Math.abs(both.diffuse[channel] - sun.diffuse[channel] - sky.diffuse[channel]) < 1e-12);
    const noiseTolerance = (6 * 1.2) / Math.sqrt(both.sampleCount);
    assert.ok(Math.abs(independent.diffuse[channel] - both.diffuse[channel]) < noiseTolerance);
  }
  assert.ok(sun.paths.sunBounce[0] > 0 && sun.paths.sunBounce[0] > 8 * sun.paths.sunBounce[1]);
  assert.ok(both.diffuse[0] > neutral.diffuse[0] && both.diffuse[1] < neutral.diffuse[1]);
  assert.deepEqual(neutral.diffuse, Array(3).fill(neutral.diffuse[0]));
});
