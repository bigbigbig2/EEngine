import assert from "node:assert/strict";
import { test } from "node:test";
import { SURFEL_GI_ABI, surfelGiPoolBytes } from "../../.test-dist/render/gi/surfel/SurfelGiAbi.js";
import { WORLD_RAY_ABI } from "../../.test-dist/render/rayquery/WorldRayAbi.js";
import { surfelGiSettings } from "../../.test-dist/render/gi/surfel/SurfelGiSettings.js";
import {
  decode,
  encode,
  jacobian,
  guidingMass,
  guidingPdf,
  guidingUpdate,
  msme,
  radialUpdate,
  radialVisibility,
  signalCases
} from "../oracle/reference/surfel-webgiya.mjs";

test("Surfel/WorldRay layouts match the selected scalar and vec4 records", () => {
  assert.equal(surfelGiSettings().albedoBoost, 1);
  assert.equal(surfelGiSettings({ albedoBoost: 1.2 }).albedoBoost, 1.2);
  assert.throws(() => surfelGiSettings({ albedoBoost: Infinity }), RangeError);
  assert.equal(SURFEL_GI_ABI.spatial.stride, 32);
  assert.equal(SURFEL_GI_ABI.moments.stride, 48);
  assert.equal(SURFEL_GI_ABI.guiding.stride, 72 * 4);
  assert.equal(SURFEL_GI_ABI.radial.stride, 16 * 16);
  assert.equal(surfelGiPoolBytes(32768), 31.125 * 1024 ** 2);
  assert.equal(WORLD_RAY_ABI.result.stride, 48);
  assert.equal(WORLD_RAY_ABI.ray.stride, 32);
  assert.throws(() => surfelGiPoolBytes(0), RangeError);
});

test("donor hemi-oct Jacobian covers exactly one hemisphere", () => {
  const size = 256;
  let area = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const uv = [(x + 0.5) / size, (y + 0.5) / size];
      const roundtrip = encode(decode(uv));
      assert.ok(Math.abs(roundtrip[0] - uv[0]) < 1e-12);
      assert.ok(Math.abs(roundtrip[1] - uv[1]) < 1e-12);
      area += jacobian(uv) / size ** 2;
    }
  }
  assert.ok(Math.abs(area - 2 * Math.PI) < 0.0001, `hemisphere area ${area}`);
});

test("online guiding keeps row sums and PDF mass, including border splats", () => {
  const g = Array(72).fill(0);
  for (const uv of [
    [0, 0],
    [1, 1],
    [0.2, 0.7],
    [0.51, 0.37]
  ]) {
    guidingUpdate(g, uv, 3);
    for (let row = 0; row < 8; row++) {
      assert.ok(Math.abs(g.slice(row * 8, row * 8 + 8).reduce((a, b) => a + b) - g[64 + row]) < 1e-14);
    }
  }
  const mass = guidingMass(g);
  let integral = 0;
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      const uv = [(x + 0.5) / 8, (y + 0.5) / 8];
      integral += (guidingPdf(g, mass, uv) * jacobian(uv)) / 64;
    }
  assert.ok(Math.abs(integral - 1) < 1e-14);
});

test("MSME signal families stay finite and keep exact zero channels", () => {
  for (const { name, values } of signalCases()) {
    let state = [0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
    for (const value of values) {
      state = msme(state, value, 4);
      assert.ok(state.every(Number.isFinite), name);
      assert.ok(
        state.slice(8, 11).every((x) => x >= 0),
        name
      );
    }
    assert.equal(state[3], 192);
    if (values.every((v) => v[2] === 0)) assert.equal(state[2], 0, name);
  }
  const frozen = [0.2, 0.4, 0.8, 40, 0.1, 0.2, 0.3, 0.25, 1, 1, 1, 0.3];
  assert.deepEqual(msme(frozen, [20, 20, 20], 0), frozen);
});

test("radial moments preserve open sentinel, asymmetric EMA and valid powers", () => {
  assert.equal(radialVisibility([0, 0, 0, 0], 100, 0), 1);
  let m = [0, 0, 0, 0];
  for (const d of [0.25, 0.5, 0.125, 1, 0.75]) {
    m = radialUpdate(m, d);
    assert.ok(m[1] >= m[0] ** 2);
    assert.ok(m[3] >= m[1] ** 2);
    const v = radialVisibility(m, 0.8, 0.3);
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
  }
  assert.equal(radialUpdate([1, 1, 1, 1], 0.5)[0], 0.975);
  assert.equal(radialUpdate([1, 1, 1, 1], 2)[0], 1.01);
});
