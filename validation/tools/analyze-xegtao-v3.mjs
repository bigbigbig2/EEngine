import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const root = resolve(process.argv[2] ?? ".local/validation/xegtao-v3");
const load = async (path) => JSON.parse(await readFile(path, "utf8"));
const distribution = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const at = (p) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null;
  return {
    n: sorted.length,
    mean: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null,
    p50: at(0.5),
    p95: at(0.95),
    min: at(0),
    max: at(1)
  };
};
const runs = [];
for (const [name, algorithm] of [
  ["old-A1-serial", "Ultra54/3"],
  ["fast-B1", "V3 fast"],
  ["fast-B2", "V3 fast"],
  ["old-A2", "Ultra54/3"],
  ["fast-final", "V3 fast neutral early-out"],
  ["performance", "V3 performance"],
  ["directional", "V3 directional"],
  ["reference", "V3 reference"]
]) {
  let report;
  try {
    report = await load(resolve(root, name, "report.json"));
  } catch (error) {
    if (error.code === "ENOENT") continue;
    throw error;
  }
  const run = {
    name,
    algorithm,
    completed: report.completed,
    sourceUnchanged: report.sourceUnchanged,
    errors: report.errors,
    options: report.options,
    revision: report.revision,
    windows: [],
    sensorTemperatureC: distribution(report.sensors.map((s) => Number(s.values[3]))),
    sensorClockMHz: distribution(report.sensors.map((s) => Number(s.values[6]))),
    sourceFingerprint: "source-fingerprint.json"
  };
  for (const window of report.windows.filter((w) => w.mode === "capture" && !w.name.includes("work"))) {
    const data = await load(resolve(root, name, window.file));
    const capture = await load(resolve(root, name, data.captureFile));
    const scopes = new Map(capture.catalogs.scopes.map((s) => [s.id, s]));
    const ao = [],
      native = [],
      span = [],
      stages = {};
    for (const frame of capture.frames) {
      let owner = 0,
        nativeFrame = 0;
      const frameStages = {};
      for (const timing of frame.timings) {
        if (timing.status !== "available") continue;
        if (timing.scopeId === 227) span.push(timing.durationMs);
        const scope = scopes.get(timing.scopeId);
        if (scope?.owner === "NativeSurface") nativeFrame += timing.durationMs;
        if (!scope?.owner?.startsWith("XeGtao")) continue;
        owner += timing.durationMs;
        const stage = String(timing.scopeId);
        frameStages[stage] = (frameStages[stage] ?? 0) + timing.durationMs;
      }
      if (owner > 0) ao.push(owner);
      if (nativeFrame > 0) native.push(nativeFrame);
      for (const [stage, value] of Object.entries(frameStages)) (stages[stage] ??= []).push(value);
    }
    const audit = data.after.resourceAudit;
    const memory = data.after.diagnosticState?.memory?.accounting;
    run.windows.push({
      name: window.name,
      fps: window.fps,
      submitted: window.submitted,
      wallMs: window.wallMs,
      ao: distribution(ao),
      native: distribution(native),
      span: distribution(span),
      cpuEncode: distribution(data.after.renderCalls?.map((c) => c.ms) ?? []),
      stages: Object.fromEntries(Object.entries(stages).map(([key, values]) => [key, distribution(values)])),
      ownerAllocation: audit?.capacityOwners?.XeGTAO,
      transientTextures: audit?.capacityOwners?.GPUTextureAllocator,
      aoTextures: audit?.resources?.filter((r) => r.label?.startsWith("XeGTAO/")),
      gpuDescriptors: { bytes: audit?.bytes, peakBytes: audit?.peakBytes },
      accounting: memory
        ? { liveBytes: memory.liveBytes, retiredBytes: memory.retiredBytes, peakBytes: memory.peakBytes }
        : null,
      capture: data.captureFile
    });
  }
  runs.push(run);
}
const result = {
  schema: "xegtao-v3-comparison-v1",
  sequence: runs.map((r) => r.name),
  runs,
  boundary:
    "Same complete Dungeon/playground and original effects. Headless isolated hardware Chrome. Thermal clocks vary; sensor samples are not per-frame locked clocks. Pass medians are not summed."
};
await writeFile(resolve(root, "summary.json"), JSON.stringify(result, null, 2));
for (const run of runs) {
  console.log(
    JSON.stringify({
      name: run.name,
      completed: run.completed,
      windows: run.windows.map((w) => ({
        name: w.name,
        fps: w.fps,
        ao: w.ao,
        native: w.native,
        span: w.span,
        poolBytes: w.transientTextures?.bytes,
        totalLiveBytes: w.accounting?.liveBytes
      })),
      temperature: run.sensorTemperatureC,
      clock: run.sensorClockMHz
    })
  );
}
