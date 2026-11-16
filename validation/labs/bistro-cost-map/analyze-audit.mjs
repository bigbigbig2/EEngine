import { readFile, writeFile, readdir, mkdir, open } from "node:fs/promises";
import { resolve } from "node:path";
import { gpuFrameIntervals } from "../../../engine/.test-dist/devtools/FrameQueries.js";
import { exportCaptureTraces } from "../../../engine/.test-dist/devtools/TraceExport.js";
const root = resolve(process.argv[2] ?? ".local/validation/bistro-audit-2026-11-10-r4");
await mkdir(resolve(root, "traces"), { recursive: true });
await mkdir(resolve(root, "gpu-pass-windows"), { recursive: true });
const read = async (f) => JSON.parse(await readFile(resolve(root, f), "utf8"));
async function save(f, value) {
  if (!Array.isArray(value)) return writeFile(resolve(root, f), JSON.stringify(value, null, 2));
  // Long road sessions exceed V8's single-string limit even though each
  // bounded capture window fits. Preserve the full array without one giant string.
  const file = await open(resolve(root, f), "w");
  try {
    await file.write("[\n");
    for (let i = 0; i < value.length; i++)
      await file.write((i ? ",\n" : "") + JSON.stringify(value[i], null, 2));
    await file.write("\n]\n");
  } finally {
    await file.close();
  }
}
export function stats(values) {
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
    min: q(0)
  };
}
const key = (k) => (k ? `${k.sessionId}/${k.deviceEpoch}/${k.attemptSerial}` : null);
const delta = (items) => items.slice(1).map((v, i) => v - items[i]);
const aggregates = (rows) => {
  const keys = new Set(rows.flatMap((x) => Object.keys(x)));
  return Object.fromEntries([...keys].map((k) => [k, stats(rows.map((x) => x[k] ?? null))]));
};
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const union = (intervals) => {
  let right = null,
    total = 0;
  for (const [a, b] of intervals.toSorted((a, b) => a[0] - b[0])) {
    if (b < a) continue;
    if (right === null) right = a;
    total += Math.max(0, b - Math.max(a, right));
    right = Math.max(right, b);
  }
  return total;
};
function disjoint(intervals) {
  const points = [...new Set(intervals.flatMap((x) => [x.startMs, x.endMs]))].sort((a, b) => a - b),
    stages = {};
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    if (a === b) continue;
    const active = new Set(intervals.filter((x) => x.startMs <= a && x.endMs >= b).map((x) => x.stage));
    if (!active.size) continue;
    const stage = active.size === 1 ? [...active][0] : "cross-stage-overlap";
    stages[stage] = (stages[stage] ?? 0) + (b - a);
  }
  return stages;
}
const summary = [],
  timeline = [],
  gpuProfiles = [],
  workloads = [],
  memory = [],
  sssr = [],
  traces = [];
