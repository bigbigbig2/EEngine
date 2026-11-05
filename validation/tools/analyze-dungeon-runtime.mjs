import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const base = resolve(process.argv[2] ?? ".local/validation/dungeon-runtime-2026-11-04");
const load = async (p) => JSON.parse(await readFile(p, "utf8"));
export function distribution(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  const q = (p) => v[Math.max(0, Math.ceil(v.length * p) - 1)] ?? null;
  return {
    n: v.length,
    min: v[0] ?? null,
    mean: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null,
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    max: v.at(-1) ?? null,
  };
}
const delta = (values) => values.slice(1).map((v, i) => v - values[i]);
export function summarizeCapture(c) {
  const scopes = new Map(c.catalogs.scopes.map((s) => [s.id, s]));
  const topologies = new Map(
    c.catalogs.topologies.map((t) => [t.id, new Map(t.passes.map((p) => [p.id, p]))]),
  );
  const byOwner = {},
    byStage = {},
    byScope = {},
    metrics = {},
    cpuScopes = {},
    statuses = {};
  const spans = [],
    passSums = [],
    unions = [],
    uncovered = [],
    completion = [],
    attempt = [],
    cpu = [];
  const push = (table, key, value) => (table[key] ??= []).push(value);
  for (const f of c.frames) {
    const owner = {},
      stage = {},
      scope = {},
      cpuFrame = {},
      intervals = [];
    const full = f.timings.find((t) => t.scopeId === 227 && t.status === "available");
    if (full) spans.push(full.durationMs);
    if (f.cpuEndMs != null) attempt.push(f.cpuEndMs - f.cpuBeginMs);
    if (f.completionObservedAtHostMs != null && f.issuedAtHostMs != null)
      completion.push(f.completionObservedAtHostMs - f.issuedAtHostMs);
    for (const t of f.timings) {
      statuses[t.status] = (statuses[t.status] ?? 0) + 1;
      if (t.status !== "available") continue;
      const s = scopes.get(t.scopeId);
      if (s.domain === "cpu") {
        cpuFrame[s.name] = (cpuFrame[s.name] ?? 0) + t.durationMs;
        continue;
      }
      if (t.scopeId === 227) continue;
      const p = topologies.get(t.topologyId)?.get(t.passId);
      owner[s.owner] = (owner[s.owner] ?? 0) + t.durationMs;
      const stageName = p?.stage ?? "outside-framegraph";
      stage[stageName] = (stage[stageName] ?? 0) + t.durationMs;
      let name = `${s.name} #${t.occurrence}`;
      if (t.scopeId === 185)
        name = `SSSR/${["base classify", "base intersect", "base reproject", "base prefilter", "base resolve", "coat classify", "coat intersect", "coat reproject", "coat prefilter", "coat resolve", "finish"][t.occurrence] ?? t.occurrence}`;
      scope[name] = (scope[name] ?? 0) + t.durationMs;
      if (full && t.rawStartNs && t.rawEndNs)
        intervals.push([
          Number(BigInt(t.rawStartNs) - BigInt(full.rawStartNs)) / 1e6,
          Number(BigInt(t.rawEndNs) - BigInt(full.rawStartNs)) / 1e6,
        ]);
    }
    for (const [key, value] of Object.entries(owner)) push(byOwner, key, value);
    for (const [key, value] of Object.entries(stage)) push(byStage, key, value);
    for (const [key, value] of Object.entries(scope)) push(byScope, key, value);
    for (const [key, value] of Object.entries(cpuFrame)) push(cpuScopes, key, value);
    cpu.push(
      (cpuFrame["Scene prepare"] ?? 0) +
        (cpuFrame["View prepare (synchronous segment)"] ?? 0) +
        (cpuFrame.Execute ?? 0),
    );
    const sum = Object.values(owner).reduce((a, b) => a + b, 0);
    passSums.push(sum);
    intervals.sort((a, b) => a[0] - b[0]);
    let end = -Infinity,
      union = 0;
    for (const [a, b] of intervals) {
      union += Math.max(0, b - Math.max(a, end));
      end = Math.max(end, b);
    }
    unions.push(union);
    if (full) uncovered.push(full.durationMs - union);
    for (const m of f.metrics) if (m.status === "available") push(metrics, m.metricId, m.value);
  }
  const summarize = (table) =>
    Object.fromEntries(
      Object.entries(table)
        .map(([k, v]) => [k, distribution(v)])
        .sort((a, b) => (b[1].mean ?? 0) - (a[1].mean ?? 0)),
    );
  return {
    capture: c.capture.state,
    reasons: c.capture.reasons,
    frames: c.frames.length,
    incompleteFrames: c.frames.filter((f) => f.finalization !== "complete").length,
    statuses,
    span: distribution(spans),
    nativeSum: distribution(passSums),
    nativeUnion: distribution(unions),
    uncovered: distribution(uncovered),
    attemptWall: distribution(attempt),
    synchronousScopes: distribution(cpu),
    completionObservation: distribution(completion),
    gpuStartInterval: distribution(
      delta(
        c.frames
          .map((f) => f.timings.find((t) => t.scopeId === 227 && t.status === "available")?.rawStartNs)
          .filter(Boolean)
          .map((v, _, a) => Number(BigInt(v) - BigInt(a[0])) / 1e6),
      ),
    ),
    submittedInterval: distribution(delta(c.frames.map((f) => f.issuedAtHostMs).filter(Number.isFinite))),
    owners: summarize(byOwner),
    stages: summarize(byStage),
    scopes: summarize(byScope),
    cpuScopes: summarize(cpuScopes),
    metrics: summarize(metrics),
    overhead: c.overhead,
    auxiliaryDropped: c.capture.auxiliaryDroppedRecords,
  };
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
const result = {};
for (const entry of await readdir(base, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const dir = resolve(base, entry.name);
  let r;
  try {
    r = await load(resolve(dir, "report.json"));
  } catch {
    continue;
  }
  const suite = {
    options: r.options,
    completed: r.completed,
    failure: r.failure,
    errors: r.errors,
    windows: [],
  };
  for (const w of r.windows) {
    const raw = await load(resolve(dir, w.file));
    const obs = raw.after.observations;
    const before = raw.beforeReport,
      after = raw.afterReport;
    const counts = Object.fromEntries(
      Object.keys(raw.after.counts).map((k) => [
        k,
        (raw.after.counts[k] - (raw.before.counts[k] ?? 0)) / w.submitted,
      ]),
    );
    const intervals = obs.intervals;
    const cb = obs.callbacks.filter((s) => s.submitted);
    const raf = delta(raw.after.raf.map((s) => s.timestamp));
    const lt = raw.after.longTasks.filter((t) => t.at >= raw.before.at && t.at < raw.after.at);
    const sensor = r.sensors.filter((s) => s.at >= raw.hostStart && s.at <= raw.hostEnd);
    const wd = {
      ...w,
      raf: distribution(raf),
      rafFps: (raf.length * 1000) / raf.reduce((a, b) => a + b, 0),
      intervals: distribution(intervals),
      synchronousSubmittedCpu: distribution(cb.map((s) => s.cpuMs)),
      allRenderCallCpu: distribution([...obs.cpu.normal, ...obs.cpu.profiled]),
      independentRenderCpu: distribution(
        (raw.after.renderCalls ?? []).filter((c) => c.after > c.first).map((c) => c.ms),
      ),
      slow: {
        over16_67: intervals.filter((x) => x > 16.667).length,
        over33_33: intervals.filter((x) => x > 33.334).length,
        over50: intervals.filter((x) => x > 50).length,
        over100: intervals.filter((x) => x > 100).length,
      },
      longTasks: { ...distribution(lt.map((t) => t.ms)), total: lt.reduce((s, t) => s + t.ms, 0) },
      callbacks: {
        sampled: obs.callbacks.length,
        syncSubmitted: cb.length,
        noSyncSubmit: obs.callbacks.length - cb.length,
        sources: obs.callbacks.reduce((v, c) => {
          v[c.source] = (v[c.source] ?? 0) + 1;
          return v;
        }, {}),
      },
      submissionBefore: before.stable.submission,
      submissionAfter: after.stable.submission,
      memory: {
        before: before.resourceAccounting,
        after: after.resourceAccounting,
        beforeGeometry: before.geometryPages,
        afterGeometry: after.geometryPages,
        beforeTexture: before.texture,
        afterTexture: after.texture,
        budget: after.resourceBudget,
      },
      apiPerFrame: counts,
      sensors: {
        temp: distribution(sensor.map((s) => Number(s.values[3]))),
        gpuUtil: distribution(sensor.map((s) => Number(s.values[4]))),
        memoryUtil: distribution(sensor.map((s) => Number(s.values[5]))),
        graphicsMHz: distribution(sensor.map((s) => Number(s.values[6]))),
        memoryMiB: distribution(sensor.map((s) => Number(s.values[10]))),
        thermal: sensor.map((s) => s.values.slice(12)),
      },
      cdpDelta: Object.fromEntries(
        ["TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "JSHeapUsedSize"].map(
          (k) => [k, raw.afterMetrics[k] - raw.beforeMetrics[k]],
        ),
      ),
      gpu: raw.captureFile ? summarizeCapture(await load(resolve(dir, raw.captureFile))) : null,
    };
    suite.windows.push(wd);
  }
  result[entry.name] = suite;
}
await writeFile(resolve(base, "analysis.json"), JSON.stringify(result, null, 2));
// Pool raw samples, never average percentiles from separate windows.
const pooled = {};
for (const [name, suite, pattern] of [
  ["default-off", "baseline", /^default-off/],
  ["default-gpu", "baseline", /^default-gpu/],
  ["near-streaming-off", "baseline", /^interior-off-0$/],
  ["near-stable-off", "baseline", /^interior-off-[12]$/],
  ["near-stable-gpu", "baseline", /^interior-gpu-[12]$/],
  ["motion-off", "baseline", /^motion-/],
  ["recovery-off", "baseline", /^post-motion-immediate/],
  ["recovery-gpu", "baseline", /^post-motion-gpu/],
]) {
  const selected = result[suite]?.windows.filter((w) => pattern.test(w.name)) ?? [];
  if (!selected.length) continue;
  const windows = await Promise.all(selected.map((w) => load(resolve(base, suite, w.file))));
  const captures = await Promise.all(
    windows.filter((w) => w.captureFile).map((w) => load(resolve(base, suite, w.captureFile))),
  );
  const rawIntervals = windows.flatMap((w) => w.after.observations.intervals);
  const submitted = windows.reduce((n, w) => n + w.after.frame - w.before.frame, 0);
  const wallMs = windows.reduce((n, w) => n + w.after.at - w.before.at, 0);
  const capture = captures.length
    ? summarizeCapture({
        ...captures[0],
        frames: captures.flatMap((c) => c.frames),
        catalogs: { ...captures[0].catalogs, topologies: captures.flatMap((c) => c.catalogs.topologies) },
      })
    : null;
  if (capture) {
    capture.gpuStartInterval = distribution(
      captures.flatMap((c) => {
        const starts = c.frames
          .map((f) => f.timings.find((t) => t.scopeId === 227 && t.status === "available")?.rawStartNs)
          .filter(Boolean);
        return delta(starts.map((v) => Number(BigInt(v) - BigInt(starts[0])) / 1e6));
      }),
    );
    capture.submittedInterval = distribution(
      captures.flatMap((c) => delta(c.frames.map((f) => f.issuedAtHostMs).filter(Number.isFinite))),
    );
    capture.auxiliaryDropped = captures.reduce((n, c) => n + (c.capture.auxiliaryDroppedRecords ?? 0), 0);
    capture.overhead = captures.map((c) => c.overhead);
  }
  pooled[name] = {
    submitted,
    wallMs,
    fps: (submitted * 1000) / wallMs,
    interval: distribution(rawIntervals),
    cpu: distribution(
      windows.flatMap((w) => w.after.observations.callbacks.filter((c) => c.submitted).map((c) => c.cpuMs)),
    ),
    raf: distribution(windows.flatMap((w) => delta(w.after.raf.map((r) => r.timestamp)))),
    slow50: rawIntervals.filter((x) => x > 50).length,
    slow100: rawIntervals.filter((x) => x > 100).length,
    capture,
  };
}
await writeFile(resolve(base, "pooled.json"), JSON.stringify(pooled, null, 2));
if (result.profile?.completed) {
  const profile = await load(resolve(base, "profile/cpu.cpuprofile"));
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const cpu = {},
    allocations = {};
  const label = (f) => `${f.functionName} @ ${f.url}:${f.lineNumber + 1}`;
  for (let i = 0; i < profile.samples.length; i++) {
    const key = label(nodes.get(profile.samples[i]).callFrame);
    cpu[key] = (cpu[key] ?? 0) + profile.timeDeltas[i] / 1000;
  }
  const sampledAllocations = await load(resolve(base, "profile/allocations.json"));
  const visit = (node) => {
    const key = label(node.callFrame);
    allocations[key] = (allocations[key] ?? 0) + node.selfSize;
    for (const child of node.children ?? []) visit(child);
  };
  visit(sampledAllocations.head);
  const trace = await load(resolve(base, "profile/trace.json"));
  const sorted = (values) => Object.entries(values).sort((a, b) => b[1] - a[1]);
  await writeFile(
    resolve(base, "profile/profile-analysis.json"),
    JSON.stringify(
      {
        cpu: sorted(cpu),
        allocations: sorted(allocations),
        cpuSpanMs: (profile.endTime - profile.startTime) / 1000,
        gc: trace.traceEvents
          .filter((e) => e.ph === "X" && /MinorGC|MajorGC|V8.GCScavenger$/.test(e.name))
          .map((e) => ({ name: e.name, ms: e.dur / 1000, ts: e.ts, pid: e.pid, tid: e.tid })),
        note: "Sampling estimates, including collected allocations. GC events include nested and worker events; never sum as main-thread pause time.",
      },
      null,
      2,
    ),
  );
}
for (const [name, suite] of Object.entries(result))
  console.log(
    JSON.stringify({
      suite: name,
      failure: suite.failure,
      windows: suite.windows.map((w) => ({
        name: w.name,
        fps: +w.fps.toFixed(2),
        cpu: w.synchronousSubmittedCpu.p50,
        gpu: w.gpu?.span.p50,
        gpu95: w.gpu?.span.p95,
        interval95: w.intervals.p95,
        temp: w.sensors.temp.p50,
        clock: w.sensors.graphicsMHz.p50,
        longTasks: w.longTasks.n,
        top: w.gpu
          ? Object.entries(w.gpu.owners)
              .slice(0, 5)
              .map(([k, v]) => [k, +v.p50.toFixed(3)])
          : null,
      })),
    }),
  );

}
