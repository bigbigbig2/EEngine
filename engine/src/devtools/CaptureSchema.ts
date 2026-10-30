import type { FrameContext, FrameKey } from "./FrameIdentity.js";
import type {
  InstrumentationProfile,
  MetricDescriptor,
  SampleStatus,
  SampleValue,
  ScopeDescriptor
} from "./MetricCatalog.js";

export type SourceRef = { kind: "frame"; key: FrameKey } | { kind: "observation" | "job"; id: number };
export interface CapturedMetricSample {
  metricId: string;
  source: SourceRef;
  status: SampleStatus;
  value: SampleValue;
  reason: string | null;
  observedAtHostMs: number;
}
export interface CapturedTiming {
  scopeId: number;
  occurrence: number;
  topologyId: number | null;
  passId: number | null;
  parentTimingIndex: number | null;
  clockDomain: string;
  status: SampleStatus;
  startMs: number | null;
  durationMs: number | null;
  rawStartNs: string | null;
  rawEndNs: string | null;
  observedAtHostMs: number;
  reason: string | null;
}
export interface CapturedFrame {
  key: FrameKey;
  context: FrameContext;
  revision: number;
  outcome: "aborted" | "submitted" | "submitted-with-error" | "interrupted";
  finalization: "complete" | "partial";
  /** Historical wire names: admitted attempt host wall boundaries, not CPU busy time. */
  cpuBeginMs: number;
  cpuEndMs: number | null;
  issuedAtHostMs: number | null;
  completionObservedAtHostMs: number | null;
  samplingProfileId: string;
  experimentProfileId: string | null;
  timings: CapturedTiming[];
  metrics: CapturedMetricSample[];
  observationIds: number[];
  jobIds: number[];
  incompleteReasons: string[];
}
export interface CapturedTopology {
  id: number;
  programKey: string;
  diagnosticLayoutKey: string;
  passes: {
    id: number;
    logicalId: string;
    stage: string;
    owner: string;
    role: "production" | "instrumentation";
    dependencies: number[];
  }[];
}
export interface CapturedConfiguration {
  revision: number;
  outputRevision: number;
  outputWidth: number;
  outputHeight: number;
  internalWidth: number;
  internalHeight: number;
  cssWidth: number | null;
  cssHeight: number | null;
  pixelRatio: number;
  renderScale: number;
  admissionProfile: "latency" | "throughput";
  temporalPolicy: string;
  debugViewId: string;
  values: { id: string; value: boolean | number | string | null; status: SampleStatus }[];
  alteredWorkload: boolean;
  alteredReasons: string[];
}
export interface CapturedObservation {
  id: number;
  kind: "resources" | "streaming";
  sourceFrame: FrameKey | null;
  sourceRevision: number | null;
  /** Original producer clock; null FrameKey is deliberate when a feedback owner only retains an index. */
  provenance?: {
    owner: string;
    deviceEpoch: number;
    rendererFrameIndex: number | null;
    submissionSerial: number | null;
    viewRevision: number | null;
  };
  observedAtHostMs: number;
  complete: boolean;
  coverageGaps: string[];
  metrics: CapturedMetricSample[];
  resources: {
    owner: string;
    category: string;
    kind: string;
    liveCount: number;
    retiredCount: number;
    knownLogicalBytes: number;
    estimatedFootprintBytes: number;
    unknownSizeCount: number;
  }[];
}
export interface CapturedJob {
  deviceEpoch?: number;
  id: number;
  parentJobId: number | null;
  owner: string;
  kind: string;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  queuedAtHostMs: number;
  startedAtHostMs: number | null;
  endedAtHostMs: number | null;
  reason: string | null;
  sourceFrame: FrameKey | null;
  metrics: CapturedMetricSample[];
}
export interface CapturedControlEvent {
  requestId: number;
  controlId: string;
  phase: "requested" | "accepted" | "rejected" | "applied";
  value: boolean | number | string | null;
  atHostMs: number;
  configRevision: number | null;
  appliedFrame: FrameKey | null;
  effects: string[];
  reason: string | null;
}
export interface CaptureLimits {
  maxFrames: number;
  maxBytes: number;
  maxSpansPerFrame: number;
  maxMetricSamplesPerFrame: number;
  maxJobs: number;
  maxTopologyVersions: number;
  prepareTimeoutMs: number;
  warmupTimeoutMs: number;
  maxRecordDurationMs: number;
  drainTimeoutMs: number;
}
export interface CapturedRange {
  /** Host attestations, not inferred by the diagnostic runtime. Missing remains unknown. */
  conditions?: CaptureConditions;
  auxiliaryDroppedRecords?: number;
  id: number;
  createdAt: string;
  state: "finalized" | "partial";
  reasons: string[];
  warmupSuccessfulFrames: number;
  beginHostMs: number;
  stopHostMs: number;
  finalizedHostMs: number;
  frameKeys: FrameKey[];
  limits: CaptureLimits;
  sampling: { groupId: string; everyAttempts: number }[];
}
export interface CaptureConditions {
  /** Exact host attestation when browser adapter identity is intentionally coarse. */
  device?: string | null;
  driver?: string | null;
  scene: string | null;
  camera: string | null;
  residency: string | null;
  thermal: string | null;
}
export interface CaptureDocument {
  format: "eengine-devtools-capture";
  schemaVersion: 1;
  engine: { version: string | null; commit: string | null; dirty: boolean | null };
  environment: {
    browser: string | null;
    adapter: object | null;
    features: string[];
    limits: Record<string, number>;
  };
  session: {
    id: string;
    deviceEpochs: number[];
    cpuClock: "performance.now-ms";
    cpuGpuClockAligned: false;
    gpuClockDomains: string[];
  };
  catalogs: {
    metrics: readonly MetricDescriptor[];
    scopes: readonly ScopeDescriptor[];
    topologies: CapturedTopology[];
    instrumentationProfiles: readonly InstrumentationProfile[];
    experiments: {
      id: string;
      shaderSignatures: string[];
      changedWork: string[];
      diagnosticLayoutKey: string;
    }[];
  };
  configurations: CapturedConfiguration[];
  capture: CapturedRange;
  frames: CapturedFrame[];
  observations: CapturedObservation[];
  jobs: CapturedJob[];
  controls: CapturedControlEvent[];
  overhead: CapturedMetricSample[];
}
