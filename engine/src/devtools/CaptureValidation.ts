import { assertSerial, frameKeyString, type FrameKey } from "./FrameIdentity.js";
import {
  MetricCatalog,
  SAMPLE_STATUSES,
  validateSample,
  type MetricDescriptor,
  type SampleStatus
} from "./MetricCatalog.js";
import { validateCaptureConditions, validateCaptureLimits } from "./Capture.js";
import type {
  CaptureDocument,
  CapturedConfiguration,
  CapturedFrame,
  CapturedJob,
  CapturedMetricSample,
  CapturedObservation,
  CapturedTiming,
  CapturedTopology,
  SourceRef
} from "./CaptureSchema.js";

export const CAPTURE_FORMAT = "eengine-devtools-capture" as const;
export const CAPTURE_SCHEMA_VERSION = 1 as const;
export interface CaptureParseLimits {
  readonly maxBytes: number;
  readonly maxFrames: number;
  readonly maxMetrics: number;
  readonly maxScopes: number;
  readonly maxFrameSamples: number;
  readonly maxAuxiliaryRecords: number;
  readonly maxDirectoryVersions: number;
}
const DEFAULT_LIMITS: CaptureParseLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxFrames: 4096,
  maxMetrics: 4096,
  maxScopes: 4096,
  maxFrameSamples: 8192,
  maxAuxiliaryRecords: 8192,
  maxDirectoryVersions: 1024
};

/** Cold offline parser. It preserves every accepted field; it never coerces missing data to zero. */
export function parseCaptureJson(json: string, limits: CaptureParseLimits): CaptureDocument {
  validateParseLimits(limits);
  if (new TextEncoder().encode(json).byteLength > limits.maxBytes) {
    throw new RangeError("Capture exceeds parser byte capacity");
  }
  const value: unknown = JSON.parse(json);
  return validateCaptureDocument(value, limits);
}

