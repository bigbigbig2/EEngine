export const SAMPLE_STATUSES = [
  "available",
  "pending",
  "not-sampled",
  "not-instrumented",
  "not-applicable",
  "unavailable",
  "unknown",
  "dropped",
  "invalid"
] as const;
export type SampleStatus = (typeof SAMPLE_STATUSES)[number];
export type Scalar = "f64" | "u32" | "u64";
export type SampleValue = number | string | null;

export interface MetricDescriptor {
  readonly id: string;
  readonly semanticVersion: number;
  readonly unit: string;
  readonly scalar: Scalar;
  readonly origin: "cpu" | "gpu" | "feedback" | "ledger" | "model";
  readonly owner: string;
  readonly group: string;
  readonly coverage: string;
  readonly aggregation: "sum" | "last" | "distribution" | "none";
  readonly definition: string;
  readonly source: string;
}

export interface ScopeDescriptor {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
  readonly domain: "cpu" | "gpu";
  readonly role: "production" | "instrumentation" | "experiment";
}

export interface InstrumentationProfile {
  readonly id: string;
  readonly mode: "live" | "capture";
  readonly groups: readonly string[];
  readonly timestampScopes: readonly number[];
  readonly maxGpuIntervals: number;
  readonly maxReadbackBytesPerSample: number;
  readonly experimentId: string | null;
  readonly timestampEveryAttempts?: number;
}

export interface MetricSelection {
  /** Numeric catalog index, resolved once while preparing the profile. */
  readonly metric: number;
  readonly capability: "supported" | "not-instrumented" | "not-applicable" | "unavailable";
  readonly everyAttempts: number;
  readonly reason: string | null;
}

export interface PreparedProfile {
  readonly descriptor: InstrumentationProfile;
  readonly metrics: readonly MetricSelection[];
  readonly metricSlots: ReadonlyMap<number, number>;
}

/** Static descriptors only. No inference from names, labels or legacy ABI fields. */
export class MetricCatalog {
  readonly metrics: readonly MetricDescriptor[];
  readonly scopes: readonly ScopeDescriptor[];
  private readonly metricIndices = new Map<string, number>();
  private readonly scopeIndices = new Map<number, number>();

  constructor(metrics: readonly MetricDescriptor[], scopes: readonly ScopeDescriptor[]) {
    this.metrics = Object.freeze(metrics.map((descriptor) => Object.freeze({ ...descriptor })));
    this.scopes = Object.freeze(scopes.map((descriptor) => Object.freeze({ ...descriptor })));
    for (let index = 0; index < metrics.length; index++) {
      const metric = metrics[index]!;
      validateMetricDescriptor(metric);
      if (
        !metric.id ||
        this.metricIndices.has(metric.id) ||
        !metric.unit ||
        !metric.source ||
        !Number.isSafeInteger(metric.semanticVersion) ||
        metric.semanticVersion < 1
      ) {
        throw new Error("Invalid or duplicate metric descriptor");
      }
      this.metricIndices.set(metric.id, index);
    }
    for (let index = 0; index < scopes.length; index++) {
      const scope = scopes[index]!;
      validateScopeDescriptor(scope);
      if (!Number.isSafeInteger(scope.id) || scope.id < 0 || this.scopeIndices.has(scope.id)) {
        throw new Error("Invalid or duplicate scope descriptor");
      }
      this.scopeIndices.set(scope.id, index);
    }
  }

  metricIndex(id: string): number {
    const index = this.metricIndices.get(id);
    if (index === undefined) {
      throw new Error(`Unknown metric ${id}`);
    }
    return index;
  }

  scope(id: number): ScopeDescriptor {
    const index = this.scopeIndices.get(id);
    if (index === undefined) {
      throw new Error(`Unknown scope ${id}`);
    }
    return this.scopes[index]!;
  }

  prepare(descriptor: InstrumentationProfile, selections: readonly MetricSelection[]): PreparedProfile {
    validateInstrumentationProfile(descriptor, this);
    const seen = new Set<number>();
    const groupSampling = new Map<string, number>();
    for (const selection of selections) {
      if (
        !this.metrics[selection.metric] ||
        !Number.isSafeInteger(selection.metric) ||
        seen.has(selection.metric) ||
        !Number.isSafeInteger(selection.everyAttempts) ||
        selection.everyAttempts < 1
      ) {
        throw new Error("Invalid metric selection");
      }
      if (!descriptor.groups.includes(this.metrics[selection.metric]!.group)) {
        throw new Error("Metric is outside profile groups");
      }
      if (
        !["supported", "not-instrumented", "not-applicable", "unavailable"].includes(selection.capability)
      ) {
        throw new Error("Unknown metric capability");
      }
      if (
        selection.reason !== null &&
        (typeof selection.reason !== "string" || selection.reason.length > 256)
      ) {
        throw new Error("Invalid capability reason");
      }
      if (selection.capability === "unavailable" && !selection.reason) {
        throw new Error("Unavailable metric requires a reason");
      }
      seen.add(selection.metric);
      const group = this.metrics[selection.metric]!.group;
      const every = groupSampling.get(group);
      if (every !== undefined && every !== selection.everyAttempts) {
        throw new Error("One sampling rate is required per metric group");
      }
      groupSampling.set(group, selection.everyAttempts);
    }
    for (const scope of descriptor.timestampScopes) {
      if (this.scope(scope).domain !== "gpu") {
        throw new Error("Timestamp scope must be GPU-owned");
      }
    }
    if (
      !descriptor.id ||
      !Number.isSafeInteger(descriptor.maxGpuIntervals) ||
      descriptor.maxGpuIntervals < 0 ||
      !Number.isSafeInteger(descriptor.maxReadbackBytesPerSample) ||
      descriptor.maxReadbackBytesPerSample < 0
    ) {
      throw new Error("Invalid instrumentation profile budget");
    }
    return Object.freeze({
      descriptor: Object.freeze({
        ...descriptor,
        groups: Object.freeze([...descriptor.groups]),
        timestampScopes: Object.freeze([...descriptor.timestampScopes])
      }),
      metrics: Object.freeze(selections.map((selection) => Object.freeze({ ...selection }))),
      metricSlots: new Map(selections.map((selection, index) => [selection.metric, index]))
    });
  }
}

