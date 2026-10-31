import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// Descriptive image/transport statistics, never physical-error pass thresholds.
const directories = process.argv.slice(2);
assert.ok(directories.length > 0, "pass one or more convergence output directories");
const quantile = (values, fraction) => {
  assert.ok(values.length > 0, "metric requires actual samples");
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * fraction)];
};
const distribution = (values) => ({
  count: values.length,
  p50: quantile(values, 0.5),
  p95: quantile(values, 0.95),
  maximum: quantile(values, 1)
});
const output = [];
for (const directory of directories) {
  const load = async (name) => JSON.parse(await readFile(resolve(directory, `${name}.json`), "utf8"));
  const report = await load("report"),
    warm = await load("multi-warm512");
  assert.equal(report.passed, true, `${directory}: completed real production run`);
  const metric = {
    directory,
    continuation: {
      attempts: warm.estimator[16],
      hits: warm.estimator[17],
      missFraction: 1 - warm.estimator[17] / warm.estimator[16]
    },
    hidden: warm.patches
      .filter((p) => p.rank === 1)
      .map((p) => ({ slot: p.slot, real: p.real, fault: p.fault }))
  };
  if (warm.timestamps) {
    metric.gpuPassSumMs = distribution(
      warm.timestamps.map((frame) => frame.passes.reduce((sum, p) => sum + p.ms, 0))
    );
    metric.gpuStageMeanMs = {};
    for (const frame of warm.timestamps)
      for (const pass of frame.passes) {
        metric.gpuStageMeanMs[pass.label] =
          (metric.gpuStageMeanMs[pass.label] ?? 0) + pass.ms / warm.timestamps.length;
      }
  }
  const last = report.runs.at(-1).name;
  if (last === "multi-stop128" || last === "single-stop128") {
    const move = await load("multi-move-29"),
      stop = await load("multi-stop128");
    const reference = new Map(stop.probes.map((p) => [p.i, p]));
    const deltas = move.probes.flatMap((p) => {
      const other = reference.get(p.i);
      if (!other) return [];
      assert.deepEqual(p.position, other.position, "same pose receiver position");
      assert.equal(p.slot, other.slot, "same exact surface");
      return [Math.abs(p.rgb[1] - other.rgb[1]) / Math.max(1e-4, other.rgb[1])];
    });
    metric.samePoseStopGreenRelativeDelta = distribution(deltas);
    const samples = new Map();
    for (let frame = 0; frame < 16; frame++)
      for (const p of (await load(`multi-static-${frame}`)).probes) {
        const values = samples.get(p.i) ?? [];
        values.push(p.rgb[0] * 0.2126 + p.rgb[1] * 0.7152 + p.rgb[2] * 0.0722);
        samples.set(p.i, values);
      }
    const variation = [];
    for (const values of samples.values()) {
      if (values.length !== 16) continue;
      const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
      if (mean <= 1e-4) continue;
      variation.push(Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length) / mean);
    }
    metric.stationaryLumaCoefficientOfVariation = distribution(variation);
  }
  output.push(metric);
}
const text = JSON.stringify(
  { scope: "No physical truth, denoising qualification or isolated performance claim", runs: output },
  null,
  2
);
await writeFile(resolve(directories.at(-1), "analysis.json"), text);
console.log(text);
