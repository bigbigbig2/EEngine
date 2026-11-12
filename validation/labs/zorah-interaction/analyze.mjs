import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(process.argv[2]);
const read = async name => JSON.parse(await fs.readFile(resolve(root, name + ".json"), "utf8"));
const percentile = (values, fraction) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
};
const distribution = values => ({ count: values.length, p50: percentile(values, 0.5),
  p95: percentile(values, 0.95), p99: percentile(values, 0.99), max: values.length ? Math.max(...values) : null });
const summarizePerformance = value => {
  const seconds = (value.end - value.start) / 1000;
  const intervals = value.submits.slice(1).map((time, index) => time - value.submits[index]);
  return { seconds, submittedFrames: value.submits.length, submittedFps: value.submits.length / seconds,
    completedFrames: value.after.completedCount - value.before.completedCount,
    completedFps: (value.after.completedCount - value.before.completedCount) / seconds,
    renderCalls: value.cpuCalls.length, renderCpuMs: distribution(value.cpuCalls.map(call => call.ms)),
    submittedRenderCallCpuMs: distribution(value.cpuCalls.filter(call => call.submitted).map(call => call.ms)),
    submitIntervalMs: distribution(intervals), before: value.before, after: value.after,
    memoryBefore: value.memoryBefore, memoryAfter: value.memoryAfter };
};
const summary = { status: "passed", conditions: await read("identity"), inputs: await read("run-inputs"),
  build: await read("verified-build-before"), stations: [], movement: [],
  rendering: { status: "unchecked", issues: [] },
  limits: ["Current version only; no historical performance comparison", "Hardware headless Chrome; no display-present evidence",
    "OS/driver caches were not flushed; initial loading is a new browser session, not a certified cold-disk run",
    "Geometry-only Zorah release has no textures; no VT streaming conclusion",
    "Screenshots and complete coarse coverage are not independent source-depth/material quality certification",
    "GPU scopes 227/247/248 only; command span includes all encoded production work plus timestamp markers"] };
for (const name of ["initial", "detail", "turn-stop", "walk-stop", "resume", "return"]) {
  const data = await read(name), rows = data.rows, last = rows.at(-1);
  const performance = summarizePerformance(await read(name + "-performance"));
  const capture = await read(name + "-gpu");
  assert.equal(capture.capture.state, "finalized", `${name}: timestamp capture must finalize`);
  assert.equal(capture.frames.length, 32, `${name}: timestamp frame count`);
  assert.deepEqual(capture.capture.reasons, ["max-frames"], `${name}: normal frame-count completion only`);
  const command = [], first = [], recovery = [];
  for (const frame of capture.frames) {
    assert.equal(frame.outcome, "submitted");
    assert.equal(frame.finalization, "complete");
    const gpu = frame.timings.filter(timing => [227, 247, 248].includes(timing.scopeId));
    assert.ok(gpu.every(timing => timing.status === "available" && Number.isFinite(timing.durationMs)),
      `${name}: selected GPU timing must be valid`);
    const complete = gpu.filter(timing => timing.scopeId === 227);
    assert.equal(complete.length, 1);
    command.push(complete[0].durationMs);
    first.push(gpu.filter(timing => timing.scopeId === 247).reduce((sum, timing) => sum + timing.durationMs, 0));
    recovery.push(gpu.filter(timing => timing.scopeId === 248).reduce((sum, timing) => sum + timing.durationMs, 0));
  }
  summary.stations.push({ name, loadingSeconds: (last.at - rows[0].at) / 1000,
    sampledLoadingOrigin: "first station sample after initial renderer start/preset action", samples: rows.length,
    performance, gpuCommandMs: distribution(command), firstTraversalMs: distribution(first), recoveryTraversalMs: distribution(recovery),
    pixels: await read(name + "-pixels"), last, peaks: { geometryAllocatedBytes: Math.max(...rows.map(row => row.gpu.allocatedBytes)),
      geometryTotalBytes: Math.max(...rows.map(row => row.gpu.totalBytes)),
      residentBytes: Math.max(...rows.map(row => row.resident.bytes)),
      pendingPages: Math.max(...rows.map(row => row.scheduler?.pending ?? 0)),
      stagedPages: Math.max(...rows.map(row => row.scheduler?.staged ?? 0)) } });
}
for (const station of summary.stations) {
  if (station.pixels.positiveRgbChannels === 0) {
    summary.rendering.issues.push({ station: station.name, issue: "Surface HDR RGB is entirely zero despite nonempty geometry work" });
  }
  if (station.pixels.nonfiniteRgbChannels > 0) {
    summary.rendering.issues.push({ station: station.name, issue: "Nonfinite Surface HDR channels", count: station.pixels.nonfiniteRgbChannels });
  }
}
summary.rendering.status = summary.rendering.issues.length ? "failed" : "nonblack-numeric-check-only";
if (summary.rendering.issues.length) summary.status = "measured-with-rendering-failure";
for (const name of ["pointer-drag", "wasd"]) {
  summary.movement.push({ name, ...summarizePerformance(await read(name + "-performance")) });
}
summary.teardown = await read("unload");
assert.equal(summary.teardown.afterDestroy.totalBytes, 0);
assert.equal(summary.teardown.afterDestroy.allocatedBytes, 0);
assert.equal(summary.teardown.afterDestroy.metadataBytes, 0);
await fs.writeFile(resolve(root, "analysis.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary.stations.map(station => ({ station: station.name,
  loadSeconds: station.loadingSeconds, fps: station.performance.completedFps,
  cpuP50: station.performance.submittedRenderCallCpuMs.p50, gpuP50: station.gpuCommandMs.p50, gpuP95: station.gpuCommandMs.p95 })), null, 2));
