import type { CaptureDocument } from "../devtools/CaptureSchema.js";
import { summarizeSeries, type SeriesSummary } from "../devtools/Statistics.js";
import { BENCHMARK_RESULT_SCHEMA_VERSION, type BenchmarkEnvironmentManifest } from "./EnvironmentManifest.js";
export { summarizeSeries } from "../devtools/Statistics.js";
export type { SeriesSummary } from "../devtools/Statistics.js";

export interface BenchmarkCaseManifest {
  id: string;
  name: string;
  sceneAssetHashes: string[];
  seed: number;
  cameraPathHash: string;
  requiredMetricIds?: readonly string[];
  requiredScopeIds?: readonly number[];
}
export interface BenchmarkSummary {
  cpuMs: Record<string, SeriesSummary>;
  gpuMs: Record<string, SeriesSummary>;
  /** Sum of measured native scope durations, never claimed as stage elapsed/envelope time. */
  gpuStageScopeSumMs: Record<string, SeriesSummary>;
  counters: Record<string, SeriesSummary>;
  gpuCounters: Record<string, SeriesSummary>;
  submits: SeriesSummary | null;
  readbackBytes: SeriesSummary | null;
  uploadBytes: SeriesSummary | null;
}
export interface BenchmarkResult {
  schemaVersion: number;
  environment: BenchmarkEnvironmentManifest;
  case: BenchmarkCaseManifest;
  capture: CaptureDocument;
  summary: BenchmarkSummary;
  diagnostics: { validationErrors: readonly string[] | null; deviceLostCount: number | null };
}

/** Offline consumer only. The captured Store segment is already finalized before this function runs. */
export function summarizeBenchmarkCapture(
  capture: CaptureDocument,
  environment: BenchmarkEnvironmentManifest,
  manifest: BenchmarkCaseManifest,
  diagnostics: BenchmarkResult["diagnostics"] = { validationErrors: null, deviceLostCount: null }
): BenchmarkResult {
  if (environment.schemaVersion !== BENCHMARK_RESULT_SCHEMA_VERSION) {
    throw new Error("Unsupported benchmark environment schema");
  }
  const scopes = new Map(capture.catalogs.scopes.map((scope) => [scope.id, scope]));
  const metrics = new Map(capture.catalogs.metrics.map((metric) => [metric.id, metric]));
  const topology = new Map(capture.catalogs.topologies.map((entry) => [entry.id, entry]));
  const cpu = new Map<string, number[]>(),
    gpu = new Map<string, number[]>(),
    stages = new Map<string, number[]>(),
    hostMetrics = new Map<string, number[]>(),
    gpuMetrics = new Map<string, number[]>();
  const append = (map: Map<string, number[]>, id: string, value: number) => {
    let values = map.get(id);
    if (!values) {
      values = [];
      map.set(id, values);
    }
    values.push(value);
  };
  for (const frame of capture.frames) {
    if (frame.cpuEndMs !== null) {
      append(cpu, "frame", frame.cpuEndMs - frame.cpuBeginMs);
    }
    const sums = new Map<string, { total: number; complete: boolean }>();
    const scopeTotals = new Map<number, { total: number; complete: boolean; gpu: boolean }>();
    for (const timing of frame.timings) {
      const descriptor = scopes.get(timing.scopeId)!;
      const scopeTotal = scopeTotals.get(timing.scopeId) ?? {
        total: 0,
        complete: descriptor.domain !== "gpu" || frame.incompleteReasons.length === 0,
        gpu: descriptor.domain === "gpu"
      };
      scopeTotal.complete &&= timing.status === "available" && timing.durationMs !== null;
      scopeTotal.total += timing.durationMs ?? 0;
      scopeTotals.set(timing.scopeId, scopeTotal);
      if (
        descriptor.domain !== "gpu" ||
        descriptor.role !== "production" ||
        timing.passId === null ||
        timing.topologyId === null
      ) {
        continue;
      }
      const pass = topology.get(timing.topologyId)?.passes.find((pass) => pass.id === timing.passId);
      if (!pass) {
        continue;
      }
      const sum = sums.get(pass.stage) ?? { total: 0, complete: frame.incompleteReasons.length === 0 };
      sum.complete &&= timing.status === "available" && timing.durationMs !== null;
      sum.total += timing.durationMs ?? 0;
      sums.set(pass.stage, sum);
    }
    for (const [id, total] of scopeTotals) {
      if (total.complete) {
        append(total.gpu ? gpu : cpu, String(id), total.total);
      }
    }
    for (const [stage, sum] of sums) {
      if (sum.complete) {
        append(stages, stage, sum.total);
      }
    }
    for (const sample of frame.metrics) {
      if (sample.status === "available" && typeof sample.value === "number") {
        append(
          metrics.get(sample.metricId)?.origin === "gpu" ? gpuMetrics : hostMetrics,
          sample.metricId,
          sample.value
        );
      }
    }
  }
  const summaries = (map: Map<string, number[]>): Record<string, SeriesSummary> =>
    Object.fromEntries([...map].map(([id, values]) => [id, summarizeSeries(values)!]));
  const allHost = summaries(hostMetrics);
  return {
    schemaVersion: BENCHMARK_RESULT_SCHEMA_VERSION,
    environment,
    case: manifest,
    capture,
    diagnostics,
    summary: {
      cpuMs: summaries(cpu),
      gpuMs: summaries(gpu),
      gpuStageScopeSumMs: summaries(stages),
      counters: allHost,
      gpuCounters: summaries(gpuMetrics),
      submits: summarizeSeries(
        capture.frames.map((frame) => (frame.context.submissionSerial === null ? 0 : 1))
      ),
      readbackBytes: allHost["command.readbackBytes"] ?? null,
      uploadBytes: allHost["command.bufferUploadBytes"] ?? null
    }
  };
}
export function serializeBenchmarkResult(result: BenchmarkResult): string {
  return JSON.stringify(result, null, 2);
}
