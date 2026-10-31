import type { CaptureDocument, CapturedFrame } from "./CaptureSchema.js";
import type { SampleStatus, SampleValue } from "./MetricCatalog.js";
import { validateCaptureDocument, type CaptureParseLimits } from "./CaptureValidation.js";
import { summarizeSeries } from "./Statistics.js";

export interface ComparisonCondition {
  readonly name: string;
  readonly status: "equal" | "different" | "unknown";
  readonly baseline: string;
  readonly candidate: string;
}
export interface CaptureDistribution {
  readonly count: number;
  readonly min: number | string;
  readonly max: number | string;
  readonly p50: number | string;
  readonly p95: number | string;
  readonly p99: number | string;
}
export interface ComparisonSide {
  readonly distribution: CaptureDistribution | null;
  readonly statuses: Partial<Record<SampleStatus | "missing" | "excluded-frame", number>>;
  readonly reasons: Record<string, number>;
}
export interface CaptureComparisonRow {
  readonly id: string;
  readonly label: string;
  readonly coverage: string;
  readonly unit: string;
  readonly compatible: boolean;
  readonly deltaUnavailableReason: string | null;
  readonly baseline: ComparisonSide;
  readonly candidate: ComparisonSide;
  /** Candidate minus baseline nearest ranks; never a paired-frame or causal claim. */
  readonly delta: { p50: number | string; p95: number | string; p99: number | string } | null;
}
export interface CaptureComparison {
  readonly conditions: readonly ComparisonCondition[];
  readonly comparable: boolean;
  readonly rows: readonly CaptureComparisonRow[];
  readonly note: string;
}
interface Series {
  signature: string;
  label: string;
  coverage: string;
  unit: string;
  scalar: "number" | "u64";
  values: (number | string)[];
  statuses: ComparisonSide["statuses"];
  reasons: Record<string, number>;
  seen: number;
}

/** Cold, bounded by parser limits. Reads two terminal artifacts; never writes Runtime/history. */
export function compareCaptures(
  baseline: CaptureDocument,
  candidate: CaptureDocument,
  limits: Partial<CaptureParseLimits> = {}
): CaptureComparison {
  validateCaptureDocument(baseline, limits);
  validateCaptureDocument(candidate, limits);
  const conditions: ComparisonCondition[] = [];
  const check = (name: string, a: unknown, b: unknown, known = true) => {
    const left = canonical(a),
      right = canonical(b);
    conditions.push({
      name,
      status: !known || a == null || b == null ? "unknown" : left === right ? "equal" : "different",
      baseline: left,
      candidate: right
    });
  };
  const deviceKnown = (document: CaptureDocument) => {
    const adapter = document.environment.adapter as Record<string, unknown> | null;
    return (
      !!document.capture.conditions?.device ||
      (!!adapter &&
        [adapter.device, adapter.description].some((value) => typeof value === "string" && value.length > 0))
    );
  };
  check(
    "device",
    { browserAdapter: baseline.environment.adapter, hostDevice: baseline.capture.conditions?.device ?? null },
    {
      browserAdapter: candidate.environment.adapter,
      hostDevice: candidate.capture.conditions?.device ?? null
    },
    deviceKnown(baseline) && deviceKnown(candidate)
  );
  const driver = (document: CaptureDocument) =>
    document.capture.conditions?.driver ??
    (document.environment.adapter as Record<string, unknown> | null)?.driver;
  check("driver", driver(baseline), driver(candidate));
  check("browser", baseline.environment.browser, candidate.environment.browser);
  check("features", [...baseline.environment.features].sort(), [...candidate.environment.features].sort());
  check(
    "limits",
    baseline.environment.limits,
    candidate.environment.limits,
    Object.keys(baseline.environment.limits).length > 0 &&
      Object.keys(candidate.environment.limits).length > 0
  );
  for (const name of ["scene", "camera", "residency", "thermal"] as const) {
    check(name, baseline.capture.conditions?.[name], candidate.capture.conditions?.[name]);
  }
  check(
    "warmup successful frames",
    baseline.capture.warmupSuccessfulFrames,
    candidate.capture.warmupSuccessfulFrames
  );
  const baseConfigurations = configurations(baseline),
    nextConfigurations = configurations(candidate);
  check(
    "configuration / resolution / DPR / debug",
    baseConfigurations,
    nextConfigurations,
    baseConfigurations.length === 1 && nextConfigurations.length === 1
  );
  check("coverage / profiles / topology", coverage(baseline), coverage(candidate));
  check(
    "terminal state",
    baseline.capture.state,
    candidate.capture.state,
    baseline.capture.state === "finalized" && candidate.capture.state === "finalized"
  );
  const comparable = conditions.every((condition) => condition.status === "equal");
  const a = collect(baseline),
    b = collect(candidate);
  const rows: CaptureComparisonRow[] = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const left = a.get(id),
      right = b.get(id);
    const compatible = !!left && !!right && left.signature === right.signature;
    const base = side(left, baseline.frames.length),
      next = side(right, candidate.frames.length);
    let delta =
      comparable && compatible && base.distribution && next.distribution
        ? {
            p50: difference(next.distribution.p50, base.distribution.p50),
            p95: difference(next.distribution.p95, base.distribution.p95),
            p99: difference(next.distribution.p99, base.distribution.p99)
          }
        : null;
    let deltaUnavailableReason = !comparable
      ? "Unknown/different capture conditions"
      : !compatible
        ? "No shared semantic series"
        : !delta
          ? "No available eligible samples"
          : null;
    if (delta && Object.values(delta).some((value) => typeof value === "number" && !Number.isFinite(value))) {
      delta = null;
      deltaUnavailableReason = "Numeric delta exceeds finite f64 range";
    }
    rows.push({
      id,
      label: left?.label ?? right!.label,
      coverage: left?.coverage ?? right!.coverage,
      unit: left?.unit ?? right!.unit,
      compatible,
      deltaUnavailableReason,
      baseline: base,
      candidate: next,
      delta
    });
  }
  return {
    conditions,
    comparable,
    rows,
    note: "Independent available-sample distributions, not paired frames. Missing/partial/aborted samples are never zero. Scope occurrences are not added; correlations do not establish causality. Unknown or different conditions disable deltas."
  };
}

