// Offline summariser for dungeon-runtime-ablation.mjs artifacts.
// Reads only raw capture / observation JSON; never touches production sources.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const base = resolve(process.argv[2] ?? ".local/validation/dungeon-runtime-2026-11-05/ablation");
const load = async (p) => JSON.parse(await readFile(resolve(base, p), "utf8"));
const distribution = (values) => {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  const q = (p) => v[Math.max(0, Math.ceil(v.length * p) - 1)] ?? null;
  return {
    n: v.length,
    mean: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null,
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    max: v.at(-1) ?? null,
  };
};
const delta = (values) => values.slice(1).map((v, i) => v - values[i]);
const summarize = (table) =>
  Object.fromEntries(
    Object.entries(table)
      .map(([k, v]) => [k, distribution(v)])
      .sort((a, b) => (b[1].mean ?? 0) - (a[1].mean ?? 0)),
  );

function summarizeCapture(c) {
  const scopes = new Map(c.catalogs.scopes.map((s) => [s.id, s]));
  const topologies = new Map(
    c.catalogs.topologies.map((t) => [t.id, new Map(t.passes.map((p) => [p.id, p]))]),
  );
  const byOwner = {}, byStage = {}, byScope = {}, cpuScopes = {}, statuses = {};
  const spans = [], passSums = [], unions = [], uncovered = [], completion = [], attempt = [], cpu = [];
  const push = (table, key, value) => (table[key] ??= []).push(value);
  for (const f of c.frames) {
    const owner = {}, stage = {}, scope = {}, cpuFrame = {}, intervals = [];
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
    for (const [k, v] of Object.entries(owner)) push(byOwner, k, v);
    for (const [k, v] of Object.entries(stage)) push(byStage, k, v);
    for (const [k, v] of Object.entries(scope)) push(byScope, k, v);
    for (const [k, v] of Object.entries(cpuFrame)) push(cpuScopes, k, v);
    cpu.push(
      (cpuFrame["Scene prepare"] ?? 0) +
        (cpuFrame["View prepare (synchronous segment)"] ?? 0) +
        (cpuFrame.Execute ?? 0),
    );
    passSums.push(Object.values(owner).reduce((a, b) => a + b, 0));
    intervals.sort((a, b) => a[0] - b[0]);
    let end = -Infinity, union = 0;
    for (const [a, b] of intervals) {
      union += Math.max(0, b - Math.max(a, end));
      end = Math.max(end, b);
    }
    unions.push(union);
    if (full) uncovered.push(full.durationMs - union);
  }
  const starts = c.frames
    .map((f) => f.timings.find((t) => t.scopeId === 227 && t.status === "available")?.rawStartNs)
    .filter(Boolean)
    .map((v, _, a) => Number(BigInt(v) - BigInt(a[0])) / 1e6);
  return {
    state: c.capture.state,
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
    gpuStartInterval: distribution(delta(starts)),
    submittedInterval: distribution(delta(c.frames.map((f) => f.issuedAtHostMs).filter(Number.isFinite))),
    owners: summarize(byOwner),
    stages: summarize(byStage),
    scopes: summarize(byScope),
    cpuScopes: summarize(cpuScopes),
    gapP50: distribution(delta(starts)).p50 != null && distribution(spans).p50 != null
      ? distribution(delta(starts)).p50 - distribution(spans).p50
      : null,
  };
}

const report = await load("report.json");
const sensors = report.sensors ?? [];
const sensorWindow = (w) => {
  const from = w.mode === "off" ? w.wallMs : null;
  const at = report.windows.indexOf(w);
  // Windows are recorded in phase order; use the nearest sensor samples by phase name.
  return sensors.filter((s) => s.phase === w.name || s.phase === w.name.replace(/-off$|-gpu$/, ""));
};
const result = { schema: "dungeon-ablation-summary-v1", revision: report.revision, url: report.url,
  options: report.options, completed: report.completed ?? false, failure: report.failure ?? null,
  loaded: {
    firstUsefulMs: report.firstUseful?.load?.firstUsefulMs ?? null,
    fullQualityMs: report.loaded?.load?.fullQualityMs ?? null,
    triangles: report.loaded?.asset?.triangles ?? null,
    resolution: report.loaded?.renderState?.resolution ?? null,
  },
  windows: [] };

