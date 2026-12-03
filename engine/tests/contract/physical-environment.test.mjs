import assert from "node:assert/strict";
import test from "node:test";
import {
  PhysicalEnvironmentState,
  PhysicalEnvironmentInput,
  physicalGroundSunIrradiance,
} from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";

const snapshot = Object.freeze({
  worldToUnit: 0.001,
  solarEnabled: true, source: "physical", timeSeconds: 0,
  lutGeneration: 4,
  sunDirectionWorld: [0, 1, 0],
  sunIrradiance: [1.474, 1.8504, 1.91198],
  skyLuminanceScale: 1,
  lightingDiagnostic: "all",
  aerialPerspectiveEnabled: true,
  shadowLength: [0, 0],
});

test("environment publication is atomic across Sun, Sky and aerial consumers", () => {
  const state = new PhysicalEnvironmentState();
  const generation = state.stage(snapshot, true);
  assert.equal(state.active, null);
  assert.throws(() => state.commit(generation + 1), /stale|incomplete/);
  const active = state.commit(generation);
  assert.equal(active.snapshot.lutGeneration, 4);
  assert.equal(active.snapshot.shadowLength[0], 0);
  assert.throws(() => state.commit(generation), /stale|incomplete/);
});

test("incomplete LUT generations cannot replace the last valid environment", () => {
  const state = new PhysicalEnvironmentState();
  state.commit(state.stage(snapshot, true));
  const generation = state.stage({ ...snapshot, lutGeneration: 5 }, false);
  assert.throws(() => state.commit(generation), /not ready/);
  state.abort(generation);
  assert.equal(state.active.snapshot.lutGeneration, 4);
});

test("atmosphere boundary rejects non-normalized sun and negative shadow lengths", () => {
  const state = new PhysicalEnvironmentState();
  assert.throws(() => state.stage({ ...snapshot, sunDirectionWorld: [0, 2, 0] }, true), /normalized/);
  assert.throws(() => state.stage({ ...snapshot, shadowLength: [-1, 0] }, true), /non-negative/);
  assert.throws(() => state.stage({ ...snapshot, shadowLength: [1, 0] }, true), /VSM producer/);
});


test("source, solar and absolute time are independent immutable CPU facts", () => {
  const input = new PhysicalEnvironmentInput();
  const initial = input.snapshot();
  input.source = "authored";
  input.solarEnabled = false;
  input.timeSeconds = 123.5;
  const next = input.snapshot();
  assert.equal(initial.source, "physical"); assert.equal(initial.solarEnabled, true);
  assert.equal(initial.timeSeconds, 0);
  assert.equal(next.source, "authored"); assert.equal(next.solarEnabled, false);
  assert.equal(next.timeSeconds, 123.5); assert.equal(input.revision, 3);
  assert.throws(() => input.setSource("mixed"), /Unknown/);
  assert.throws(() => input.setTimeSeconds(NaN), /finite/);
  assert.equal(next.timeSeconds, 123.5);
});

test("optical, celestial, and wind revisions track changes independently (Anchor A1)", () => {
  const input = new PhysicalEnvironmentInput();
  const s0 = input.snapshot();
  assert.equal(s0.opticalRevision, 0);
  assert.equal(s0.celestialRevision, 0);
  assert.equal(s0.windRevision, 0);

  input.setOpticalProfile({ miePhaseG: 0.85, mieScattering: [0.01, 0.01, 0.01], mieExtinction: [0.012, 0.012, 0.012] });
  const s1 = input.snapshot();
  assert.equal(s1.opticalRevision, 1);
  assert.equal(s1.celestialRevision, 0);
  assert.equal(s1.windRevision, 0);

  input.setCelestial({ moonDirectionWorld: [0, 0.6, 0.8], moonIntensity: 0.15, starIntensity: 0.8 });
  const s2 = input.snapshot();
  assert.equal(s2.opticalRevision, 1);
  assert.equal(s2.celestialRevision, 1);
  assert.equal(s2.windRevision, 0);

  input.setWind({ direction: [3, 4], speedMetersPerSecond: 12, gustStrength: 0.4 });
  const s3 = input.snapshot();
  assert.equal(s3.opticalRevision, 1);
  assert.equal(s3.celestialRevision, 1);
  assert.equal(s3.windRevision, 1);
  assert.ok(Math.abs(s3.wind.direction[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(s3.wind.direction[1] - 0.8) < 1e-6);

  // Increasing Mie extinction strictly attenuates ground sun irradiance.
  const clearSun = physicalGroundSunIrradiance([1.474, 1.8504, 1.91198], 0.5, s0.optical);
  const hazySun = physicalGroundSunIrradiance([1.474, 1.8504, 1.91198], 0.5, s1.optical);
  assert.ok(hazySun[0] < clearSun[0] && hazySun[1] < clearSun[1] && hazySun[2] < clearSun[2]);

  assert.throws(() => input.setOpticalProfile({ miePhaseG: 1.0 }), /Mie phase/);
  assert.throws(() => input.setCelestial({ moonIntensity: -0.1 }), /Celestial/);
  assert.throws(() => input.setWind({ speedMetersPerSecond: -1 }), /wind/);
});
