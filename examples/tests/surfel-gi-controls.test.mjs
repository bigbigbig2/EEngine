import assert from "node:assert/strict";
import test from "node:test";
import { PhysicalEnvironmentInput } from "../../engine/src/render/environment/PhysicalEnvironmentState.ts";
import { PhysicalSkyControls, PHYSICAL_SKY_DEFAULTS, sunDirection } from "../shared/physical-sky-controls.ts";
import { ExampleFramePacing } from "../shared/frame-pacing.ts";

function harness() {
  let environment = new PhysicalEnvironmentInput();
  const exposures = [];
  const renderer = {
    fixedExposure: 1,
    setFixedExposure(value) {
      this.fixedExposure = value;
      exposures.push(value);
    }
  };
  const sky = new PhysicalSkyControls(
    () => environment,
    () => renderer
  );
  return {
    sky,
    renderer,
    exposures,
    environment: () => environment,
    replace() {
      environment = new PhysicalEnvironmentInput();
    }
  };
}

test("Sky restore retains original physical inputs and does not repeatedly reset exposure", () => {
  const h = harness();
  h.sky.restore();
  const value = h.environment().snapshot();
  const expected = [0.3, Math.sqrt(0.75), 0.4];
  value.sunDirectionWorld.forEach((x, i) => assert.ok(Math.abs(x - expected[i]) < 1e-12));
  assert.deepEqual(value.sunIrradiance, [1.474, 1.8504, 1.91198]);
  assert.equal(value.skyLuminanceScale, PHYSICAL_SKY_DEFAULTS.skyScale);
  assert.equal(value.lightingDiagnostic, "all");
  assert.equal(value.aerialPerspectiveEnabled, true);
  assert.deepEqual(h.exposures, []);
  h.renderer.fixedExposure = 4;
  h.sky.restore();
  assert.deepEqual(h.exposures, [1]);
});

test("Sun edits preserve authored chromaticity; invalid edit cannot partially mutate the owner", () => {
  const h = harness();
  h.sky.restore();
  h.sky.setDirection(90, 30);
  h.sky.setSunScale(2);
  assert.ok(Math.abs(h.environment().sunDirectionWorld[1] - 0.5) < 1e-12);
  assert.deepEqual(h.environment().sunIrradiance, [2.948, 3.7008, 3.82396]);
  h.environment().setSun(h.environment().sunDirectionWorld, [1, 2, 3]);
  h.sky.setSunScale(3);
  assert.ok(Math.abs(h.environment().sunIrradiance[2] / h.environment().sunIrradiance[0] - 3) < 1e-12);
  const before = h.environment().snapshot();
  assert.throws(() => h.sky.setSunScale(-1), RangeError);
  assert.throws(() => h.sky.setDirection(NaN, 20), RangeError);
  assert.deepEqual(h.environment().snapshot(), before);
  h.sky.setSunScale(0);
  h.sky.setSunScale(1);
  assert.deepEqual(h.environment().sunIrradiance, [1.474, 1.8504, 1.91198]);
});

test("Dynamic Sun resumes from current direction, scene replacement reads the new owner, disposal stops writes", () => {
  const h = harness();
  h.sky.setDirection(90, 30);
  h.sky.setDynamic(true);
  h.sky.animate(2);
  assert.ok(Math.abs(h.sky.elevation - 30) < 1e-12);
  assert.ok(Math.abs(h.sky.azimuth - (90 + (0.4 * 180) / Math.PI)) < 1e-10);
  h.sky.setDynamic(false);
  const frozen = h.environment().snapshot();
  h.sky.animate(50);
  assert.deepEqual(h.environment().snapshot(), frozen);
  h.replace();
  h.environment().setSkyLuminanceScale(3);
  assert.equal(h.sky.environment().skyLuminanceScale, 3);
  h.sky.dispose();
  const before = h.environment().snapshot();
  h.sky.setSunScale(2);
  h.sky.setDynamic(true);
  h.sky.animate(60);
  h.sky.restore();
  assert.deepEqual(h.environment().snapshot(), before);
});

test("Sun direction remains normalized across angular range", () => {
  for (const elevation of [-90, -5, 0, 30, 60, 90]) {
    for (const azimuth of [0, 53.13010235415598, 90, 180, 360]) {
      assert.ok(Math.abs(Math.hypot(...sunDirection(azimuth, elevation)) - 1) < 1e-12);
    }
  }
});

test("Async submit notifications do not freeze camera updates or tick input again on wakeup", () => {
  let cameraTicks = 0;
  const pacing = new ExampleFramePacing(
    "interactive",
    () => cameraTicks++,
    () => false
  );
  pacing.raf(0);
  pacing.submitted(10);
  pacing.ready(11);
  assert.equal(cameraTicks, 1);
  pacing.raf(16);
  assert.equal(cameraTicks, 2);
  pacing.ready(17);
  assert.equal(cameraTicks, 2);
});