export function validateCaptureDocument(
  value: unknown,
  limits: Partial<CaptureParseLimits> = {}
): CaptureDocument {
  const capacity = { ...DEFAULT_LIMITS, ...limits };
  validateParseLimits(capacity);
  const object = record(value, "capture");
  requireFields(object, [
    "format",
    "schemaVersion",
    "engine",
    "environment",
    "session",
    "catalogs",
    "configurations",
    "capture",
    "frames",
    "observations",
    "jobs",
    "controls",
    "overhead"
  ]);
  if (object.format !== CAPTURE_FORMAT || object.schemaVersion !== CAPTURE_SCHEMA_VERSION) {
    throw new Error("Unsupported capture format or major schema version");
  }
  const serialized = JSON.stringify(value);
  if (new TextEncoder().encode(serialized).byteLength > capacity.maxBytes) {
    throw new RangeError("Capture exceeds parser byte capacity");
  }
  const document = value as CaptureDocument;
  validateEngine(document.engine);
  validateEnvironment(document.environment);
  const session = record(document.session, "session");
  requireFields(session, ["id", "deviceEpochs", "cpuClock", "cpuGpuClockAligned", "gpuClockDomains"]);
  text(session.id, "session id", 256);
  if (session.cpuClock !== "performance.now-ms" || session.cpuGpuClockAligned !== false) {
    throw new Error("Invalid capture clock semantics");
  }
  uniqueIntegers(array(document.session.deviceEpochs, "device epochs", capacity.maxFrames), "device epoch");
  uniqueStrings(array(document.session.gpuClockDomains, "GPU clocks", capacity.maxScopes), "GPU clock");
  const catalogs = record(document.catalogs, "catalogs");
  requireFields(catalogs, ["metrics", "scopes", "topologies", "instrumentationProfiles", "experiments"]);
  array(document.catalogs.metrics, "metrics", capacity.maxMetrics);
  array(document.catalogs.scopes, "scopes", capacity.maxScopes);
  const catalog = new MetricCatalog(document.catalogs.metrics, document.catalogs.scopes);
  const topologies = new Map<number, CapturedTopology>();
  for (const topology of array(document.catalogs.topologies, "topologies", capacity.maxDirectoryVersions)) {
    validateTopology(topology);
    uniqueInsert(topologies, topology.id, topology);
  }
  const configs = new Map<number, CapturedConfiguration>();
  for (const config of array(document.configurations, "configurations", capacity.maxDirectoryVersions)) {
    validateConfiguration(config);
    uniqueInsert(configs, config.revision, config);
  }
  const profiles = new Map<string, CaptureDocument["catalogs"]["instrumentationProfiles"][number]>();
  for (const profile of array(
    document.catalogs.instrumentationProfiles,
    "profiles",
    capacity.maxDirectoryVersions
  )) {
    catalog.prepare(profile, []);
    uniqueInsert(profiles, profile.id, profile);
  }
  const experimentIds = new Set<string>();
  for (const experiment of array(
    document.catalogs.experiments,
    "experiments",
    capacity.maxDirectoryVersions
  )) {
    record(experiment, "experiment");
    text(experiment.id, "experiment id");
    text(experiment.diagnosticLayoutKey, "diagnostic layout");
    uniqueStrings(
      array(experiment.shaderSignatures, "shader signatures", capacity.maxScopes),
      "shader signature"
    );
    uniqueStrings(array(experiment.changedWork, "changed work", capacity.maxScopes), "changed work");
    if (experimentIds.has(experiment.id)) {
      throw new Error("Duplicate experiment id");
    }
    experimentIds.add(experiment.id);
  }
  for (const profile of profiles.values()) {
    if (profile.experimentId !== null && !experimentIds.has(profile.experimentId)) {
      throw new Error("Missing experiment descriptor");
    }
  }
  const range = record(document.capture, "capture range");
  requireFields(range, [
    "id",
    "createdAt",
    "state",
    "reasons",
    "warmupSuccessfulFrames",
    "beginHostMs",
    "stopHostMs",
    "finalizedHostMs",
    "frameKeys",
    "limits",
    "sampling"
  ]);
  assertSerial(document.capture.id, "capture id");
  text(range.createdAt, "capture date");
  if (!Number.isFinite(Date.parse(document.capture.createdAt))) {
    throw new Error("Invalid capture date");
  }
  if (range.state !== "finalized" && range.state !== "partial") {
    throw new Error("Capture is not terminal");
  }
  uniqueStrings(array(document.capture.reasons, "capture reasons", 16), "capture reason");
  assertSerial(document.capture.warmupSuccessfulFrames, "warmup count");
  if (document.capture.conditions !== undefined) {
    validateCaptureConditions(document.capture.conditions);
  }
  if (document.capture.auxiliaryDroppedRecords !== undefined) {
    assertSerial(document.capture.auxiliaryDroppedRecords, "dropped auxiliary records");
  }
  time(document.capture.beginHostMs);
  time(document.capture.stopHostMs);
  time(document.capture.finalizedHostMs);
  if (
    document.capture.stopHostMs < document.capture.beginHostMs ||
    document.capture.finalizedHostMs < document.capture.stopHostMs
  ) {
    throw new Error("Invalid capture lifetime");
  }
  validateCaptureLimits(document.capture.limits);
  if (new TextEncoder().encode(serialized).byteLength > document.capture.limits.maxBytes) {
    throw new RangeError("Capture exceeds declared byte capacity");
  }
  const samplingGroups = new Set<string>();
  for (const sampling of array(document.capture.sampling, "sampling", capacity.maxMetrics)) {
    text(sampling.groupId, "sampling group");
    if (
      samplingGroups.has(sampling.groupId) ||
      !Number.isSafeInteger(sampling.everyAttempts) ||
      sampling.everyAttempts < 1
    ) {
      throw new Error("Invalid sampling group");
    }
    samplingGroups.add(sampling.groupId);
  }

  const frames = array(
    document.frames,
    "frames",
    Math.min(capacity.maxFrames, document.capture.limits.maxFrames)
  );
  const frameKeys = new Set<string>();
  for (const frame of frames) {
    validateFrame(frame, document, catalog, topologies, configs, profiles, capacity.maxFrameSamples);
    const key = frameKeyString(frame.key);
    if (frameKeys.has(key)) {
      throw new Error("Duplicate frame key");
    }
    frameKeys.add(key);
  }
  const rangeKeys = array(document.capture.frameKeys, "capture frame keys", capacity.maxFrames);
  if (rangeKeys.length !== frames.length) {
    throw new Error("Capture frame range is incomplete");
  }
  for (let index = 0; index < rangeKeys.length; index++) {
    validateFrameKey(rangeKeys[index]!, document.session.id);
    if (frameKeyString(rangeKeys[index]!) !== frameKeyString(frames[index]!.key)) {
      throw new Error("Capture order differs from source attempts");
    }
  }

  const observations = new Map<number, CapturedObservation>();
  for (const observation of array(document.observations, "observations", capacity.maxAuxiliaryRecords)) {
    validateObservation(observation, catalog, document.session.id);
    uniqueInsert(observations, observation.id, observation);
  }
  const jobs = new Map<number, CapturedJob>();
  for (const job of array(
    document.jobs,
    "jobs",
    Math.min(capacity.maxAuxiliaryRecords, document.capture.limits.maxJobs)
  )) {
    validateJob(job, catalog, document.session.id);
    uniqueInsert(jobs, job.id, job);
  }
  for (const job of jobs.values()) {
    if (job.parentJobId !== null && (!jobs.has(job.parentJobId) || job.parentJobId === job.id)) {
      throw new Error("Dangling or self-referencing parent job");
    }
    const seen = new Set<number>([job.id]);
    let parent = job.parentJobId;
    while (parent !== null) {
      if (seen.has(parent)) {
        throw new Error("Cyclic parent jobs");
      }
      seen.add(parent);
      parent = jobs.get(parent)!.parentJobId;
    }
  }
  for (const frame of frames) {
    uniqueIntegers(
      array(frame.observationIds, "frame observations", capacity.maxAuxiliaryRecords),
      "observation id"
    );
    uniqueIntegers(array(frame.jobIds, "frame jobs", capacity.maxAuxiliaryRecords), "job id");
    if (
      frame.observationIds.some((id) => !observations.has(id)) ||
      frame.jobIds.some((id) => !jobs.has(id))
    ) {
      throw new Error("Dangling frame diagnostics relation");
    }
    for (const sample of frame.metrics) {
      if (sample.source.kind !== "frame" || frameKeyString(sample.source.key) !== frameKeyString(frame.key)) {
        throw new Error("Frame metric belongs to a different source");
      }
    }
  }
  const allSamples: CapturedMetricSample[] = [];
  for (const observation of observations.values()) {
    allSamples.push(...observation.metrics);
  }
  for (const job of jobs.values()) {
    allSamples.push(...job.metrics);
  }
  for (const sample of array(document.overhead, "overhead", capacity.maxFrameSamples)) {
    validateMetricSample(sample, catalog, document.session.id);
    allSamples.push(sample);
  }
  for (const sample of allSamples) {
    if (
      (sample.source.kind === "observation" && !observations.has(sample.source.id)) ||
      (sample.source.kind === "job" && !jobs.has(sample.source.id)) ||
      (sample.source.kind === "frame" && !frameKeys.has(frameKeyString(sample.source.key)))
    ) {
      throw new Error("Dangling metric source");
    }
  }
  for (const control of array(document.controls, "controls", capacity.maxAuxiliaryRecords)) {
    record(control, "control");
    requireFields(control, [
      "requestId",
      "controlId",
      "phase",
      "value",
      "atHostMs",
      "configRevision",
      "appliedFrame",
      "effects",
      "reason"
    ]);
    assertSerial(control.requestId, "control request id");
    text(control.controlId, "control id");
    oneOf(control.phase, ["requested", "accepted", "rejected", "applied"], "control phase");
    scalarSetting(control.value);
    time(control.atHostMs);
    nullableText(control.reason);
    uniqueStrings(array(control.effects, "control effects", capacity.maxScopes), "control effect");
    if (control.configRevision !== null && !configs.has(control.configRevision)) {
      throw new Error("Dangling control configuration");
    }
    if (control.appliedFrame !== null) {
      validateFrameKey(control.appliedFrame, document.session.id);
      // An applied Live request may precede the captured range; retain its original identity.
      if (!document.session.deviceEpochs.includes(control.appliedFrame.deviceEpoch)) {
        throw new Error("Unknown applied control epoch");
      }
    }
  }
  return document;
}

