import { readFile, writeFile, copyFile, mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
function stats(values) {
  const a = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b),
    n = a.length;
  const q = (p) => (n ? a[Math.max(0, Math.ceil(n * p) - 1)] : null);
  return {
    n,
    invalid: values.length - n,
    p50: q(0.5),
    p90: q(0.9),
    p95: q(0.95),
    p99: q(0.99),
    mean: n ? a.reduce((s, x) => s + x, 0) / n : null,
    max: q(1),
    min: q(0),
  };
}
const raw = resolve(".local/validation/bistro-audit-2026-11-10-r4"),
  doc = resolve("docs/performance/2026-11-10-bistro-rtx2060-super");
const read = async (f) => JSON.parse(await readFile(resolve(raw, f), "utf8")),
  save = (f, x) => writeFile(resolve(raw, f), JSON.stringify(x, null, 2));
const summary = await read("summary.json"),
  work = await read("workload-summary.json"),
  hardware = await read("hardware.json"),
  baseline = await read("baseline-conditions.json"),
  index = await read("index.json");
const captures = summary.filter((x) => /^A\d-capture$/.test(x.name)),
  normals = summary.filter((x) => /^A\d-normal/.test(x.name));
const allGPU = (await read("gpu-pass-profile.json"))
  .filter((x) => /^A\d-capture$/.test(x.window))
  .flatMap((x) => x.frames);
const rawNormal = await Promise.all(normals.map((x) => read(x.file)));
const aggregateRows = (rows) =>
  Object.fromEntries(
    [...new Set(rows.flatMap((r) => Object.keys(r)))].map((k) => [k, stats(rows.map((r) => r[k] ?? null))]),
  );
const combined = {
  command: stats(allGPU.map((f) => f.commandMs)),
  union: stats(allGPU.map((f) => f.productionUnionMs)),
  unattributed: stats(allGPU.map((f) => f.unattributedMs)),
  overlap: stats(allGPU.map((f) => f.overlapMs)),
  stages: aggregateRows(allGPU.map((f) => f.stageDisjoint)),
  owners: aggregateRows(allGPU.map((f) => f.owners)),
  scopes: aggregateRows(allGPU.map((f) => f.scopes)),
  scopeCounts: aggregateRows(allGPU.map((f) => f.counts)),
  cpuInclusive: aggregateRows(allGPU.map((f) => f.cpu)),
  cpuPasses: aggregateRows(allGPU.map((f) => f.cpuPasses)),
  sssrStages: aggregateRows(allGPU.map((f) => f.sssrStages)),
  normalCPU: stats(
    rawNormal.flatMap((x) => x.attempts.filter((a) => a.after > a.before).map((a) => a.end - a.at)),
  ),
  normalSubmissionIntervals: stats(
    rawNormal.flatMap((x) => x.submits.slice(1).map((s, i) => s.at - x.submits[i].at)),
  ),
  normalCompletionLatency: stats(rawNormal.flatMap((x) => x.submits.map((s) => s.completionAt - s.at))),
  normalRaf: stats(rawNormal.flatMap((x) => x.raf.slice(1).map((t, i) => t - x.raf[i]))),
  normalFPS:
    (rawNormal.reduce((s, x) => s + x.submits.length, 0) * 1000) /
    rawNormal.reduce((s, x) => s + x.ended - x.started, 0),
  presentedFPS: null,
};
const b = await read("B-stability.json"),
  first = b.samples[0],
  last = b.samples.at(-1);