export function validateSample(
  scalar: Scalar,
  status: SampleStatus,
  value: SampleValue,
  reason: string | null
): void {
  if (!["f64", "u32", "u64"].includes(scalar)) {
    throw new Error("Unknown metric scalar");
  }
  if (reason !== null && (typeof reason !== "string" || reason.length > 256)) {
    throw new Error("Invalid sample reason");
  }
  if (!SAMPLE_STATUSES.includes(status)) {
    throw new Error("Unknown sample status");
  }
  if (status !== "available") {
    if (value !== null) {
      throw new Error("Non-available sample must have null value");
    }
    if (["unavailable", "unknown", "dropped", "invalid"].includes(status) && !reason) {
      throw new Error("Sample requires a reason");
    }
    return;
  }
  if (scalar === "u64") {
    if (
      typeof value !== "string" ||
      !/^(0|[1-9][0-9]{0,19})$/.test(value) ||
      BigInt(value) > 0xffffffffffffffffn
    ) {
      throw new Error("Invalid u64 sample");
    }
  } else if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (scalar === "u32" && (!Number.isInteger(value) || value < 0 || value > 0xffffffff))
  ) {
    throw new Error(`Invalid ${scalar} sample`);
  }
}

export function validateMetricDescriptor(metric: MetricDescriptor): void {
  for (const name of ["id", "unit", "owner", "group", "coverage", "definition", "source"] as const) {
    if (typeof metric[name] !== "string" || !metric[name] || metric[name].length > 4096) {
      throw new Error("Invalid metric descriptor text");
    }
  }
  if (
    !Number.isSafeInteger(metric.semanticVersion) ||
    metric.semanticVersion < 1 ||
    !["f64", "u32", "u64"].includes(metric.scalar) ||
    !["cpu", "gpu", "feedback", "ledger", "model"].includes(metric.origin) ||
    !["sum", "last", "distribution", "none"].includes(metric.aggregation)
  ) {
    throw new Error("Invalid metric descriptor");
  }
}

export function validateScopeDescriptor(scope: ScopeDescriptor): void {
  if (
    !Number.isSafeInteger(scope.id) ||
    scope.id < 0 ||
    !scope.owner ||
    !scope.name ||
    typeof scope.owner !== "string" ||
    typeof scope.name !== "string" ||
    !["cpu", "gpu"].includes(scope.domain) ||
    !["production", "instrumentation", "experiment"].includes(scope.role)
  ) {
    throw new Error("Invalid scope descriptor");
  }
}

export function validateInstrumentationProfile(
  profile: InstrumentationProfile,
  catalog: MetricCatalog
): void {
  const cadence = profile.timestampEveryAttempts ?? 1;
  if (!Number.isSafeInteger(cadence) || cadence < 1) {
    throw new Error("Invalid timestamp sampling cadence");
  }
  if (
    typeof profile.id !== "string" ||
    !profile.id ||
    !["live", "capture"].includes(profile.mode) ||
    !Array.isArray(profile.groups) ||
    profile.groups.some((id) => typeof id !== "string" || !id) ||
    new Set(profile.groups).size !== profile.groups.length ||
    !Array.isArray(profile.timestampScopes) ||
    new Set(profile.timestampScopes).size !== profile.timestampScopes.length ||
    !Number.isSafeInteger(profile.maxGpuIntervals) ||
    profile.maxGpuIntervals < 0 ||
    !Number.isSafeInteger(profile.maxReadbackBytesPerSample) ||
    profile.maxReadbackBytesPerSample < 0 ||
    (profile.experimentId !== null && (typeof profile.experimentId !== "string" || !profile.experimentId))
  ) {
    throw new Error("Invalid instrumentation profile");
  }
  for (const id of profile.timestampScopes) {
    if (catalog.scope(id).domain !== "gpu") {
      throw new Error("Timestamp scope is not GPU");
    }
  }
}