function validateFrame(
  frame: CapturedFrame,
  document: CaptureDocument,
  catalog: MetricCatalog,
  topologies: Map<number, CapturedTopology>,
  configs: Map<number, CapturedConfiguration>,
  profiles: Map<string, CaptureDocument["catalogs"]["instrumentationProfiles"][number]>,
  sampleLimit: number
): void {
  record(frame, "frame");
  requireFields(frame, [
    "key",
    "context",
    "revision",
    "outcome",
    "finalization",
    "cpuBeginMs",
    "cpuEndMs",
    "issuedAtHostMs",
    "completionObservedAtHostMs",
    "samplingProfileId",
    "experimentProfileId",
    "timings",
    "metrics",
    "observationIds",
    "jobIds",
    "incompleteReasons"
  ]);
  validateFrameKey(frame.key, document.session.id);
  if (!document.session.deviceEpochs.includes(frame.key.deviceEpoch)) {
    throw new Error("Missing device epoch");
  }
  record(frame.context, "frame context");
  for (const field of [
    "rendererFrameIndex",
    "configRevision",
    "outputRevision",
    "temporalRevision"
  ] as const) {
    assertSerial(frame.context[field], field);
  }
  nullableSerial(frame.context.temporalFrameIndex);
  nullableSerial(frame.context.submissionSerial);
  nullableSerial(frame.context.topologyId);
  const config = configs.get(frame.context.configRevision);
  if (
    !config ||
    config.outputRevision !== frame.context.outputRevision ||
    (frame.context.topologyId !== null && !topologies.has(frame.context.topologyId))
  ) {
    throw new Error("Dangling frame configuration or topology");
  }
  assertSerial(frame.revision, "frame revision");
  oneOf(frame.outcome, ["aborted", "submitted", "submitted-with-error", "interrupted"], "frame outcome");
  if (frame.finalization !== "complete") {
    throw new Error("Final capture contains an unfinished frame");
  }
  time(frame.cpuBeginMs);
  nullableTime(frame.cpuEndMs);
  nullableTime(frame.issuedAtHostMs);
  nullableTime(frame.completionObservedAtHostMs);
  if (frame.cpuEndMs === null || frame.cpuEndMs < frame.cpuBeginMs) {
    throw new Error("Invalid frame CPU lifetime");
  }
  const submitted = frame.outcome === "submitted" || frame.outcome === "submitted-with-error";
  if (
    submitted !== (frame.context.submissionSerial !== null) ||
    submitted !== (frame.issuedAtHostMs !== null) ||
    (!submitted && frame.completionObservedAtHostMs !== null) ||
    (frame.issuedAtHostMs !== null && frame.issuedAtHostMs < frame.cpuBeginMs) ||
    (frame.completionObservedAtHostMs !== null && frame.completionObservedAtHostMs < frame.issuedAtHostMs!)
  ) {
    throw new Error("Frame outcome and issued submission disagree");
  }
  const profile = profiles.get(frame.samplingProfileId);
  if (!profile || profile.experimentId !== frame.experimentProfileId) {
    throw new Error("Missing frame instrumentation profile");
  }
  const metrics = array(frame.metrics, "frame metrics", document.capture.limits.maxMetricSamplesPerFrame);
  const timings = array(frame.timings, "frame timings", document.capture.limits.maxSpansPerFrame);
  if (metrics.length + timings.length > sampleLimit) {
    throw new RangeError("Frame sample capacity exceeded");
  }
  const metricIds = new Set<string>();
  for (const sample of metrics) {
    validateMetricSample(sample, catalog, document.session.id);
    if (metricIds.has(sample.metricId) || sample.status === "pending") {
      throw new Error("Duplicate or pending frame metric");
    }
    metricIds.add(sample.metricId);
  }
  for (let index = 0; index < timings.length; index++) {
    const timing = timings[index]!;
    validateTiming(timing, catalog);
    if (timing.status === "pending") {
      throw new Error("Capture contains pending timing");
    }
    if (timing.topologyId !== null) {
      const topology = topologies.get(timing.topologyId);
      if (
        timing.topologyId !== frame.context.topologyId ||
        timing.passId === null ||
        !topology?.passes.some((pass) => pass.id === timing.passId)
      ) {
        throw new Error("Dangling physical GPU/CPU pass");
      }
    } else if (timing.passId !== null) {
      throw new Error("Physical pass is missing its topology");
    }
    if (timing.parentTimingIndex !== null) {
      if (timing.parentTimingIndex >= index) {
        throw new Error("Timing parent must precede its child");
      }
      const parent = timings[timing.parentTimingIndex]!;
      if (
        parent.clockDomain !== timing.clockDomain ||
        catalog.scope(parent.scopeId).domain !== catalog.scope(timing.scopeId).domain
      ) {
        throw new Error("Timing parent uses another clock");
      }
    }
    if (
      catalog.scope(timing.scopeId).domain === "gpu" &&
      !document.session.gpuClockDomains.includes(timing.clockDomain)
    ) {
      throw new Error("GPU timing has no declared clock domain");
    }
  }
  uniqueStrings(array(frame.incompleteReasons, "frame gaps", 32), "frame gap");
}