for (const w of report.windows) {
  const row = { name: w.name, mode: w.mode, fps: w.fps, submitted: w.submitted, wallMs: w.wallMs,
    negotiated: w.negotiated ?? null, captureState: w.captureState ?? null };
  const localSensors = sensorWindow(w);
  row.sensors = {
    temp: distribution(localSensors.map((s) => Number(s.values[3]))),
    graphicsMHz: distribution(localSensors.map((s) => Number(s.values[6]))),
    gpuUtil: distribution(localSensors.map((s) => Number(s.values[4]))),
    memoryMiB: distribution(localSensors.map((s) => Number(s.values[10]))),
  };
  if (w.mode === "off" && w.file) {
    const raw = await load(w.file);
    const obs = raw.after.observations;
    const cb = obs.callbacks.filter((s) => s.submitted);
    row.raf = distribution(delta(raw.after.raf.map((s) => s.timestamp)));
    row.intervals = distribution(obs.intervals);
    row.synchronousSubmittedCpu = distribution(cb.map((s) => s.cpuMs));
    row.independentRenderCpu = distribution((raw.after.renderCalls ?? []).filter((c) => c.after > c.first).map((c) => c.ms));
    row.slow = {
      over50: obs.intervals.filter((x) => x > 50).length,
      over100: obs.intervals.filter((x) => x > 100).length,
    };
    row.longTasks = distribution(
      raw.after.longTasks.filter((t) => t.at >= raw.before.at && t.at < raw.after.at).map((t) => t.ms),
    );
    row.callbacks = { sampled: obs.callbacks.length, syncSubmitted: cb.length };
  }
  if (w.mode === "gpu" && w.captureFile) {
    const capture = await load(w.captureFile);
    row.gpu = summarizeCapture(capture);
  }
  result.windows.push(row);
}

// Per-variant aggregation over rounds, keeping raw samples separate.
const byVariant = {};
for (const w of result.windows) {
  const key = w.name.replace(/-\d+-(off|gpu)$/, "").replace(/-(off|gpu)$/, "");
  (byVariant[key] ??= { off: [], gpu: [] })[w.mode].push(w.name);
}
result.variants = {};
for (const [key, wins] of Object.entries(byVariant)) {
  const offs = wins.off.map((n) => result.windows.find((w) => w.name === n));
  const gpus = wins.gpu.map((n) => result.windows.find((w) => w.name === n));
  result.variants[key] = {
    offFps: offs.map((w) => w.fps),
    offCpuP50: offs.map((w) => w.synchronousSubmittedCpu?.p50 ?? null),
    gpuSpanP50: gpus.map((w) => w.gpu?.span.p50 ?? null),
    gpuSpanP95: gpus.map((w) => w.gpu?.span.p95 ?? null),
    gpuStartIntervalP50: gpus.map((w) => w.gpu?.gpuStartInterval.p50 ?? null),
    gapP50: gpus.map((w) => w.gpu?.gapP50 ?? null),
    graphicsMHz: gpus.map((w) => w.sensors.graphicsMHz.p50 ?? null),
    owners: Object.fromEntries(
      Object.keys(gpus[0]?.gpu?.owners ?? {}).map((owner) => [
        owner,
        gpus.map((w) => w.gpu?.owners[owner]?.p50 ?? null),
      ]),
    ),
  };
}

// Pixel scaling fit: fixed part a and pixel slope b from all-on / scale75 / scale50.
const fit = (ys) => {
  const xs = [1, 0.5625, 0.25];
  if (ys.some((y) => y == null)) return null;
  const mx = xs.reduce((s, x) => s + x, 0) / 3;
  const my = ys.reduce((s, y) => s + y, 0) / 3;
  const sxy = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0);
  const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const b = sxy / sxx, a = my - b * mx;
  const ssr = ys.reduce((s, y, i) => s + (y - (a + b * xs[i])) ** 2, 0);
  const sst = ys.reduce((s, y) => s + (y - my) ** 2, 0);
  return { a, b, r2: sst > 0 ? 1 - ssr / sst : null };
};
result.pixelFit = {};
for (const round of [0, 1]) {
  const names = ["all-on", "scale75", "scale50"].map((v) => `${v}-${round}-gpu`);
  const wins = names.map((n) => result.windows.find((w) => w.name === n));
  if (wins.some((w) => !w?.gpu)) continue;
  const keys = Object.keys(wins[0].gpu.owners).filter((k) => wins[0].gpu.owners[k].mean > 0.2);
  result.pixelFit[`round${round}`] = Object.fromEntries(
    keys.map((k) => [k, fit(wins.map((w) => w.gpu.owners[k]?.p50 ?? null))]),
  );
  result.pixelFit[`round${round}`]["__span"] = fit(wins.map((w) => w.gpu.span.p50));
}

await writeFile(resolve(base, "summary.json"), JSON.stringify(result, null, 2));
for (const w of result.windows) {
  if (w.mode !== "gpu") continue;
  console.log(
    JSON.stringify({
      name: w.name,
      span: +w.gpu.span.p50.toFixed(2),
      span95: +w.gpu.span.p95.toFixed(2),
      start: w.gpu.gpuStartInterval.p50 != null ? +w.gpu.gpuStartInterval.p50.toFixed(2) : null,
      gap: w.gpu.gapP50 != null ? +w.gpu.gapP50.toFixed(2) : null,
      mhz: w.sensors.graphicsMHz.p50,
      temp: w.sensors.temp.p50,
      admission: w.negotiated?.coordinator?.admissionProfile ?? null,
      budget: w.negotiated?.coordinator?.transientOverlapBudget ?? null,
    }),
  );
}
console.log("summary ->", resolve(base, "summary.json"));
