import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

const [snapshotPath, csvPath, outputPath] = process.argv.slice(2);
assert.ok(snapshotPath && csvPath && outputPath, "pass fixed snapshot, reference CSV and output JSON");
const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
const lines = (await readFile(csvPath, "utf8")).trim().split(/\r?\n/);
const header = lines.shift().split(",");
const reference = new Map(lines.map((line) => {
  const row = Object.fromEntries(line.split(",").map((value, i) => [header[i], Number(value)]));
  assert.ok(Object.values(row).every(Number.isFinite), "finite reference channels");
  return [row.slot, row];
}));
const evaluate = (a, n, c) => .28209479177387814 * a[c] + .4886025119029199 *
  n.reduce((sum, value, axis) => sum + value * a[3 + axis * 3 + c], 0);
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const rmse = (values) => Math.sqrt(mean(values.map((value) => value * value)));
const stages = {};
const representation = [], uncertainty = [];
for (const target of snapshot.targets) {
  const expected = reference.get(target.slot);
  assert.ok(expected, "physical reference covers every exact target");
  for (const c of "rgb") {
    representation.push(expected[`l1_${c}`] - expected[`cosine_${c}`]);
    uncertainty.push(expected[`se_${c}`]);
  }
}
for (const stage of ["raw", "a0", "a1", "a2"]) {
  const physical = [], projected = [], temporal = [];
  let observations = 0, unscheduledCohorts = 0, failedCohorts = 0;
  for (let i = 0; i < snapshot.targets.length; i++) {
    const target = snapshot.targets[i], expected = reference.get(target.slot);
    const channels = [[], [], []];
    for (const frame of snapshot.series) {
      const point = frame.points[i];
      assert.ok(point, "no silently dropped physical target");
      for (const key of ["identity", "position", "normal", "lifetime", "version"]) {
        if (target[key] !== undefined) assert.deepEqual(point[key], target[key], `fixed ${key}`);
      }
      if (stage === "raw" && !point.raw) {
        unscheduledCohorts++;
        continue;
      }
      if (stage === "raw" && point.raw.valid !== 1) {
        failedCohorts++;
        continue;
      }
      const coefficients = stage === "raw" ? point.raw.coefficients : point[stage];
      for (let c = 0; c < 3; c++) channels[c].push(evaluate(coefficients, target.normal, c));
      observations++;
    }
    for (let c = 0; c < 3; c++) {
      assert.ok(channels[c].length > 0, "every fixed target has a real complete observation");
      const average = mean(channels[c]);
      physical.push(average - expected[`cosine_${"rgb"[c]}`]);
      projected.push(average - expected[`l1_${"rgb"[c]}`]);
      temporal.push(mean(channels[c].map((value) => (value - average) ** 2)));
    }
  }
  stages[stage] = {
    physicalRgbRmse: rmse(physical),
    physicalRgbBias: mean(physical),
    projectedRgbRmse: rmse(projected),
    meanTemporalVariance: mean(temporal),
    observations,
    unscheduledCohorts,
    failedCohorts,
    observationScope: stage === "raw" ? "complete scheduled cohorts only; unknown/unscheduled counts reported, not interpreted as black" : "every fixed target in every submitted frame"
  };
}
const report = {
  scope: "Independent physical Lambertian transport versus first-segment L1 projection; depth 0 uses unbiased Russian roulette, positive depth is explicitly truncated; no cache feedback",
  snapshotPath, csvPath,
  pathsPerPoint: [...reference.values()][0].samples,
  referenceDepth: [...reference.values()][0].depth,
  referenceStandardErrorRms: rmse(uncertainty),
  firstSegmentRepresentationRgbRmse: rmse(representation),
  note: "Multi-bounce reference uses physical cosine at subsequent vertices. Projected error also contains cache feedback/model error; it is not pure Monte Carlo variance. Reference depth/seed convergence must be checked separately.",
  stages
};
await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