export function validateTopology(topology: CapturedTopology): void {
  record(topology, "topology");
  assertSerial(topology.id, "topology id");
  text(topology.programKey, "program key");
  text(topology.diagnosticLayoutKey, "diagnostic layout");
  const passes = array(topology.passes, "topology passes", 16384);
  const seen = new Set<number>();
  for (const pass of passes) {
    record(pass, "pass");
    assertSerial(pass.id, "pass id");
    if (seen.has(pass.id)) {
      throw new Error("Duplicate topology pass id");
    }
    text(pass.logicalId, "logical pass");
    text(pass.stage, "pass stage");
    text(pass.owner, "pass owner");
    oneOf(pass.role, ["production", "instrumentation"], "pass role");
    uniqueIntegers(array(pass.dependencies, "pass dependencies", 16384), "dependency");
    seen.add(pass.id);
  }
  // Compiled order is a topological order; dependencies must already exist, not create a second graph.
  const previous = new Set<number>();
  for (const pass of passes) {
    if (pass.dependencies.some((id) => !previous.has(id))) {
      throw new Error("Missing or nonpreceding pass dependency");
    }
    previous.add(pass.id);
  }
}

export function validateConfiguration(config: CapturedConfiguration): void {
  record(config, "configuration");
  requireFields(config, [
    "revision",
    "outputRevision",
    "outputWidth",
    "outputHeight",
    "internalWidth",
    "internalHeight",
    "cssWidth",
    "cssHeight",
    "pixelRatio",
    "renderScale",
    "admissionProfile",
    "temporalPolicy",
    "debugViewId",
    "values",
    "alteredWorkload",
    "alteredReasons"
  ]);
  for (const field of [
    "revision",
    "outputRevision",
    "outputWidth",
    "outputHeight",
    "internalWidth",
    "internalHeight"
  ] as const) {
    assertSerial(config[field], field);
  }
  nullableTime(config.cssWidth);
  nullableTime(config.cssHeight);
  time(config.pixelRatio);
  time(config.renderScale);
  if (config.pixelRatio === 0 || config.renderScale === 0) {
    throw new Error("Invalid resolution scale");
  }
  oneOf(config.admissionProfile, ["latency", "throughput"], "admission profile");
  text(config.temporalPolicy, "temporal policy");
  text(config.debugViewId, "debug view");
  if (typeof config.alteredWorkload !== "boolean") {
    throw new Error("Invalid workload flag");
  }
  uniqueStrings(array(config.alteredReasons, "altered reasons", 256), "altered reason");
  const ids = new Set<string>();
  for (const setting of array(config.values, "settings", 4096)) {
    text(setting.id, "setting id");
    scalarSetting(setting.value);
    status(setting.status);
    if (
      ids.has(setting.id) ||
      (setting.status === "available" && setting.value === null) ||
      (setting.status !== "available" && setting.value !== null)
    ) {
      throw new Error("Invalid configuration value/status");
    }
    ids.add(setting.id);
  }
}

