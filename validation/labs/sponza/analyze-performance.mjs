import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const input = resolve(process.argv[2] ?? ".local/validation/sponza-perf-audit-720-query4096/result.json");
const result = JSON.parse(await readFile(input, "utf8"));
if (result.passed) {
  assert.deepEqual(result.errors, []);
  assert.equal(result.releaseError, undefined);
  assert.equal(result.released.teardown.textureOwnerZero, true);
  assert.equal(result.released.teardown.geometry.totalBytes, 0);
  assert.equal(result.released.teardown.accountingAfterDestroy.totalBytes, 0);
}
const percentile = (values, fraction) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil((sorted.length - 1) * fraction)] : null;
};
const stats = (values) => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95) });
const summarize = (sample) => ({
  elapsedPerSubmittedMs: sample.elapsedMs / sample.submitted,
  submitted: sample.submitted,
  commandCount: sample.commands.length,
  encoderWallMs: stats(sample.commands.map((c) => c.finish - c.start)),
  finishCpuMs: stats(sample.commands.map((c) => c.finishCpuMs)),
  dispatches: stats(sample.commands.map((c) => c.dispatches)),
  passes: stats(sample.commands.map((c) => c.passes.length)),
  copies: stats(sample.commands.map((c) => c.copies)),
  gpuSpanMs: stats(sample.commands.map((c) => c.gpuSpanMs)),
  gpuPassSumMs: stats(sample.commands.map((c) => c.gpuPassSumMs)),
  cpu: [...new Set(sample.cpu.map((c) => c.owner))].map((owner) => ({
    owner,
    ...stats(sample.cpu.filter((c) => c.owner === owner).map((c) => c.ms))
  }))
});
const queryPhases = (command) => {
  const totals = {};
  let phase = "other",
    shadow = 0;
  for (const pass of command.passes) {
    if (pass.label === "SCGI/estimator/hemisphere_rays") {
      phase = "hemisphere";
      shadow = 0;
    }
    if (pass.label === "SCGI/estimator/shadow_count") phase = "shadow-" + shadow++;
    if (pass.label !== "SCGI/complete scene query") continue;
    const key = phase + "/" + pass.pipeline;
    const value = (totals[key] ??= { ms: 0, count: 0 });
    value.ms += pass.ms;
    value.count++;
  }
  return totals;
};
const summary = {
  passed: result.passed,
  failure: result.failure,
  scope: result.scope,
  realtime: result.realtimeBaseline && {
    elapsedMs: result.realtimeBaseline.elapsedMs,
    submitted: result.realtimeBaseline.submitted,
    fps: (result.realtimeBaseline.submitted * 1000) / result.realtimeBaseline.elapsedMs
  },
  coldProbe: result.coldProbe && {
    summary: summarize(result.coldProbe),
    queryPhases: result.coldProbe.commands.map(queryPhases)
  },
  queryReplay: result.queryReplay && {
    rayCount: result.queryReplay.rayCount,
    comparisons: result.queryReplay.comparisons,
    scope: result.queryReplay.scope,
    traversal: result.queryReplay.traversal,
    scene: result.queryReplay.scene,
    batches: [...new Set(result.queryReplay.samples.map((sample) => sample.size))].map((size) => {
      const samples = result.queryReplay.samples.filter((s) => s.size === size && s.iteration > 0);
      return {
        size,
        gpuMs: stats(samples.map((s) => s.gpuMs)),
        encodeMs: stats(samples.map((s) => s.encodeMs))
      };
    })
  },
  runs: result.runs
    .filter((run) => run.gpu)
    .map((run) => {
      const commands = run.gpu.commands.filter((c) => c.gpuSpanMs !== undefined);
      const labels = [...new Set(commands.flatMap((c) => c.passes.map((p) => p.label)))];
      const passes = labels
        .map((label) => ({
          label,
          count: stats(commands.map((c) => c.passes.filter((p) => p.label === label).length)),
          ...stats(commands.map((c) => c.passes.reduce((sum, p) => sum + (p.label === label ? p.ms : 0), 0)))
        }))
        .sort((a, b) => b.p50 - a.p50);
      return {
        name: run.name,
        normal: summarize(run.normal),
        gpu: summarize(run.gpu),
        counters: commands.map((c) => c.counters),
        passes,
        queryPhases: commands.map(queryPhases),
        vt: run.gpu.report.texture?.virtual,
        scgi: run.gpu.report.scgi,
        accounting: run.gpu.report.accounting,
        memory: run.gpu.report.memory
      };
    }),
  thermal: result.thermal
};
await writeFile(input.replace(/\.json$/, "-summary.json"), JSON.stringify(summary, null, 2));
console.log("Realtime:", summary.realtime);
if (summary.queryReplay) console.log("Frozen query replay:", summary.queryReplay);
for (const run of summary.runs) {
  console.log("\n" + run.name, JSON.stringify({ normal: run.normal, gpu: run.gpu }));
  console.table(
    run.passes.slice(0, 24).map((p) => ({
      label: p.label,
      count: p.count.p50,
      p50: p.p50?.toFixed(3),
      p95: p.p95?.toFixed(3)
    }))
  );
  console.log("Counters:", run.counters[0]);
}