const sums = (s, key) => s.geometry.products.reduce((sum, p) => sum + (p[key] ?? 0), 0);
const stability = {
  durationMs: b.ended - b.started,
  submitted: b.submits.length,
  attempts: b.attempts.length,
  longtasks: b.longtasks,
  changes: {
    geometryUploadedBytes: last.geometry.scheduler.uploadedBytes - first.geometry.scheduler.uploadedBytes,
    geometryReadBytes: null,
    geometryReadBytesStatus: "unknown; scheduler has no totalReadBytes field",
    geometryRequested: last.geometry.scheduler.requested-first.geometry.scheduler.requested,
    geometryFeedbackSubmitted: last.geometry.readback.submitted - first.geometry.readback.submitted,
    shadowFeedbackSubmitted: last.geometry.shadowReadback.submitted - first.geometry.shadowReadback.submitted,
    vtUploadedBytes: last.texture.virtual.uploadBytes - first.texture.virtual.uploadBytes,
    vtRescued: last.texture.virtual.rescued - first.texture.virtual.rescued,
    vtEvictions: last.texture.virtual.evictions - first.texture.virtual.evictions,
    vtReloads: last.texture.virtual.reloads - first.texture.virtual.reloads,
    textureUploadBytes: last.texture.uploadBytes - first.texture.uploadBytes,
    pipelineCompleted: last.pipelines.completed - first.pipelines.completed,
  },
  first: {
    geometryPages: first.geometry.products.reduce((s, p) => s + (p.residentPages ?? 0), 0),
    geometryBytes: first.geometry.products.reduce((s, p) => s + (p.residentBytes ?? 0), 0),
    vtResident: first.texture.virtual.resident,
    vtResidentBytes: first.texture.virtual.residentBytes,
  },
  last: {
    geometryPages: last.geometry.products.reduce((s, p) => s + (p.residentPages ?? 0), 0),
    geometryBytes: last.geometry.products.reduce((s, p) => s + (p.residentBytes ?? 0), 0),
    vtResident: last.texture.virtual.resident,
    vtResidentBytes: last.texture.virtual.residentBytes,
  },
  resourceObservationBefore: b.before.resources,
  resourceObservationAfter: b.after.resources,
  resourceObservationCaveat: "DevTools Off does not refresh observation records; use timestamped snapshots and the report.resourceAccounting field for before/after ledger comparisons",
  accountedBefore:b.before.report.resourceAccounting,
  accountedAfter:b.after.report.resourceAccounting,
};
// Sensor timestamps are Windows local Asia/Shanghai, independently sampled once/sec.
const csv = (await readFile(resolve(raw, "nvidia-smi.csv"), "utf8")).trim().split(/\r?\n/),
  sensors = csv.slice(1).map((line) => {
    const c = line.split(/,\s*/);
    return {
      at: Date.parse(c[0].replace(/\//g, "-").replace(" ", "T") + "+08:00"),
      usedMiB: parseFloat(c[5]),
      pstate: c[6],
      clockMHz: parseFloat(c[7]),
      memoryMHz: parseFloat(c[8]),
      tempC: parseFloat(c[9]),
      powerW: parseFloat(c[10]),
      utilPercent: parseFloat(c[11]),
      memoryUtilPercent: parseFloat(c[12]),
    };
  });
const origin = baseline.report.load.rendererInitialization.timeOriginMs;
const perSensor = {};
for (const x of summary) {
  const data = await read(x.file),
    rows = sensors.filter((s) => s.at >= origin + data.started && s.at <= origin + data.ended);
  perSensor[x.name] = {
    n: rows.length,
    stats: aggregateRows(rows.map(({ at, pstate, ...r }) => r)),
    pstates: [...new Set(rows.map((r) => r.pstate))],
  };
}
const expectedMetricGaps = {
  globalUniquePrimitives: "unknown; census counts tile incidences",
  VsmConsumerParticipation: "unknown; no per-pixel dynamic-path counter added",
  VsmFineCoarseMissEndpoints: "unknown; source upper bounds only",
  IBLClearcoatActivation:
    "unknown; static program routing / coat-ray zero does not establish coatFactor zero",
  TextureHardwareDomainVisibleCoverage: "unknown; publication export lacks source-plane mapping",
  AORayAcceptedSamples: "unknown; source profile gives scheduled pixels and maximum steps",
  GPUHardwareOccupancyRegistersCacheBandwidth: "unknown; no hardware-counter profiler collected",
  PresentedFPS: "unknown; no display presentation timestamp",
  TimestampGPUObserverCost: "unknown; no uninstrumented same-frame GPU timestamp exists",
};
const data = {
  schema: "eengine-bistro-performance-audit-v1",
  head: (await read("source-fingerprint.json")).head,
  raw: "../../../.local/validation/bistro-audit-2026-11-10-r4/",
  baseline: {
    hardwareGPU: "NVIDIA GeForce RTX 2060 SUPER",
    driver: "610.88",
    browser: hardware.browser,
    releaseId: "a82d3bae4dcd4c5f05dc7b0a07ec1b1523d19d3ff4cef80af20e8d72e08099b6",
    resolution: baseline.resolution,
    camera: baseline.report.renderState.camera,
    features: baseline.features,
  },
  combined,
  windows: summary.map((x) => ({
    name: x.name,
    kind: x.kind,
    submitted: x.submitted,
    attempts: x.attempts,
    fps: x.submittedPerSecond,
    submissionIntervals: x.submissionIntervals,
    cpu: x.renderSyncSubmitted,
    gpu: x.gpu,
    deferrals: x.deferrals,
  })),
  workload: work.baseline,
  stability,
  telemetryOverhead: await read("telemetry-overhead.json"),
  sensorWindows: perSensor,
  resolutionModels: await read("resolution-models.json"),
  gaps: expectedMetricGaps,
  acceptance: {
    windows: index.windows.length,
    completeCaptureFrames: index.windows.reduce((s, r) => s + (r.complete ?? 0), 0),
    requestedCaptureFrames: index.windows.filter(r=>r.capture!==null).reduce((s, r) => s + (r.frames ?? 0), 0),
    liveRetainedTailFrames:index.windows.filter(r=>r.kind==="live").reduce((s,r)=>s+(r.frames??0),0),
    gpuErrors: index.errors,
    sourceChanged: index.sourceChanged,
    finalGeometryBytes: index.postRelease.geometry.totalBytes,
    finalAccountedBytes: index.postRelease.resources.totalBytes,
    auxiliaryDrops: summary
      .filter((x) => x.gpu)
      .reduce((s, x) => s + x.gpu.capture.auxiliaryDroppedRecords, 0),
  },
};
await save("audit-summary.json", data);
await writeFile(resolve(doc, "audit-summary.json"), JSON.stringify(data, null, 2));
await save("sensor-windows.json", perSensor);
await save("stability-analysis.json", stability);
await save("measurement-gaps.json", expectedMetricGaps);
for (const file of [
  "baseline-conditions.json",
  "hardware.json",
  "source-fingerprint.json",
  "telemetry-overhead.json",
  "resolution-models.json",
  "material-program-coverage.json",
])
  await copyFile(resolve(raw, file), resolve(doc, file));
console.log(
  JSON.stringify(
    {
      combined,
      stability: { changes: stability.changes, first: stability.first, last: stability.last },
      sensorB: perSensor["B-stability"],
      acceptance: data.acceptance,
    },
    null,
    1,
  ),
);
