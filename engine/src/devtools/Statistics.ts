import type { SampleStatus } from "./MetricCatalog.js";

export interface SeriesSummary {
  readonly count: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}

/** Cold capture-only statistics; nearest rank is shared by every consumer. Empty is unavailable. */
export function summarizeSeries(values: readonly number[]): SeriesSummary | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values];
  let sum = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw new RangeError("Non-finite series sample");
    }
    sum += value;
  }
  sorted.sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
  return {
    count: sorted.length,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    mean: sum / sorted.length,
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99)
  };
}

export function summarizeMetricCoverage(
  samples: readonly { status: SampleStatus }[]
): Readonly<Partial<Record<SampleStatus, number>>> {
  const counts: Partial<Record<SampleStatus, number>> = {};
  for (const sample of samples) {
    counts[sample.status] = (counts[sample.status] ?? 0) + 1;
  }
  return Object.freeze(counts);
}