function canonical(value: unknown): string {
  if (value === undefined || value === null) {
    return "unknown";
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => JSON.stringify(key) + ":" + canonical(entry))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

function configurations(document: CaptureDocument): string[] {
  const used = new Set(document.frames.map((frame) => frame.context.configRevision));
  return [
    ...new Set(
      document.configurations
        .filter((config) => used.has(config.revision))
        .map(({ revision: _revision, outputRevision: _output, values, ...config }) =>
          canonical({ ...config, values: [...values].sort((a, b) => a.id.localeCompare(b.id)) })
        )
    )
  ].sort();
}
function coverage(document: CaptureDocument): string {
  const profiles = new Set(document.frames.map((frame) => frame.samplingProfileId));
  const topologies = new Set(document.frames.map((frame) => frame.context.topologyId));
  return canonical({
    sampling: [...document.capture.sampling].sort((a, b) => a.groupId.localeCompare(b.groupId)),
    profiles: document.catalogs.instrumentationProfiles
      .filter((profile) => profiles.has(profile.id))
      .map(({ id: _id, ...profile }) => ({
        ...profile,
        groups: [...profile.groups].sort(),
        timestampScopes: [...profile.timestampScopes].sort((a, b) => a - b)
      }))
      .map(canonical)
      .sort(),
    topologies: document.catalogs.topologies
      .filter((topology) => topologies.has(topology.id))
      .map(({ id: _id, ...topology }) => canonical(topology))
      .sort(),
    experiments: document.catalogs.experiments,
    epochs: document.session.deviceEpochs.length
  });
}
function collect(document: CaptureDocument): Map<string, Series> {
  const result = new Map<string, Series>();
  const metrics = new Map(document.catalogs.metrics.map((metric) => [metric.id, metric]));
  const scopes = new Map(document.catalogs.scopes.map((scope) => [scope.id, scope]));
  const topologies = new Map(document.catalogs.topologies.map((topology) => [topology.id, topology]));
  const add = (
    id: string,
    signature: string,
    unit: string,
    scalar: Series["scalar"],
    frame: CapturedFrame,
    status: SampleStatus,
    value: SampleValue,
    reason: string | null,
    label: string,
    coverage: string
  ) => {
    const series = result.get(id) ?? {
      signature,
      label,
      coverage,
      unit,
      scalar,
      values: [],
      statuses: {},
      reasons: Object.create(null) as Record<string, number>,
      seen: 0
    };
    if (series.signature !== signature) {
      throw new Error("Ambiguous comparison series: " + id);
    }
    series.seen++;
    // Partial/failed frames are reported but do not silently enter a success distribution.
    const eligible = frame.finalization === "complete" && frame.outcome === "submitted";
    series.statuses[status] = (series.statuses[status] ?? 0) + 1;
    if (!eligible) {
      series.statuses["excluded-frame"] = (series.statuses["excluded-frame"] ?? 0) + 1;
    }
    if (reason) {
      series.reasons[reason] = (series.reasons[reason] ?? 0) + 1;
    }
    if (eligible && status === "available" && value !== null) {
      series.values.push(value);
    }
    result.set(id, series);
  };
  for (const frame of document.frames) {
    add(
      "host.attempt-wall",
      "host.attempt-wall/v1",
      "ms",
      "number",
      frame,
      frame.cpuEndMs === null ? "unavailable" : "available",
      frame.cpuEndMs === null ? null : frame.cpuEndMs - frame.cpuBeginMs,
      null,
      "Attempt host wall (includes suspension)",
      "Admitted attempt host wall interval; not GPU time or asynchronous CPU busy"
    );
    for (const sample of frame.metrics) {
      const metric = metrics.get(sample.metricId)!;
      add(
        "metric:" + metric.id,
        canonical(metric),
        metric.unit,
        metric.scalar === "u64" ? "u64" : "number",
        frame,
        sample.status,
        sample.value,
        sample.reason,
        metric.id,
        metric.coverage
      );
    }
    const seen = new Set<string>();
    for (const timing of frame.timings) {
      const scope = scopes.get(timing.scopeId)!;
      const pass = topologies
        .get(timing.topologyId ?? -1)
        ?.passes.find((entry) => entry.id === timing.passId);
      const id = "scope:" + canonical([scope.id, pass?.logicalId ?? null, timing.occurrence]);
      if (seen.has(id)) {
        throw new Error("Duplicate scope occurrence in comparison frame");
      }
      seen.add(id);
      add(
        id,
        canonical({
          scope,
          pass: pass
            ? { logicalId: pass.logicalId, stage: pass.stage, owner: pass.owner, role: pass.role }
            : null
        }),
        "ms",
        "number",
        frame,
        timing.status,
        timing.durationMs,
        timing.reason,
        scope.name + " / " + (pass?.logicalId ?? "unassociated") + " #" + timing.occurrence,
        scope.domain +
          " / " +
          scope.owner +
          " / " +
          scope.role +
          " / " +
          (pass?.stage ?? "unassociated") +
          "; inclusive occurrence, never summed with parents"
      );
    }
  }
  return result;
}
function side(series: Series | undefined, frames: number): ComparisonSide {
  const statuses = { ...series?.statuses, missing: frames - (series?.seen ?? 0) };
  if (!series || series.values.length === 0) {
    return { distribution: null, statuses, reasons: series?.reasons ?? {} };
  }
  let distribution: CaptureDistribution;
  if (series.scalar === "u64") {
    const sorted = series.values.map((value) => BigInt(value)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rank = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!.toString();
    distribution = {
      count: sorted.length,
      min: sorted[0]!.toString(),
      max: sorted[sorted.length - 1]!.toString(),
      p50: rank(0.5),
      p95: rank(0.95),
      p99: rank(0.99)
    };
  } else {
    const { count, min, max, p50, p95, p99 } = summarizeSeries(series.values as number[])!;
    distribution = { count, min, max, p50, p95, p99 };
  }
  return { distribution, statuses, reasons: series.reasons };
}
function difference(a: number | string, b: number | string): number | string {
  return typeof a === "string" && typeof b === "string"
    ? (BigInt(a) - BigInt(b)).toString()
    : (a as number) - (b as number);
}