export function validateObservation(
  observation: CapturedObservation,
  catalog: MetricCatalog,
  sessionId: string
): void {
  record(observation, "observation");
  requireFields(observation, [
    "id",
    "kind",
    "sourceFrame",
    "sourceRevision",
    "observedAtHostMs",
    "complete",
    "coverageGaps",
    "metrics",
    "resources"
  ]);
  assertSerial(observation.id, "observation id");
  oneOf(observation.kind, ["resources", "streaming"], "observation kind");
  if (observation.sourceFrame !== null) {
    validateFrameKey(observation.sourceFrame, sessionId);
  }
  nullableSerial(observation.sourceRevision);
  if (observation.provenance !== undefined) {
    const source = observation.provenance;
    text(source.owner, "observation owner");
    assertSerial(source.deviceEpoch, "observation device epoch");
    nullableSerial(source.rendererFrameIndex);
    nullableSerial(source.submissionSerial);
    nullableSerial(source.viewRevision);
    if (observation.sourceFrame && observation.sourceFrame.deviceEpoch !== source.deviceEpoch) {
      throw new Error("Observation provenance belongs to another device epoch");
    }
  }
  time(observation.observedAtHostMs);
  if (typeof observation.complete !== "boolean") {
    throw new Error("Invalid observation completeness");
  }
  uniqueStrings(array(observation.coverageGaps, "coverage gaps", 256), "coverage gap");
  for (const sample of array(observation.metrics, "observation samples", 4096)) {
    validateMetricSample(sample, catalog, sessionId);
    if (
      sample.source.kind !== "observation" ||
      sample.source.id !== observation.id ||
      sample.status === "pending"
    ) {
      throw new Error("Observation metric has a different or incomplete source");
    }
  }
  for (const resource of array(observation.resources, "resource summary", 4096)) {
    text(resource.owner, "resource owner");
    text(resource.category, "resource category");
    text(resource.kind, "resource kind");
    for (const field of [
      "liveCount",
      "retiredCount",
      "knownLogicalBytes",
      "estimatedFootprintBytes",
      "unknownSizeCount"
    ] as const) {
      assertSerial(resource[field], field);
    }
    if (resource.retiredCount > resource.liveCount) {
      throw new Error("Retired resources exceed live resources");
    }
  }
  if (observation.kind === "streaming" && observation.resources.length !== 0) {
    throw new Error("Streaming has no resource ledger rows");
  }
}

