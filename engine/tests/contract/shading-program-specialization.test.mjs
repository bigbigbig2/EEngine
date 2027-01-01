import assert from "node:assert/strict";
import test from "node:test";
import { evaluateEnvironmentBrdfReference } from "../oracle/reference/retired-environment_brdf.mjs";

test("shared environment BRDF oracle preserves split-sum multiple scattering and energy clamp", () => {
  const result = evaluateEnvironmentBrdfReference([0.62, 0.21], [0.04, 0.5, 0.9], 1);
  const ratio = (1 - 0.83) / 0.83;
  const expected = [0.04, 0.5, 0.9].map((f0) => {
    const single = f0 * 0.62 + 0.21;
    return single + single * f0 * ratio;
  });
  for (let index = 0; index < 3; index++) {
    assert.ok(Math.abs(result.directionalAlbedo[index] - expected[index]) < 1e-12);
    assert.equal(result.diffuseEnergy[index], Math.min(1, Math.max(0, 1 - expected[index])));
  }
  assert.throws(
    () => evaluateEnvironmentBrdfReference([Number.NaN, 0], [0.04, 0.04, 0.04], 1),
    /must be finite/,
  );
});