const files = (await readdir(root)).filter(
  (x) =>
    /^(A\d-|B-|C-|E-|slice-|precheck-|smoke-)/.test(x) &&
    x.endsWith(".json") &&
    !x.includes("minimal-control")
);
for (const file of files) {
  const x = await read(file);
  if (!x.kind || !x.attempts) continue;
  const elapsed = x.ended - x.started,
    submits = x.submits,
    attempts = x.attempts;
  const row = {
    file,
    name: x.name,
    kind: x.kind,
    resolution: x.conditions.resolution,
    elapsedMs: elapsed,
    attempts: attempts.length,
    submitted: submits.length,
    attemptsPerSecond: (attempts.length * 1000) / elapsed,
    submittedPerSecond: (submits.length * 1000) / elapsed,
    presentedPerSecond: null,
    submissionIntervals: stats(delta(submits.map((x) => x.at))),
    renderSyncAll: stats(attempts.map((x) => x.end - x.at)),
    renderSyncSubmitted: stats(attempts.filter((x) => x.after > x.before).map((x) => x.end - x.at)),
    controls: stats(attempts.map((x) => x.controlsMs)),
    raf: stats(delta(x.raf)),
    completionLatency: stats(submits.map((x) => (x.completionAt === null ? null : x.completionAt - x.at))),
    finishCpu: stats(submits.map((x) => x.finishCpuMs)),
    submitCpu: stats(submits.map((x) => x.submitCpuMs)),
    preparationCpu: stats(x.preparations.map((x) => x.ms)),
    nonSubmitted: attempts.filter((x) => x.before === x.after).length,
    deferrals: Object.fromEntries(
      [...new Set(attempts.filter((x) => x.before === x.after).map((x) => x.deferral))].map((k) => [
        k,
        attempts.filter((x) => x.before === x.after && x.deferral === k).length
      ])
    ),
    longtasks: x.longtasks,
    longtaskMs: x.longtasks.reduce((a, b) => a + b.duration, 0),
    admissionBefore: x.before.admission,
    admissionAfter: x.after.admission,
    retentionBefore: x.before.retention,
    retentionAfter: x.after.retention,
    errors: x.errors,
    canonicalRetainedOnly: !!x.canonical?.retainedOnly
  };
  timeline.push({
    window: x.name,
    clock: "performance.now-ms",
    started: x.started,
    ended: x.ended,
    attempts,
    submits,
    raf: x.raf,
    longtasks: x.longtasks,
    preparations: x.preparations
  });
  memory.push({
    window: x.name,
    before: { report: x.before.report, resources: x.before.resources, retention: x.before.retention },
    after: { report: x.after.report, resources: x.after.resources, retention: x.after.retention },
    samples: x.samples
  });
  if (x.canonical?.catalogs) {
    const c = x.canonical,
      scopes = new Map(c.catalogs.scopes.map((x) => [x.id, x])),
      tops = new Map(c.catalogs.topologies.map((x) => [x.id, x])),
      frows = [];
    for (const f of c.frames) {
      const r = gpuFrameIntervals({ scope: (id) => scopes.get(id) }, f);
      const production = r.intervals
        .filter((x) => x.production)
        .map((i) => ({
          ...i,
          stage:
            tops.get(i.timing.topologyId)?.passes.find((p) => p.id === i.timing.passId)?.stage ??
            scopes.get(i.timing.scopeId).owner
        }));
      const ownerIntervals = {},
        scopeIntervals = {},
        counts = {},
        cpu = {},
        cpuPasses = {},
        sssrStage = {};
      for (const i of production) {
        const d = scopes.get(i.timing.scopeId);
        (ownerIntervals[d.owner] ??= []).push([i.startMs, i.endMs]);
        (scopeIntervals[`${d.id}:${d.name}`] ??= []).push([i.startMs, i.endMs]);
        counts[d.id] = (counts[d.id] ?? 0) + 1;
        if ([184, 185].includes(d.id)) {
          const call = x.dispatches.find(
            (q) => key(q.key) === key(f.key) && q.scopeId === d.id && q.occurrence === i.timing.occurrence
          );
          const stage = call ? `${call.stage}/${call.lobe}` : "unmapped";
          sssrStage[stage] = (sssrStage[stage] ?? 0) + i.endMs - i.startMs;
        }
      }
      for (const t of f.timings) {
        const d = scopes.get(t.scopeId);
        if (d.domain === "cpu" && t.status === "available") {
          const id = `${d.id}:${d.name}`;
          cpu[id] = (cpu[id] ?? 0) + t.durationMs;
          if (t.scopeId === 12) {
            const p = tops.get(t.topologyId)?.passes.find((p) => p.id === t.passId);
            const label = p?.logicalId ?? `pass-${t.passId}`;
            cpuPasses[label] = (cpuPasses[label] ?? 0) + t.durationMs;
          }
        }
      }
      let quantum = 0n;
      for (const t of f.timings) {
        if (scopes.get(t.scopeId).domain === "gpu" && t.rawStartNs && t.rawEndNs) {
          quantum = gcd(quantum, BigInt(t.rawEndNs) - BigInt(t.rawStartNs));
        }
      }
      const host = submits.find((s) => key(s.key) === key(f.key)),
        metrics = Object.fromEntries(
          f.metrics.filter((m) => m.status === "available").map((m) => [m.metricId, m.value])
        );
      const asyncJobs = c.jobs
        .filter((j) => key(j.sourceFrame) === key(f.key))
        .map((j) => ({
          id: j.id,
          owner: j.owner,
          kind: j.kind,
          state: j.state,
          queuedAtHostMs: j.queuedAtHostMs,
          startedAtHostMs: j.startedAtHostMs,
          endedAtHostMs: j.endedAtHostMs,
          wallMs:
            j.endedAtHostMs === null || j.startedAtHostMs === null
              ? null
              : j.endedAtHostMs - j.startedAtHostMs
        }));
      const fr = {
        key: f.key,
        context: f.context,
        complete: r.complete,
        commandMs: r.commandMs,
        productionUnionMs: r.productionUnionMs,
        unattributedMs: r.unattributedMs,
        overlapMs: r.overlapMs,
        missing: r.missing,
        invalidIntervals: r.invalidIntervals,
        outside: r.outside,
        mixedClocks: r.mixedClocks,
        incompleteReasons: f.incompleteReasons,
        quantumNs: String(quantum),
        stageDisjoint: disjoint(production),
        owners: Object.fromEntries(Object.entries(ownerIntervals).map(([k, v]) => [k, union(v)])),
        scopes: Object.fromEntries(Object.entries(scopeIntervals).map(([k, v]) => [k, union(v)])),
        counts,
        cpu,
        cpuPasses,
        sssrStages: sssrStage,
        submission: host ?? null,
        asyncJobs,
        intervals: production.map(({ timing, ...i }) => ({
          ...i,
          scopeId: timing.scopeId,
          passId: timing.passId,
          occurrence: timing.occurrence,
          rawStartNs: timing.rawStartNs,
          rawEndNs: timing.rawEndNs
        }))
      };
      frows.push(fr);
      if (x.kind === "workload") {
        let geo = {};
        const names = [
          "lastWindowCount",
          "status",
          "generation",
          "groupTasks",
          "visitedNodes",
          "selectedClusters",
          "predictedNodes",
          "recoveredNodes",
          "transformedVertices",
          "emittedVertices",
          "emittedTriangles",
          "culledTriangles",
          "predictedClusters",
          "currentClusterTests",
          "rejectPressure",
          "selectedVertices"
        ];
        for (let i = 0; i < 16; i++) geo[names[i]] = metrics[`surface.audit.geometryControlWord${i}`] ?? null;
        for (const [low, hi] of [
          [8, 16],
          [9, 17],
          [10, 18],
          [15, 19]
        ])
          if (geo[names[low]] !== null)
            geo[names[low]] += (metrics[`surface.audit.geometryControlWord${hi}`] ?? 0) * 2 ** 32;
        const invalid = f.metrics
          .filter((m) => m.status !== "available")
          .map((m) => ({ id: m.metricId, status: m.status, reason: m.reason }));
        workloads.push({
          window: x.name,
          key: f.key,
          context: f.context,
          metrics,
          geometryControl: geo,
          unavailable: invalid
        });
      }
    }
    row.gpu = {
      frames: frows.length,
      complete: frows.filter((f) => f.complete).length,
      command: stats(frows.map((f) => f.commandMs)),
      productionUnion: stats(frows.map((f) => f.productionUnionMs)),
      unattributed: stats(frows.map((f) => f.unattributedMs)),
      overlap: stats(frows.map((f) => f.overlapMs)),
      missing: frows.reduce((s, f) => s + f.missing, 0),
      invalidIntervals: frows.reduce((s, f) => s + f.invalidIntervals, 0),
      quantumNs: [...new Set(frows.map((f) => f.quantumNs))],
      stages: aggregates(frows.map((f) => f.stageDisjoint)),
      owners: aggregates(frows.map((f) => f.owners)),
      scopes: aggregates(frows.map((f) => f.scopes)),
      scopeCounts: aggregates(frows.map((f) => f.counts)),
      cpuInclusive: aggregates(frows.map((f) => f.cpu)),
      cpuPasses: aggregates(frows.map((f) => f.cpuPasses)),
      sssrStages: aggregates(frows.map((f) => f.sssrStages)),
      capture: c.capture,
      identityMissing: frows.filter((f) => !f.submission).length,
      feedbackJobFrames: frows.filter((f) => f.asyncJobs.some((j) => j.kind === "feedback-consume")).length,
      feedbackAsyncWall: stats(
        frows.flatMap((f) => f.asyncJobs.filter((j) => j.kind === "feedback-consume").map((j) => j.wallMs))
      ),
      pairedCompletion: stats(
        frows.map((f) => (f.submission ? f.submission.completionAt - f.submission.at : null))
      ),
      canonicalSubmissionIntervals: stats(
        delta(frows.map((f) => f.submission?.at).filter((x) => x !== undefined))
      )
    };
    gpuProfiles.push({ window: x.name, frames: frows });
    await save(`gpu-pass-windows/${x.name}.json`, { window: x.name, frames: frows });
    // A representative canonical capture exports through the existing validated exporter.
    if (["A0-capture", "C-near", "E-1280x720-capture"].includes(x.name)) {
      try {
        await mkdir(resolve(root, "traces"), { recursive: true });
        for (const trace of exportCaptureTraces(c)) {
          const path = `traces/${x.name}-${trace.fileName}`;
          await writeFile(resolve(root, path), [...trace.chunks()].join(""));
          traces.push({ window: x.name, file: path, clock: trace.clockDomain });
        }
      } catch (e) {
        traces.push({ window: x.name, error: String(e) });
      }
    }
  }
  summary.push(row);
}
const overhead = [];
for (let i = 0; i < 3; i++) {
  const before = summary.find((x) => x.name === `A${i}-normal-before`),
    after = summary.find((x) => x.name === `A${i}-normal-after`),
    live = summary.find((x) => x.name === `A${i}-live`),
    capture = summary.find((x) => x.name === `A${i}-capture`);
  if (!before || !after) continue;
  const control = await read(`A${i}-minimal-control.json`).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const normalMs = (before.submissionIntervals.mean + after.submissionIntervals.mean) / 2,
    normalCpu = (before.renderSyncSubmitted.mean + after.renderSyncSubmitted.mean) / 2;
  overhead.push({
    round: i,
    minimalControl: control ? {
      submitted: control.submitted,
      elapsedMs: control.ended - control.started,
      fps: (control.submitted * 1000) / (control.ended - control.started)
    } : null,
    normalIntervalMs: normalMs,
    normalRenderCpuMs: normalCpu,
    liveDeltaIntervalMs: live ? live.submissionIntervals.mean - normalMs : null,
    liveDeltaRenderCpuMs: live ? live.renderSyncSubmitted.mean - normalCpu : null,
    captureDeltaIntervalMs: capture ? capture.gpu.canonicalSubmissionIntervals.mean - normalMs : null,
    captureDeltaRenderCpuMs: capture ? capture.renderSyncSubmitted.mean - normalCpu : null,
    caveat:
      "Interleaved observations; browser-vsync-capped throughput, frequency, pipeline preparation and runtime Store costs confound deltas. Capture GPU absolute includes timestamp overhead; workload includes additional census passes."
  });
}
await save("summary.json", summary);
await save("frame-timeline.json", timeline);
await save("gpu-pass-profile.json", gpuProfiles);
await save(
  "gpu-pass-profile-index.json",
  gpuProfiles.map((x) => ({
    window: x.window,
    file: `gpu-pass-windows/${x.window}.json`,
    frames: x.frames.length
  }))
);
await save("workload-counters.json", workloads);
await save("memory-residency.json", memory);
await save("telemetry-overhead.json", overhead);
await save("traces/index.json", traces);
const baseWork = workloads.filter((x) => /^A\d-workload(?:-part\d+)?$/.test(x.window));
const workloadSummary = {
  baseline: aggregates(
    baseWork.map((x) => ({
      ...x.metrics,
      ...Object.fromEntries(Object.entries(x.geometryControl).map(([k, v]) => ["geometryControl." + k, v]))
    }))
  ),
  byWindow: Object.fromEntries(
    [...new Set(workloads.map((x) => x.window))].map((w) => [
      w,
      aggregates(
        workloads
          .filter((x) => x.window === w)
          .map((x) => ({
            ...x.metrics,
            ...Object.fromEntries(
              Object.entries(x.geometryControl).map(([k, v]) => ["geometryControl." + k, v])
            )
          }))
      )
    ])
  )
};
await save("workload-summary.json", workloadSummary);
try {
  const d = await read("surface-directory.json"),
    b = workloadSummary.baseline;
  const materialRows = d.routes.map((route, bin) => {
    const e = d.entries.find((e) => e.program === route.programIndex && e.bindingSet === route.bindingSet);
    return {
      ...route,
      bin,
      materialSlots: d.entries.filter((e) => e.bin === bin).map((e) => e.slot),
      pixels: b[`surface.audit.bin${bin}Pixels`]?.mean ?? null,
      tiles: b[`surface.audit.bin${bin}Tiles`]?.mean ?? null,
      inputs: e?.inputs.map((i) => i.name) ?? [],
      textureQueries: e?.textureQueries ?? [],
      staticQueryInvocations: e?.textureQueries.reduce((s, n) => s + n, 0) ?? 0
    };
  });
  await save("material-program-coverage.json", {
    rows: materialRows,
    pixelWeightedQueries:
      materialRows.reduce((s, r) => s + (r.pixels ?? 0) * r.staticQueryInvocations, 0) /
      (b["surface.audit.validPixels"]?.mean ?? 1),
    caveat:
      "Static native material query calls weighted by exact bin coverage; not texture instructions, cache misses or unconditional dynamic branch execution. Physical texture route/hardwareDomain per visible material is not instrumented."
  });
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
const sensorText = await readFile(resolve(root, "nvidia-smi.csv"), "utf8");
const sensorRows = sensorText
  .trim()
  .split(/\r?\n/)
  .slice(1)
  .map((line) => line.split(/,\s*/));
const sensorSummary = {
  rows: sensorRows.length,
  columns: sensorText.split(/\r?\n/)[0],
  metrics: Object.fromEntries(
    [
      [5, "usedMiB"],
      [7, "clockMHz"],
      [8, "memoryClockMHz"],
      [9, "temperatureC"],
      [10, "powerW"],
      [11, "gpuUtilizationPercent"],
      [12, "memoryUtilizationPercent"]
    ].map(([i, k]) => [k, stats(sensorRows.map((r) => parseFloat(r[i])))])
  ),
  pstates: [...new Set(sensorRows.map((r) => r[6]))]
};
await save("sensor-summary.json", sensorSummary);
const resolutionRows = summary.filter((x) => /^E-\d+x\d+-capture$/.test(x.name));
const fit = (points) => {
  const n = points.length;
  if (n < 3) return null;
  const xm = points.reduce((s, p) => s + p[0], 0) / n,
    ym = points.reduce((s, p) => s + p[1], 0) / n;
  const slope =
      points.reduce((s, p) => s + (p[0] - xm) * (p[1] - ym), 0) /
      points.reduce((s, p) => s + (p[0] - xm) ** 2, 0),
    intercept = ym - slope * xm;
  const residual = points.reduce((s, p) => s + (p[1] - (intercept + slope * p[0])) ** 2, 0),
    total = points.reduce((s, p) => s + (p[1] - ym) ** 2, 0);
  return {
    points,
    msPerMegapixel: slope,
    interceptMs: intercept,
    r2: total ? 1 - residual / total : null,
    warning:
      "Three ordered resolutions, one capture each; exploratory, correlated geometry/thermal/history work, not a causal bandwidth or ALU measurement"
  };
};
const models = {
  command: fit(
    resolutionRows.map((x) => [
      (x.resolution.internal[0] * x.resolution.internal[1]) / 1e6,
      x.gpu.command.mean
    ])
  ),
  stages: Object.fromEntries(
    [...new Set(resolutionRows.flatMap((x) => Object.keys(x.gpu.stages)))].map((k) => [
      k,
      fit(
        resolutionRows
          .filter((x) => x.gpu.stages[k])
          .map((x) => [(x.resolution.internal[0] * x.resolution.internal[1]) / 1e6, x.gpu.stages[k].mean])
      )
    ])
  )
};
await save("resolution-models.json", models);
try {
  const p = await read("CPU-sampling-profile.json");
  const nodes = new Map(p.nodes.map((n) => [n.id, n]));
  const self = {};
  for (let i = 0; i < p.samples.length; i++) {
    const id = p.samples[i];
    self[id] = (self[id] ?? 0) + (p.timeDeltas[i] ?? 0);
  }
  const ranked = Object.entries(self)
    .map(([id, us]) => ({
      microseconds: us,
      samples: p.samples.filter((x) => x === Number(id)).length,
      ...nodes.get(Number(id)).callFrame
    }))
    .sort((a, b) => b.microseconds - a.microseconds);
  await save("CPU-profile-summary.json", {
    durationUs: p.endTime - p.startTime,
    samplingIntervalUs: 1000,
    ranked,
    caveat:
      "Statistical main-thread self samples in a separate 5s profiler window, not per-frame deterministic CPU duration or multi-thread GPU-service attribution"
  });
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
console.log(
  summary.map((x) => ({
    name: x.name,
    fps: x.submittedPerSecond,
    cpu: x.renderSyncSubmitted.p50,
    gpu: x.gpu?.command.p50,
    complete: x.gpu?.complete,
    frames: x.gpu?.frames
  }))
);
console.log("Overhead", overhead);
console.log("Sensors", sensorSummary);