export function validateJob(job: CapturedJob, catalog: MetricCatalog, sessionId: string): void {
  record(job, "job");
  requireFields(job, [
    "id",
    "parentJobId",
    "owner",
    "kind",
    "state",
    "queuedAtHostMs",
    "startedAtHostMs",
    "endedAtHostMs",
    "reason",
    "sourceFrame",
    "metrics"
  ]);
  assertSerial(job.id, "job id");
  if (job.deviceEpoch !== undefined) {
    assertSerial(job.deviceEpoch, "job device epoch");
  }
  nullableSerial(job.parentJobId);
  text(job.owner, "job owner");
  text(job.kind, "job kind");
  oneOf(job.state, ["queued", "running", "succeeded", "failed", "cancelled"], "job state");
  time(job.queuedAtHostMs);
  nullableTime(job.startedAtHostMs);
  nullableTime(job.endedAtHostMs);
  nullableText(job.reason);
  const terminal = ["succeeded", "failed", "cancelled"].includes(job.state);
  if (
    terminal !== (job.endedAtHostMs !== null) ||
    (job.state === "queued" && job.startedAtHostMs !== null) ||
    (["running", "succeeded"].includes(job.state) && job.startedAtHostMs === null) ||
    (job.startedAtHostMs !== null && job.startedAtHostMs < job.queuedAtHostMs) ||
    (job.endedAtHostMs !== null && job.endedAtHostMs < (job.startedAtHostMs ?? job.queuedAtHostMs))
  ) {
    throw new Error("Invalid job lifetime");
  }
  if (job.sourceFrame !== null) {
    validateFrameKey(job.sourceFrame, sessionId);
    if (job.deviceEpoch !== undefined && job.sourceFrame.deviceEpoch !== job.deviceEpoch) {
      throw new Error("Job source belongs to another device epoch");
    }
  }
  for (const sample of array(job.metrics, "job samples", 4096)) {
    validateMetricSample(sample, catalog, sessionId);
    if (sample.source.kind !== "job" || sample.source.id !== job.id) {
      throw new Error("Job metric belongs to another source");
    }
    if (terminal && sample.status === "pending") {
      throw new Error("Terminal job has pending samples");
    }
  }
}

