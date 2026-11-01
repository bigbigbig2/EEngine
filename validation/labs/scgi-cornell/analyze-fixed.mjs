import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// The reference CSV must come from an independent scene integral. In particular
// shadow rays must respect CastsShadow, unlike an ordinary closest-hit query.
const [referencePath, ...directories] = process.argv.slice(2);
assert.ok(referencePath && directories.length, "pass independent CSV and convergence directories");
const lines = (await readFile(referencePath, "utf8")).trim().split(/\r?\n/);
const names = lines.shift().split(",");
const reference = new Map(
  lines.map((line) => {
    const row = Object.fromEntries(line.split(",").map((v, i) => [names[i], Number(v)]));
    return [row.slot, row];
  })
);
const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
const evaluate = (a, normal, c) =>
  0.28209479177387814 * a[c] +
  0.4886025119029199 * normal.reduce((sum, n, axis) => sum + n * a[3 + axis * 3 + c], 0);
const results = [];
for (const directory of directories) {
  const snapshot = JSON.parse(await readFile(resolve(directory, "single-fixed.json"), "utf8"));
  const stages = {};
  for (const stage of ["raw", "a0", "a1", "a2"]) {
    const errors = [],
      variances = [];
    for (let i = 0; i < snapshot.targets.length; i++) {
      const target = snapshot.targets[i],
        expected = reference.get(target.slot);
      assert.ok(expected, "reference covers every fixed point");
      const values = [[], [], []];
      for (const frame of snapshot.series) {
        const point = frame.points[i];
        assert.ok(point, "fixed representative survives every recorded frame");
        assert.deepEqual(point.position, target.position);
        assert.deepEqual(point.identity, target.identity);
        assert.equal(point.lifetime, target.lifetime);
        assert.equal(point.version, target.version);
        assert.equal(point.raw.valid, 1);
        const coefficients = stage === "raw" ? point.raw.coefficients : point[stage];
        for (let c = 0; c < 3; c++) values[c].push(evaluate(coefficients, target.normal, c));
      }
      for (let c = 0; c < 3; c++) {
        const average = mean(values[c]);
        errors.push(average - expected["l1_" + "rgb"[c]]);
        variances.push(mean(values[c].map((v) => (v - average) ** 2)));
      }
    }
    stages[stage] = {
      rgbRmse: Math.sqrt(mean(errors.map((v) => v * v))),
      rgbBias: mean(errors),
      meanTemporalVariance: mean(variances)
    };
  }
  results.push({ directory, points: snapshot.targets.length, frames: snapshot.series.length, stages });
}
const text = JSON.stringify(
  {
    scope: "fixed exact representatives; independent single-bounce L1 scene integral, not multi-bounce truth",
    referencePath,
    results
  },
  null,
  2
);
await writeFile(resolve(directories.at(-1), "fixed-analysis.json"), text);
console.log(text);
