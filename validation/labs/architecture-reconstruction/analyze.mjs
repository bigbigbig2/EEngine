import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return { n: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? null,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
    p99: sorted[Math.ceil(sorted.length * 0.99) - 1] ?? null,
    max: sorted.at(-1) ?? null,
    mean: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null };
}

function tails(values) {
  return Object.fromEntries([30, 50, 100].map((threshold) => [threshold,
    values.filter((value) => Number.isFinite(value) && value > threshold).length]));
}

function scopeTime(frame, id) {
  const command = frame.timings.find((timing) => timing.scopeId === 227 && timing.status === "available");
  const timings = frame.timings.filter((timing) => timing.scopeId === id);
  if (!command || !timings.length || !timings.every((timing) =>
    timing.status === "available" && timing.clockDomain === command.clockDomain)) {
    return [];
  }
  return [timings.reduce((sum, timing) => sum + timing.durationMs, 0)];
}

function acceptedIntervals(attempts) {
  const accepted = attempts.filter((x) => x.after > x.before);
  return accepted.slice(1).map((x, i) => x.at - accepted[i].at);
}

export function graphByteLedger(dump) {
  if (!dump) return null;
  const schedule = new Map(dump.executablePassOrder.map((id, index) => [id, index]));
  const deltas = new Array(schedule.size + 1).fill(0);
  let unknown = 0;
  for (const resource of dump.resources) {
    if (!resource.transient || resource.firstUsePass === undefined) continue;
    if (resource.logicalBytes === undefined) { unknown++; continue; }
    deltas[schedule.get(resource.firstUsePass)] += resource.logicalBytes;
    deltas[schedule.get(resource.lastUsePass) + 1] -= resource.logicalBytes;
  }
  let active = 0, peak = 0;
  for (const delta of deltas) { active += delta; peak = Math.max(peak, active); }
  return { transientLogicalBytePeak: peak, unknownSizeCount: unknown,
    note: "logical executable lifetime peak; excludes pool retention, other owners and driver" };
}

export function summarizeRun(raw) {
  return {
    schemaVersion: 1, device: raw.probe?.adapterInfo, target: raw.target,
    targetMatched: raw.targetMatched, sourceChanged: raw.sourceChanged, harnessChanged: raw.harnessChanged,
    scene: raw.scene, failure: raw.failure ?? null,
    aggregate: Object.fromEntries(["normal", "timestamp"].map((kind) => {
      const windows = (raw.windows ?? []).filter((w) => w.kind === kind);
      const accepted = windows.flatMap((w) => w.attempts.filter((a) => a.after > a.before));
      const intervals = windows.flatMap((w) => w.intervals ?? []);
      const complete = intervals.filter((i) => i.complete);
      const union = complete.map((i) => i.productionUnionMs);
      const command = complete.map((i) => i.commandMs);
      return [kind, { accepted: accepted.length, gpuSamples: intervals.length,
        completeGpuSamples: complete.length,
        cpuAcceptedRenderMs: distribution(accepted.map((a) => a.cpuMs)),
        submitIntervalMs: distribution(windows.flatMap((w) => acceptedIntervals(w.attempts))),
        gpuCommandSpanMs: distribution(command),
        gpuProductionUnionMs: distribution(union),
        gpuCommandTailFrames: tails(command),
        gpuProductionTailFrames: tails(union),
        graphBytes: graphByteLedger(windows[0]?.after?.graph?.dump) }];
    })),
    windows: (raw.windows ?? []).map((window) => ({
      kind: window.kind, complete: window.complete, ...(window.giTrace ? { giTrace: window.giTrace } : {}),
      attempts: window.attempts.length,
      accepted: window.attempts.filter((x) => x.after > x.before).length,
      cpuRenderMs: distribution(window.attempts.map((x) => x.cpuMs)),
      submitIntervalsMs: distribution(acceptedIntervals(window.attempts)),
      gpuCommandSpanMs: distribution((window.intervals ?? []).map((x) => x.commandMs)),
      gpuProductionUnionMs: distribution((window.intervals ?? []).map((x) => x.productionUnionMs)),
      passTimesMs: Object.fromEntries([...new Set((window.capture?.frames ?? []).flatMap((f) =>
        f.timings.filter((t) => t.status === "available").map((t) => t.scopeId)))].map((id) =>
        [id, distribution(window.capture.frames.flatMap((frame) => scopeTime(frame, id)))])),
      cpuScopes: Object.fromEntries([...new Set((window.cpuScopes ?? []).map((x) => x.label))]
        .map((label) => [label, distribution(window.cpuScopes.filter((x) => x.label === label).map((x) => x.ms))])),
      resourceEventLoss: window.events?.droppedEvents ?? null,
      memory: window.after?.resources,
      unknown: ["hardware DRAM traffic", "registers/occupancy", "CPU worker busy", "physical per-resource VRAM"]
    })),
    errors: raw.errors,
    qualification: raw.targetMatched && !raw.failure && !raw.sourceChanged && !raw.harnessChanged && !raw.errors?.length &&
      (raw.windows ?? []).some((w) => w.kind === "timestamp") &&
      raw.windows.filter((w) => w.kind === "timestamp").every((w) => w.complete && w.intervals?.length &&
        w.intervals.every((i) => i.complete))
      ? "captured; inspect per-window completeness and scene availability" : "not qualified for requested target"
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = resolve(process.argv[2]);
  const summary = summarizeRun(JSON.parse(await readFile(input, "utf8")));
  await writeFile(resolve(process.argv[3] ?? input.replace(/\.json$/, "-summary.json")), JSON.stringify(summary, null, 2));
}