function validateMetricSample(sample: CapturedMetricSample, catalog: MetricCatalog, sessionId: string): void {
  record(sample, "metric sample");
  requireFields(sample, ["metricId", "source", "status", "value", "reason", "observedAtHostMs"]);
  const descriptor = catalog.metrics[catalog.metricIndex(sample.metricId)]!;
  validateSample(descriptor.scalar, sample.status, sample.value, sample.reason);
  validateSource(sample.source, sessionId);
  time(sample.observedAtHostMs);
}

function validateTiming(timing: CapturedTiming, catalog: MetricCatalog): void {
  record(timing, "timing");
  requireFields(timing, [
    "scopeId",
    "occurrence",
    "topologyId",
    "passId",
    "parentTimingIndex",
    "clockDomain",
    "status",
    "startMs",
    "durationMs",
    "rawStartNs",
    "rawEndNs",
    "observedAtHostMs",
    "reason"
  ]);
  const scope = catalog.scope(timing.scopeId);
  assertSerial(timing.occurrence, "scope occurrence");
  nullableSerial(timing.topologyId);
  nullableSerial(timing.passId);
  nullableSerial(timing.parentTimingIndex);
  text(timing.clockDomain, "clock domain", 256);
  validateSample("f64", timing.status, timing.durationMs, timing.reason);
  nullableTime(timing.startMs);
  nullableTime(timing.durationMs);
  time(timing.observedAtHostMs);
  if (
    timing.status !== "available" &&
    (timing.startMs !== null || timing.rawStartNs !== null || timing.rawEndNs !== null)
  ) {
    throw new Error("Nonavailable timing has numeric/raw data");
  }
  if (
    scope.domain === "cpu" &&
    (timing.clockDomain !== "performance.now-ms" ||
      timing.rawStartNs !== null ||
      timing.rawEndNs !== null ||
      (timing.status === "available" && timing.startMs === null))
  ) {
    throw new Error("Invalid CPU clock evidence");
  }
  if ((timing.rawStartNs === null) !== (timing.rawEndNs === null)) {
    throw new Error("Incomplete raw timestamp pair");
  }
  if (timing.rawStartNs !== null && timing.rawEndNs !== null) {
    const start = u64(timing.rawStartNs);
    const end = u64(timing.rawEndNs);
    if (scope.domain !== "gpu" || end < start || timing.durationMs !== Number(end - start) * 1e-6) {
      throw new Error("Invalid raw GPU timestamp duration");
    }
  }
}

