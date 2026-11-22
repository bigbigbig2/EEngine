// Frame-budget breakdown of Renderer capture documents (testGpuCaptureFull).
// Usage: node validation/labs/zorah-interaction/frame-budget-analyze.mjs <label=capture.json> ...
// Reports, per capture: frame cadence (issue / GPU completion), CPU scopes,
// GPU scopes (ms per frame, calls, near-empty calls) and the GPU span not
// covered by any named scope. Read-only; needs `npm --prefix engine run build:test`.
import { readFileSync } from "node:fs";
import { NATIVE_SCOPE_CATALOG } from "../../../engine/.test-dist/devtools/NativeScopeCatalog.js";

const names = new Map(NATIVE_SCOPE_CATALOG.map((scope) => [scope.id, scope]));
const quantile = (values, q) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const round = (value) => Math.round(value * 100) / 100;

export function analyzeCapture(doc) {
  const names2 = new Map((doc.scopeNames ?? []).map((scope) => [scope.id, scope.name]));
  const frames = doc.frames.filter((frame) => frame.timings?.length);
  const perScope = new Map();
  const span = [];
  const issued = [];
  const completed = [];
  const cpu = [];
  for (const frame of frames) {
    const sums = new Map();
    for (const t of frame.timings) {
      if (t.status !== "available") continue;
      const entry = sums.get(t.scopeId) ?? { ms: 0, calls: 0, small: 0 };
      entry.ms += t.durationMs;
      entry.calls++;
      if (t.durationMs < 0.12) entry.small++;
      sums.set(t.scopeId, entry);
    }
    for (const [id, entry] of sums) {
      const list = perScope.get(id) ?? [];
      list.push(entry);
      perScope.set(id, list);
    }
    span.push(sums.get(227)?.ms ?? 0);
    if (Number.isFinite(frame.issuedAtHostMs)) issued.push(frame.issuedAtHostMs);
    if (Number.isFinite(frame.completionObservedAtHostMs)) completed.push(frame.completionObservedAtHostMs);
    if (Number.isFinite(frame.cpuBeginMs) && Number.isFinite(frame.cpuEndMs))
      cpu.push(frame.cpuEndMs - frame.cpuBeginMs);
  }
  const deltas = (values) => values.slice(1).map((value, index) => value - values[index]);
  const rows = [];
  let namedGpu = 0;
  for (const [id, list] of perScope) {
    const descriptor = names.get(id);
    const domain = descriptor?.domain ?? (id === 227 ? "gpu" : "?");
    const ms = list.map((entry) => entry.ms);
    // Frames where the scope did not run count as 0.
    while (ms.length < frames.length) ms.push(0);
    const row = {
      id,
      domain,
      name: descriptor?.name ?? names2.get(id) ?? "?",
      owner: descriptor?.owner ?? "",
      p50: round(quantile(ms, 0.5)),
      p90: round(quantile(ms, 0.9)),
      mean: round(ms.reduce((a, b) => a + b, 0) / frames.length),
      calls: round(
        quantile(
          list.map((entry) => entry.calls),
          0.5,
        ),
      ),
      small: round(
        quantile(
          list.map((entry) => entry.small),
          0.5,
        ),
      ),
    };
    rows.push(row);
    if (domain === "gpu" && id !== 227) namedGpu += row.mean;
  }
  rows.sort((a, b) => b.mean - a.mean);
  const spanMean = span.reduce((a, b) => a + b, 0) / Math.max(1, span.length);
  return {
    frames: frames.length,
    cadence: {
      issueIntervalP50: round(quantile(deltas(issued), 0.5)),
      issueIntervalP90: round(quantile(deltas(issued), 0.9)),
      completionIntervalP50: round(quantile(deltas(completed), 0.5)),
      completionIntervalP90: round(quantile(deltas(completed), 0.9)),
      issueToCompletionP50: round(
        quantile(
          frames
            .filter((f) => Number.isFinite(f.issuedAtHostMs) && Number.isFinite(f.completionObservedAtHostMs))
            .map((f) => f.completionObservedAtHostMs - f.issuedAtHostMs),
          0.5,
        ),
      ),
      cpuFrameP50: round(quantile(cpu, 0.5)),
    },
    gpuSpanP50: round(quantile(span, 0.5)),
    gpuSpanMean: round(spanMean),
    namedGpuMean: round(namedGpu),
    unattributedGpuMean: round(spanMean - namedGpu),
    rows,
  };
}

if (
  import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}` ||
  process.argv[1]?.endsWith("frame-budget-analyze.mjs")
) {
  const result = {};
  for (const argument of process.argv.slice(2)) {
    const [label, path] = argument.includes("=") ? argument.split("=") : [argument, argument];
    result[label] = analyzeCapture(JSON.parse(readFileSync(path, "utf8")));
  }
  const json = process.env.FRAME_BUDGET_JSON;
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    for (const [label, value] of Object.entries(result)) {
      console.log(`\n=== ${label}: ${value.frames} frames ===`);
      console.log("cadence", JSON.stringify(value.cadence));
      console.log(
        `GPU span p50 ${value.gpuSpanP50} ms, mean ${value.gpuSpanMean}; named GPU scopes ${value.namedGpuMean}; unattributed ${value.unattributedGpuMean}`,
      );
      for (const row of value.rows.filter((r) => r.mean >= 0.03).slice(0, 30)) {
        console.log(
          `${String(row.id).padStart(4)} ${row.domain.padEnd(3)} ${row.name.slice(0, 52).padEnd(52)} p50 ${String(row.p50).padStart(6)} p90 ${String(row.p90).padStart(6)} mean ${String(row.mean).padStart(6)} calls ${String(row.calls).padStart(4)} small ${row.small}`,
        );
      }
    }
  }
}