function validateSource(source: SourceRef, sessionId: string): void {
  record(source, "sample source");
  if (source.kind === "frame") {
    validateFrameKey(source.key, sessionId);
  } else if (source.kind === "job" || source.kind === "observation") {
    assertSerial(source.id, "source id");
  } else {
    throw new Error("Unknown source relation");
  }
}
function validateFrameKey(key: FrameKey, sessionId: string): void {
  record(key, "frame key");
  if (key.sessionId !== sessionId) {
    throw new Error("Source belongs to a different session");
  }
  assertSerial(key.deviceEpoch, "device epoch");
  assertSerial(key.attemptSerial, "attempt serial");
}
function validateEngine(engine: CaptureDocument["engine"]): void {
  record(engine, "engine");
  requireFields(engine, ["version", "commit", "dirty"]);
  nullableText(engine.version);
  nullableText(engine.commit);
  if (engine.dirty !== null && typeof engine.dirty !== "boolean") {
    throw new Error("Invalid engine identity");
  }
}
function validateEnvironment(environment: CaptureDocument["environment"]): void {
  record(environment, "environment");
  requireFields(environment, ["browser", "adapter", "features", "limits"]);
  nullableText(environment.browser);
  if (environment.adapter !== null) {
    record(environment.adapter, "adapter");
  }
  uniqueStrings(array(environment.features, "features", 1024), "feature");
  record(environment.limits, "limits");
  for (const value of Object.values(environment.limits)) {
    time(value);
  }
}
function validateParseLimits(limits: CaptureParseLimits): void {
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError("Invalid parser capacity");
    }
  }
}
function record(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid " + name);
  }
  return value as Record<string, unknown>;
}
function requireFields(value: object, keys: readonly string[]): void {
  if (keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error("Missing capture contract field");
  }
}
function array<T>(value: readonly T[], name: string, limit: number): readonly T[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new RangeError("Invalid or oversized " + name);
  }
  return value;
}
function oneOf(value: unknown, options: readonly string[], name: string): void {
  if (typeof value !== "string" || !options.includes(value)) {
    throw new Error("Invalid " + name);
  }
}
function text(value: unknown, name: string, max = 4096): void {
  if (typeof value !== "string" || !value || value.length > max) {
    throw new Error("Invalid " + name);
  }
}
function nullableText(value: unknown): void {
  if (value !== null) {
    text(value, "nullable text");
  }
}
function time(value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Invalid time/quantity");
  }
}
function nullableTime(value: unknown): void {
  if (value !== null) {
    time(value);
  }
}
function nullableSerial(value: unknown): void {
  if (value !== null) {
    assertSerial(value as number, "nullable serial");
  }
}
function scalarSetting(value: unknown): void {
  if (
    value !== null &&
    typeof value !== "boolean" &&
    typeof value !== "string" &&
    (typeof value !== "number" || !Number.isFinite(value))
  ) {
    throw new Error("Invalid scalar setting");
  }
}
function status(value: SampleStatus): void {
  if (!SAMPLE_STATUSES.includes(value)) {
    throw new Error("Invalid sample status");
  }
}
function uniqueStrings(values: readonly unknown[], name: string): void {
  for (const value of values) {
    text(value, name);
  }
  if (new Set(values).size !== values.length) {
    throw new Error("Duplicate " + name);
  }
}
function uniqueIntegers(values: readonly unknown[], name: string): void {
  for (const value of values) {
    assertSerial(value as number, name);
  }
  if (new Set(values).size !== values.length) {
    throw new Error("Duplicate " + name);
  }
}
function uniqueInsert<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) {
    throw new Error("Duplicate diagnostics directory key");
  }
  map.set(key, value);
}
function u64(value: string): bigint {
  validateSample("u64", "available", value, null);
  return BigInt(value);
}
