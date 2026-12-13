import {
  FrameIdentity,
  assertSerial,
  incrementSerial,
  type FrameContext,
  type FrameHandle,
  type FrameKey,
  type IssuedSubmission
} from "./FrameIdentity.js";
import {
  FrameStore,
  finiteTime,
  storeAllocationBytes,
  type FrameOverview,
  type AsyncSampleTicket,
  type StoreBudget,
  type SubmittedSampleTicket
} from "./FrameStore.js";
import {
  MetricCatalog,
  type PreparedProfile,
  type SampleStatus,
  type SampleValue,
  type InstrumentationProfile,
  type MetricSelection
} from "./MetricCatalog.js";
import type {
  CaptureLimits,
  CaptureDocument,
  CapturedControlEvent,
  CapturedConfiguration,
  CapturedFrame,
  CapturedJob,
  CapturedObservation,
  CapturedTiming,
  CapturedTopology
} from "./CaptureSchema.js";
import {
  parseCaptureJson,
  validateConfiguration,
  validateTopology,
  validateJob,
  validateObservation
} from "./CaptureValidation.js";
import {
  CaptureSession,
  captureFitsBudget,
  validateCaptureLimits,
  type CaptureStart,
  type CaptureState
} from "./Capture.js";

export type DevToolsMode = "off" | "live" | "capture";
export interface DevToolsRuntimeOptions {
  readonly sessionId: string;
  readonly budget: StoreBudget;
  readonly catalog: MetricCatalog;
  readonly environment?: CaptureDocument["environment"];
  readonly engine?: CaptureDocument["engine"];
  readonly maxCaptureBytes?: number;
  readonly now?: () => number;
  /** Independent tests may drive poll explicitly; normal runtimes own a single deadline timer. */
  readonly automaticDeadlines?: boolean;
  /** Composition hooks run outside encoding; a single GPU owner prepares/retires its bounded resources. */
  readonly onProfilePrepare?: (profile: InstrumentationProfile) => void;
  readonly onInstrumentationIdle?: () => void;
}
export type RuntimeFrame = FrameHandle;
export interface CaptureReceipt {
  readonly id: number;
  readonly state: CaptureState;
}
export interface ReadonlyFrameCursor {
  readonly revision: number;
  readonly keys: readonly FrameKey[];
}
export interface RuntimeCapacities {
  readonly frameSlots: number;
  readonly liveFrameSlots: number;
  readonly captureFrameSlots: number;
  readonly metricsPerFrame: number;
  readonly spansPerFrame: number;
  readonly maxJobs: number;
  readonly maxObservations: number;
  readonly maxTopologies: number;
  readonly maxConfigurations: number;
  readonly reservedTypedArrayBytes: number;
  readonly budgetBytes: number;
}
type CaptureMetadata = Omit<CaptureDocument, "frames" | "capture">;
type TimingRequest = Omit<CapturedTiming, "status" | "durationMs" | "rawStartNs" | "rawEndNs" | "reason">;

/**
 * Sole diagnostics writer. No renderer/queue/UI dependency.
 * Prepare profiles/directories cold, then write bounded numeric frame columns.
 * snapshots allocate only on explicit reads; notifications contain revisions only.
 */
export class DevToolsRuntime {
  readonly catalog: MetricCatalog;
  readonly sessionId: string;
  private readonly identity: FrameIdentity;
  private readonly budget: StoreBudget;
  private readonly clock: () => number;
  private readonly automaticDeadlines: boolean;
  private environment: CaptureDocument["environment"];
  private engine: CaptureDocument["engine"];
  private readonly maxCaptureBytes: number;
  private readonly profiles = new Map<string, PreparedProfile>();
  private readonly topologies = new Map<number, CapturedTopology>();
  private readonly configurations = new Map<number, CapturedConfiguration>();
  private readonly usedTopologies = new Set<number>();
  private readonly usedConfigurations = new Set<number>();
  private readonly observations = new Map<number, CapturedObservation>();
  private readonly controls: CapturedControlEvent[] = [];
  private readonly pendingControls = new Set<number>();
  private controlSequence = 0;
  private readonly jobs = new Map<number, CapturedJob>();
  private readonly listeners = new Set<(revision: number) => void>();
  private store: FrameStore | null = null;
  private capture: CaptureSession | null = null;
  private capturedMetadata: CaptureMetadata | null = null;
  private captureId = 0;
  private jobSequence = 0;
  private observationSequence = 0;
  private auxiliaryDrops = 0;
  private captureAuxiliaryBegin = 0;
  private capturedAuxiliaryDrops = 0;
  private readonly observedJobs = new Set<number>();
  private baseMode: "off" | "live" = "off";
  private liveProfileId: string | null = null;
  private disposed = false;
  private publication = 0;
  private lastStoreRevision = 0;
  private notificationQueued = false;
  private notificationErrors = 0;
  private rejected = 0;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduledDeadline: number | null = null;
  private readonly prepareInstrumentation: DevToolsRuntimeOptions["onProfilePrepare"];
  private readonly retireInstrumentation: DevToolsRuntimeOptions["onInstrumentationIdle"];
  private instrumentationActive = false;

  constructor(options: DevToolsRuntimeOptions) {
    this.sessionId = options.sessionId;
    this.catalog = options.catalog;
    this.identity = new FrameIdentity(options.sessionId);
    this.budget = Object.freeze({ ...options.budget });
    storeAllocationBytes(this.budget);
    this.clock = options.now ?? (() => performance.now());
    this.automaticDeadlines = options.automaticDeadlines ?? true;
    this.prepareInstrumentation = options.onProfilePrepare;
    this.retireInstrumentation = options.onInstrumentationIdle;
    this.environment = freezeRecord(
      options.environment ?? { browser: null, adapter: null, features: [], limits: {} }
    );
    this.engine = freezeRecord(options.engine ?? { version: null, commit: null, dirty: null });
    this.maxCaptureBytes = options.maxCaptureBytes ?? this.budget.maxBytes;
    if (
      !Number.isSafeInteger(this.maxCaptureBytes) ||
      this.maxCaptureBytes < 1 ||
      this.maxCaptureBytes > this.budget.maxBytes
    ) {
      throw new RangeError("Invalid capture byte limit");
    }
    this.checkDirectoryBytes();
  }

  get mode(): DevToolsMode {
    return this.capture?.needsAttempts || this.capture?.state === "preparing" ? "capture" : this.baseMode;
  }
  get captureState(): CaptureState | null {
    return this.capture?.state ?? null;
  }
  get captureProgress(): Readonly<{
    id: number;
    state: CaptureState;
    recordedFrames: number;
    pendingFrames: number;
    reasons: readonly string[];
    limits: Readonly<CaptureLimits>;
  }> | null {
    if (!this.capture) {
      return null;
    }
    let pendingFrames = 0;
    for (const frame of this.capture.handles) {
      if (!this.store?.isSettled(frame)) {
        pendingFrames++;
      }
    }
    return {
      id: this.capture.id,
      state: this.capture.state,
      recordedFrames: this.capture.handles.length,
      pendingFrames,
      reasons: this.capture.stopReasons,
      limits: this.capture.options.limits
    };
  }
  get profileId(): string | null {
    return this.mode === "capture" ? this.capture!.profileId : this.liveProfileId;
  }
  profile(id: string): InstrumentationProfile | null {
    return this.profiles.get(id)?.descriptor ?? null;
  }
  /** Frozen sampling contract for this receipt; expired frames return null. */
  frameProfile(frame: FrameHandle): InstrumentationProfile | null {
    const id = this.store?.profileId(frame);
    return id ? this.profiles.get(id)!.descriptor : null;
  }
  get revision(): number {
    return this.publication;
  }
  get rejectedCallbacks(): number {
    return this.rejected + (this.store?.rejectedCallbacks ?? 0);
  }
  get observerErrors(): number {
    return this.notificationErrors;
  }
  get capacities(): RuntimeCapacities {
    return {
      frameSlots: this.budget.liveFrames + this.budget.captureFrames,
      liveFrameSlots: this.budget.liveFrames,
      captureFrameSlots: this.budget.captureFrames,
      metricsPerFrame: this.budget.metricsPerFrame,
      spansPerFrame: this.budget.spansPerFrame,
      maxJobs: this.budget.maxJobs,
      maxObservations: this.budget.maxObservations,
      maxTopologies: this.budget.maxTopologyVersions,
      maxConfigurations: this.budget.maxConfigurationVersions,
      reservedTypedArrayBytes: this.store?.typedArrayBytes ?? 0,
      budgetBytes: this.maxCaptureBytes
    };
  }
  now(): number {
    const now = this.clock();
    finiteTime(now);
    return now;
  }

  setCaptureMetadata(metadata: Pick<DevToolsRuntimeOptions, "engine" | "environment">): void {
    this.assertAlive();
    if (this.store || this.capture) {
      throw new Error("Capture metadata must be prepared before frame storage is activated");
    }
    const previousEngine = this.engine,
      previousEnvironment = this.environment;
    try {
      if (metadata.engine) {
        this.engine = freezeRecord(metadata.engine);
      }
      if (metadata.environment) {
        this.environment = freezeRecord(metadata.environment);
      }
      this.checkDirectoryBytes();
    } catch (error) {
      this.engine = previousEngine;
      this.environment = previousEnvironment;
      throw error;
    }
    this.publish();
  }

  registerProfile(descriptor: InstrumentationProfile, metrics: readonly MetricSelection[]): void {
    this.assertAlive();
    if (this.profiles.has(descriptor.id)) {
      throw new Error("Duplicate instrumentation profile");
    }
    if (
      this.profiles.size >= this.budget.maxConfigurationVersions ||
      metrics.length > this.budget.metricsPerFrame ||
      descriptor.maxGpuIntervals > this.budget.spansPerFrame
    ) {
      throw new RangeError("Profile exceeds negotiated capacity");
    }
    if (descriptor.experimentId !== null) {
      throw new Error("Experimental workload profiles require Stage 3 registration");
    }
    const profile = this.catalog.prepare(descriptor, metrics);
    this.profiles.set(descriptor.id, profile);
    try {
      this.checkDirectoryBytes();
    } catch (error) {
      this.profiles.delete(descriptor.id);
      throw error;
    }
    this.publish();
  }

  selectProfile(id: string): void {
    this.assertAlive();
    const profile = this.profiles.get(id);
    if (!profile || profile.descriptor.mode !== "live") {
      throw new Error("Select a prepared Live profile");
    }
    if (this.baseMode === "live") {
      this.prepareInstrumentation?.(profile.descriptor);
      this.instrumentationActive = true;
    }
    this.liveProfileId = id;
    this.publish();
  }

  setMode(mode: "off" | "live"): void {
    this.assertAlive();
    if (mode !== "off" && mode !== "live") {
      throw new Error("Use startCapture for Capture mode");
    }
    if (mode === "live" && !this.liveProfileId) {
      throw new Error("Select a Live profile first");
    }
    if (mode === "live") {
      this.prepareInstrumentation?.(this.profiles.get(this.liveProfileId!)!.descriptor);
      this.instrumentationActive = true;
      this.activateStore();
    }
    if (mode === "off" && this.capture && !this.capture.terminal) {
      this.capture.stop("mode-off", this.now());
    }
    if (mode === "off") {
      this.cancelObservedJobs("observation-mode-off", this.now());
    }
    this.baseMode = mode;
    this.poll();
    this.publish();
  }

  beginAttempt(context: FrameContext): RuntimeFrame | null {
    this.assertAlive();
    const attemptSerial = this.identity.nextAttempt();
    if (this.baseMode === "off" && !this.capture?.needsAttempts && !this.capture) {
      return null;
    }
    const now = this.now();
    this.poll(now);
    const capture = this.capture;
    const capturing = capture?.needsAttempts === true;
    if (!capturing && this.baseMode === "off") {
      return null;
    }
    const profileId = capturing ? capture!.profileId : this.liveProfileId!;
    const profile = this.profiles.get(profileId)!;
    this.checkContext(context);
    const retained = capture?.recordsAttempts === true;
    const frame = this.activateStore().begin(
      { sessionId: this.sessionId, deviceEpoch: this.identity.deviceEpoch, attemptSerial },
      context,
      profile,
      now,
      retained
    );
    if (retained) {
      capture!.record(frame);
    }
    this.usedConfigurations.add(context.configRevision);
    if (context.topologyId !== null) {
      this.usedTopologies.add(context.topologyId);
    }
    this.syncStore();
    return frame;
  }

  recordMetric(
    frame: RuntimeFrame,
    metric: number | string,
    status: SampleStatus,
    value: SampleValue = null,
    reason: string | null = null
  ): void {
    this.assertFrame(frame);
    this.store!.recordMetric(frame, this.resolveMetric(metric), status, value, reason, this.now());
    this.syncStore();
  }

  requestMetric(frame: RuntimeFrame, metric: number | string): AsyncSampleTicket | null {
    return this.store?.metricTicket(frame, this.resolveMetric(metric)) ?? null;
  }

  requestGpuTiming(frame: RuntimeFrame, timing: TimingRequest): AsyncSampleTicket | null {
    if (!this.isGpuScopeSelected(frame, timing.scopeId)) {
      return null;
    }
    this.checkTimingParent(frame, timing);
    const ticket = this.store!.timingTicket(frame, timing);
    this.syncStore();
    return ticket;
  }

  beginCpuScope(
    frame: RuntimeFrame,
    scopeId: number,
    parentTimingIndex: number | null = null,
    passId: number | null = null,
    occurrence = 0,
    topologyId?: number | null,
  ): AsyncSampleTicket | null {
    this.assertFrame(frame);
    if (this.catalog.scope(scopeId).domain !== "cpu") {
      throw new Error("Not a CPU scope");
    }
    const context = this.store!.getContext(frame)!;
    const now = this.now();
    const timing: TimingRequest = {
      scopeId,
      occurrence,
      topologyId: passId === null ? null : (topologyId ?? context.topologyId),
      passId,
      parentTimingIndex,
      clockDomain: "performance.now-ms",
      startMs: now,
      observedAtHostMs: now
    };
    this.checkTimingParent(frame, timing);
    const ticket = this.store!.timingTicket(frame, timing);
    this.syncStore();
    return ticket;
  }

  endCpuScope(ticket: AsyncSampleTicket): boolean {
    const scopeId = this.store?.timingScopeId(ticket);
    if (scopeId === null || scopeId === undefined) {
      this.rejected++;
      return false;
    }
    if (ticket.kind !== "timing" || this.catalog.scope(scopeId).domain !== "cpu") {
      throw new Error("Not a CPU timing receipt");
    }
    const now = this.now();
    const start = this.store!.timingStart(ticket);
    if (start === null) {
      this.rejected++;
      return false;
    }
    const result = this.store!.completeTiming(ticket, "available", now - start, null, null, now);
    this.poll(now);
    return result;
  }

  isGpuScopeSelected(frame: FrameHandle, scopeId: number): boolean {
    if (!this.isAttemptOpen(frame)) {
      return false;
    }
    const profileId = this.store?.profileId(frame);
    return (
      this.gpuIntervalLimit(frame) > 0 &&
      profileId !== null &&
      profileId !== undefined &&
      this.profiles.get(profileId)!.descriptor.timestampScopes.includes(scopeId)
    );
  }
  isAttemptOpen(frame: FrameHandle): boolean {
    return !this.disposed && (this.store?.isOpen(frame) ?? false);
  }
  markIncomplete(frame: FrameHandle, reason: string): void {
    this.assertFrame(frame);
    this.store!.markIncomplete(frame, reason);
    this.syncStore();
  }

  gpuIntervalLimit(frame: FrameHandle): number {
    const id = this.store?.profileId(frame);
    if (!id) {
      return 0;
    }
    const profile = this.profiles.get(id)!.descriptor;
    return (frame.attemptSerial - 1) % (profile.timestampEveryAttempts ?? 1) === 0
      ? profile.maxGpuIntervals
      : 0;
  }
  gpuReadbackLimit(frame: FrameHandle): number {
    const id = this.store?.profileId(frame);
    return id ? this.profiles.get(id)!.descriptor.maxReadbackBytesPerSample : 0;
  }
  reserveGpuReadback(frame: FrameHandle, bytes: number): boolean {
    return this.store?.reserveReadback(frame, bytes, this.gpuReadbackLimit(frame)) ?? false;
  }
  cancelGpuReadbackReservation(frame: FrameHandle, bytes: number): void {
    this.store?.cancelReadbackReservation(frame, bytes);
  }

  issueSubmission(frame: RuntimeFrame, serial: number, issuedAtHostMs = this.now()): IssuedSubmission {
    this.assertFrame(frame);
    const issuance = Object.freeze({ deviceEpoch: frame.deviceEpoch, serial, issuedAtHostMs });
    this.store!.issued(frame, issuance);
    this.syncStore();
    return issuance;
  }

  bindTicket(ticket: AsyncSampleTicket, submission: IssuedSubmission): SubmittedSampleTicket {
    if (!this.store) {
      throw new Error("Sample no longer has retained storage");
    }
    return this.store.bind(ticket, submission);
  }

  completeMetric(
    ticket: SubmittedSampleTicket | AsyncSampleTicket,
    status: SampleStatus,
    value: SampleValue = null,
    reason: string | null = null,
    observedAtHostMs = this.now()
  ): boolean {
    if (this.disposed || !this.store) {
      this.rejected++;
      return false;
    }
    this.poll(observedAtHostMs);
    if (!this.store) {
      this.rejected++;
      return false;
    }
    const result = this.store.completeMetric(ticket, status, value, reason, observedAtHostMs);
    this.poll(observedAtHostMs);
    return result;
  }

  completeGpuTiming(
    ticket: SubmittedSampleTicket | AsyncSampleTicket,
    durationMs: number | null,
    raw: readonly [bigint, bigint] | null,
    status: SampleStatus = "available",
    reason: string | null = null,
    observedAtHostMs = this.now()
  ): boolean {
    if (ticket.kind !== "timing") {
      throw new Error("Not a GPU timing receipt");
    }
    if (this.disposed || !this.store) {
      this.rejected++;
      return false;
    }
    this.poll(observedAtHostMs);
    if (!this.store) {
      this.rejected++;
      return false;
    }
    const result = this.store.completeTiming(ticket, status, durationMs, raw, reason, observedAtHostMs);
    this.poll(observedAtHostMs);
    return result;
  }

  endAttempt(
    frame: RuntimeFrame,
    outcome: "aborted" | "submitted" | "submitted-with-error",
    at = this.now()
  ): void {
    this.assertFrame(frame);
    const retained = frame.slot >= this.budget.liveFrames;
    this.store!.end(frame, outcome, at);
    this.capture?.endAttempt(outcome, retained, at);
    this.poll(at);
  }

  observeCompletion(frame: RuntimeFrame, submissionSerial: number, at = this.now()): boolean {
    const result = this.store?.observeCompletion(frame, submissionSerial, at) ?? false;
    this.syncStore();
    return result;
  }

  replaceDevice(): number {
    this.assertAlive();
    const now = this.now();
    for (const id of this.pendingControls) {
      this.controlPhase(id, "rejected", "device-replaced");
    }
    this.cancelObservedJobs("device-replaced", now);
    this.capture?.stop("device-replaced", now);
    if (this.store) {
      for (const handle of this.store.handles()) {
        this.store.interrupt(handle, now, "device-replaced", "unavailable");
        this.store.terminatePending(handle, "unavailable", "device-replaced", now);
      }
    }
    this.identity.replaceDevice();
    this.poll(now);
    return this.identity.deviceEpoch;
  }

  registerTopology(topology: CapturedTopology): void {
    this.assertAlive();
    validateTopology(topology);
    this.insertDirectory(this.topologies, topology.id, topology, this.budget.maxTopologyVersions);
  }
  topology(id: number): CapturedTopology | null {
    return this.topologies.get(id) ?? null;
  }
  configuration(id: number): CapturedConfiguration | null {
    return this.configurations.get(id) ?? null;
  }

  associateTopology(frame: FrameHandle, topologyId: number): void {
    this.assertFrame(frame);
    if (!this.topologies.has(topologyId)) {
      throw new Error("Unregistered topology");
    }
    this.store!.associateTopology(frame, topologyId);
    this.usedTopologies.add(topologyId);
    this.syncStore();
  }
  associateTemporal(frame: FrameHandle, revision: number, index: number): void {
    this.assertFrame(frame);
    this.store!.associateTemporal(frame, revision, index);
    this.syncStore();
  }

  registerConfiguration(configuration: CapturedConfiguration): void {
    this.assertAlive();
    validateConfiguration(configuration);
    this.insertDirectory(
      this.configurations,
      configuration.revision,
      configuration,
      this.budget.maxConfigurationVersions
    );
  }

  recordObservation(observation: CapturedObservation, frame: FrameHandle | null = null): void {
    this.assertAlive();
    validateObservation(observation, this.catalog, this.sessionId);
    this.observationSequence = Math.max(this.observationSequence, observation.id);
    if (frame) {
      this.assertFrame(frame);
    }
    this.insertDirectory(this.observations, observation.id, observation, this.budget.maxObservations);
    if (frame) {
      this.store!.attach(frame, "observation", observation.id);
    }
    this.syncStore();
  }

  observationRecords(): readonly CapturedObservation[] {
    return [...this.observations.values()];
  }
  get droppedAuxiliaryRecords(): number {
    return this.auxiliaryDrops;
  }
  get deviceEpoch(): number {
    return this.identity.deviceEpoch;
  }
  get acceptsObservations(): boolean {
    return (
      !this.disposed && !this.capture?.terminal && (this.mode !== "off" || this.capture?.state === "draining")
    );
  }

  /** Cold/event path. Capacity drops diagnostics, never the production operation. */
  observe(
    input: Omit<CapturedObservation, "id" | "metrics">,
    facts: Readonly<Record<string, number | null>>
  ): number | null {
    if (
      !this.acceptsObservations ||
      (input.provenance && input.provenance.deviceEpoch !== this.deviceEpoch)
    ) {
      return null;
    }
    const id = (this.observationSequence = incrementSerial(this.observationSequence));
    const observation: CapturedObservation = {
      ...input,
      id,
      metrics: Object.entries(facts).map(([metricId, value]) => ({
        metricId,
        source: { kind: "observation", id },
        status: value === null ? "unknown" : "available",
        value,
        reason: value === null ? "Producer does not expose this fact" : null,
        observedAtHostMs: input.observedAtHostMs
      }))
    };
    validateObservation(observation, this.catalog, this.sessionId);
    this.reclaimAuxiliary();
    try {
      this.recordObservation(observation);
      return id;
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      this.auxiliaryDrops++;
      this.publish();
      return null;
    }
  }

  beginObservedJob(
    owner: string,
    kind: string,
    sourceFrame: FrameKey | null = null,
    queued = false
  ): { id: number; deviceEpoch: number } | null {
    if (!this.acceptsObservations || this.capture?.state === "draining") {
      return null;
    }
    this.reclaimAuxiliary();
    const id = this.allocateJobId(),
      now = this.now();
    try {
      this.recordJob({
        id,
        deviceEpoch: this.deviceEpoch,
        parentJobId: null,
        owner,
        kind,
        state: queued ? "queued" : "running",
        queuedAtHostMs: now,
        startedAtHostMs: queued ? null : now,
        endedAtHostMs: null,
        reason: null,
        sourceFrame: sourceFrame
          ? {
              sessionId: sourceFrame.sessionId,
              deviceEpoch: sourceFrame.deviceEpoch,
              attemptSerial: sourceFrame.attemptSerial
            }
          : null,
        metrics: []
      });
      this.observedJobs.add(id);
      return { id, deviceEpoch: this.deviceEpoch };
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      this.auxiliaryDrops++;
      this.publish();
      return null;
    }
  }
  startObservedJob(receipt: { id: number; deviceEpoch: number } | null): void {
    if (!receipt || this.disposed || receipt.deviceEpoch !== this.deviceEpoch) {
      return;
    }
    const job = this.jobs.get(receipt.id);
    if (job?.state === "queued") {
      this.updateJob({ ...job, state: "running", startedAtHostMs: this.now() });
    }
  }
  endObservedJob(
    receipt: { id: number; deviceEpoch: number } | null,
    state: "succeeded" | "failed" | "cancelled",
    reason: string | null = null
  ): void {
    if (!receipt || this.disposed || receipt.deviceEpoch !== this.deviceEpoch) {
      return;
    }
    const job = this.jobs.get(receipt.id);
    if (!job || (job.state !== "running" && job.state !== "queued")) {
      return;
    }
    this.updateJob({
      ...job,
      state,
      reason: reason?.slice(0, 256) ?? null,
      endedAtHostMs: this.now()
    });
    this.observedJobs.delete(job.id);
    this.poll();
  }
  private cancelObservedJobs(reason: string, now: number): void {
    for (const job of this.jobs.values()) {
      if (job.owner !== "GPUDevice" && (job.state === "running" || job.state === "queued")) {
        this.updateJob({
          ...job,
          state: "cancelled",
          reason,
          endedAtHostMs: now
        });
        this.observedJobs.delete(job.id);
      }
    }
  }
  private reclaimAuxiliary(): void {
    // A Capture pins its complete directory until release. Live keeps a bounded tail.
    if (this.capture) {
      return;
    }
    const references = this.store?.directoryReferences();
    if (this.observations.size >= this.budget.maxObservations) {
      for (const id of this.observations.keys()) {
        if (!references?.observations.has(id)) {
          this.observations.delete(id);
          break;
        }
      }
    }
    if (this.jobs.size >= this.budget.maxJobs) {
      for (const [id, job] of this.jobs) {
        if (
          !references?.jobs.has(id) &&
          ["succeeded", "failed", "cancelled"].includes(job.state) &&
          ![...this.jobs.values()].some((child) => child.parentJobId === id)
        ) {
          this.jobs.delete(id);
          break;
        }
      }
    }
  }

  /** Cold capture boundary: retain referenced rows and the latest owner facts,
   * rather than pinning a full Live tail before any capture work is recorded. */
  private prepareCaptureAuxiliary(): void {
    const references = this.store?.directoryReferences();
    const observationKey = (value: CapturedObservation): string =>
      JSON.stringify([value.kind, value.provenance?.owner ?? null]);
    const latest = new Map<string, number>();
    for (const [id, value] of this.observations) latest.set(observationKey(value), id);
    for (const [id, value] of this.observations) {
      if (!references?.observations.has(id) && latest.get(observationKey(value)) !== id) {
        this.observations.delete(id);
      }
    }
    // Remove successful leaves first. Failures, cancellations, active jobs and
    // their parent chains remain evidence for lifecycle and device-loss review.
    let removed: boolean;
    do {
      removed = false;
      for (const [id, job] of this.jobs) {
        if (
          !references?.jobs.has(id) &&
          job.state === "succeeded" &&
          ![...this.jobs.values()].some((child) => child.parentJobId === id)
        ) {
          this.jobs.delete(id);
          removed = true;
        }
      }
    } while (removed);
  }

  allocateJobId(): number {
    this.assertAlive();
    return (this.jobSequence = incrementSerial(this.jobSequence));
  }
  job(id: number): CapturedJob | null {
    return this.jobs.get(id) ?? null;
  }
  jobRecords(): readonly CapturedJob[] {
    return [...this.jobs.values()];
  }

  recordJob(job: CapturedJob, frame: FrameHandle | null = null): void {
    this.assertAlive();
    validateJob(job, this.catalog, this.sessionId);
    this.jobSequence = Math.max(this.jobSequence, job.id);
    if (this.jobs.has(job.id)) {
      throw new Error("Use updateJob for an existing job");
    }
    if (job.parentJobId !== null && !this.jobs.has(job.parentJobId)) {
      throw new Error("Missing parent job");
    }
    if (frame) {
      this.assertFrame(frame);
    }
    this.insertDirectory(this.jobs, job.id, job, this.budget.maxJobs);
    if (frame) {
      this.store!.attach(frame, "job", job.id);
    }
    this.syncStore();
  }

  updateJob(job: CapturedJob): void {
    this.assertAlive();
    const previous = this.jobs.get(job.id);
    if (
      !previous ||
      ["succeeded", "failed", "cancelled"].includes(previous.state) ||
      previous.owner !== job.owner ||
      previous.kind !== job.kind ||
      previous.deviceEpoch !== job.deviceEpoch ||
      previous.parentJobId !== job.parentJobId ||
      previous.queuedAtHostMs !== job.queuedAtHostMs ||
      (previous.startedAtHostMs !== null && previous.startedAtHostMs !== job.startedAtHostMs) ||
      job.state === "queued"
    ) {
      throw new Error("Invalid job transition");
    }
    validateJob(job, this.catalog, this.sessionId);
    const next = freezeRecord(job);
    this.jobs.set(job.id, next);
    try {
      this.checkDirectoryBytes();
    } catch (error) {
      this.jobs.set(job.id, previous);
      throw error;
    }
    this.publish();
  }

  startCapture(options: CaptureStart): CaptureReceipt {
    this.assertAlive();
    if (this.capture) {
      throw new Error("Release the previous capture before starting another");
    }
    const profile = this.profiles.get(options.profileId);
    if (!profile || profile.descriptor.mode !== "capture") {
      throw new Error("Capture profile is not prepared");
    }
    validateCaptureLimits(options.limits);
    this.captureAuxiliaryBegin = this.auxiliaryDrops;
    if (
      !captureFitsBudget(options.limits, this.budget) ||
      options.limits.maxBytes > this.maxCaptureBytes ||
      profile.metrics.length > options.limits.maxMetricSamplesPerFrame ||
      profile.descriptor.maxGpuIntervals > options.limits.maxSpansPerFrame ||
      this.jobs.size > options.limits.maxJobs ||
      this.topologies.size > options.limits.maxTopologyVersions
    ) {
      throw new RangeError("Capture limits exceed prepared capacity");
    }
    this.prepareCaptureAuxiliary();
    const capture = new CaptureSession(incrementSerial(this.captureId), options, this.now());
    this.checkCaptureByteReservation(capture);
    this.prepareInstrumentation?.(profile.descriptor);
    this.instrumentationActive = true;
    try {
      this.activateStore().reserveCaptureFrames(options.limits.maxFrames);
    } catch (error) {
      this.poll();
      throw error;
    }
    this.captureId = capture.id;
    this.capture = capture;
    this.publish();
    this.scheduleDeadline();
    return Object.freeze({ id: capture.id, state: capture.state });
  }

  capturePrepared(): void {
    this.assertAlive();
    this.requireCapture().prepared(this.now());
    this.publish();
    this.scheduleDeadline();
  }

  stopCapture(reason: string | null = null): void {
    this.assertAlive();
    this.requireCapture().stop(reason, this.now());
    this.poll();
  }

  releaseCapture(): void {
    this.assertAlive();
    const capture = this.requireCapture();
    if (!capture.terminal) {
      throw new Error("Capture has not drained");
    }
    this.store!.releaseCapture();
    this.capture = null;
    this.capturedMetadata = null;
    this.poll();
  }

  frameOverviews(
    limit = Math.min(180, this.budget.liveFrames + this.budget.captureFrames),
    captureOnly = false,
    offset = 0
  ): readonly FrameOverview[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.capacities.frameSlots) {
      throw new RangeError("Invalid frame overview limit");
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= this.capacities.frameSlots) {
      throw new RangeError("Invalid frame overview offset");
    }
    return this.store?.overviews(limit, captureOnly, offset) ?? [];
  }

  controlRecords(): readonly CapturedControlEvent[] {
    return this.controls.slice();
  }

  /** Explicit user requests are cold and bounded, even while frame collection is Off. */
  requestControl(controlId: string, value: CapturedControlEvent["value"], effects: string[]): number | null {
    this.assertAlive();
    if (
      (value !== null && !["boolean", "number", "string"].includes(typeof value)) ||
      new Set(effects).size !== effects.length ||
      !controlId ||
      controlId.length > 64 ||
      (typeof value === "number" && !Number.isFinite(value)) ||
      (typeof value === "string" && value.length > 128) ||
      effects.length > 4 ||
      effects.some((effect) => effect.length > 64)
    ) {
      throw new TypeError("Invalid control request");
    }
    const capacity = this.budget.maxJobs * 4;
    if (!this.capture || this.capture.terminal) {
      while (this.controls.length + this.pendingControls.size * 3 + 4 > capacity) {
        const expired = this.controls.find((event) => !this.pendingControls.has(event.requestId));
        if (!expired) {
          break;
        }
        for (let i = this.controls.length - 1; i >= 0; i--) {
          if (this.controls[i]!.requestId === expired.requestId) {
            this.controls.splice(i, 1);
          }
        }
      }
    }
    if (this.controls.length + this.pendingControls.size * 3 + 4 > capacity) {
      this.auxiliaryDrops++;
      this.publish();
      return null;
    }
    const id = (this.controlSequence = incrementSerial(this.controlSequence));
    this.pendingControls.add(id);
    this.controls.push(
      freezeRecord({
        requestId: id,
        controlId,
        value,
        effects,
        phase: "requested",
        atHostMs: this.now(),
        configRevision: null,
        appliedFrame: null,
        reason: null
      })
    );
    try {
      this.checkDirectoryBytes();
    } catch {
      this.controls.pop();
      this.pendingControls.delete(id);
      this.auxiliaryDrops++;
      this.publish();
      return null;
    }
    this.publish();
    return id;
  }

  controlPhase(
    requestId: number,
    phase: "accepted" | "rejected" | "applied",
    reason: string | null = null,
    appliedFrame: RuntimeFrame | null = null
  ): void {
    if (!this.pendingControls.has(requestId)) {
      return;
    }
    if (
      phase === "accepted" &&
      this.controls.some((event) => event.requestId === requestId && event.phase === "accepted")
    ) {
      return;
    }
    const original = this.controls.find((event) => event.requestId === requestId)!;
    const context = appliedFrame ? this.store?.getContext(appliedFrame) : null;
    const key = appliedFrame
      ? {
          sessionId: appliedFrame.sessionId,
          deviceEpoch: appliedFrame.deviceEpoch,
          attemptSerial: appliedFrame.attemptSerial
        }
      : null;
    this.controls.push(
      freezeRecord({
        ...original,
        phase,
        atHostMs: this.now(),
        reason: reason?.slice(0, 256) ?? null,
        appliedFrame: key,
        configRevision: context?.configRevision ?? null
      })
    );
    if (phase !== "accepted") {
      this.pendingControls.delete(requestId);
    }
    this.publish();
  }

  snapshot(key: FrameKey): CapturedFrame | null {
    return this.store?.snapshotKey(key) ?? null;
  }

  cursor(): ReadonlyFrameCursor {
    const keys = (this.store?.handles() ?? []).map(({ sessionId, deviceEpoch, attemptSerial }) =>
      Object.freeze({ sessionId, deviceEpoch, attemptSerial })
    );
    return Object.freeze({ revision: this.revision, keys: Object.freeze(keys) });
  }

  subscribe(listener: (revision: number) => void): () => void {
    this.assertAlive();
    if (this.listeners.size >= 16) {
      throw new RangeError("DevTools observer capacity exceeded");
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Explicit cold materialization. Large exports should consume exportJsonChunks instead. */
  captureDocument(id = this.capture?.id, maxBytes = this.maxCaptureBytes): CaptureDocument {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("Invalid Capture materialization byte ceiling");
    }
    maxBytes = Math.min(maxBytes, this.maxCaptureBytes);
    const chunks: string[] = [];
    const encoder = new TextEncoder();
    let bytes = 0;
    for (const chunk of this.exportJsonChunks(id)) {
      bytes += encoder.encode(chunk).byteLength;
      if (bytes > maxBytes) {
        throw new RangeError("Capture exceeds materialization byte ceiling; use streaming export");
      }
      chunks.push(chunk);
    }
    const json = chunks.join("");
    return parseCaptureJson(json, {
      maxBytes,
      maxFrames: this.budget.captureFrames,
      maxMetrics: Math.max(1, this.catalog.metrics.length),
      maxScopes: Math.max(1, this.catalog.scopes.length),
      maxFrameSamples: this.budget.metricsPerFrame + this.budget.spansPerFrame,
      maxAuxiliaryRecords: Math.max(this.budget.maxJobs * 4, this.budget.maxObservations),
      maxDirectoryVersions: Math.max(this.budget.maxTopologyVersions, this.budget.maxConfigurationVersions)
    });
  }

  /** Each chunk is one metadata value or one frame. No whole-frame-array copy or whole-file string. */
  *exportJsonChunks(id = this.capture?.id): IterableIterator<string> {
    const capture = this.requireCapture();
    if (id !== capture.id || !capture.terminal || !this.capturedMetadata) {
      throw new Error("Capture is not finalized");
    }
    const metadata = this.capturedMetadata;
    const range = capture.range(this.captureSampling(capture.profileId));
    range.auxiliaryDroppedRecords = this.capturedAuxiliaryDrops;
    const store = this.store!;
    const chunks = function* (): IterableIterator<string> {
      yield "{";
      let comma = "";
      for (const [key, value] of Object.entries(metadata)) {
        yield comma + JSON.stringify(key) + ":" + JSON.stringify(value);
        comma = ",";
      }
      yield ',"capture":' + JSON.stringify(range) + ',"frames":[';
      comma = "";
      for (const handle of capture.handles) {
        const frame = store.snapshot(handle);
        if (!frame || frame.finalization !== "complete") {
          throw new Error("Capture frame is missing or pending");
        }
        yield comma + JSON.stringify(frame);
        comma = ",";
      }
      yield "]}";
    };
    let bytes = 0;
    const encoder = new TextEncoder();
    for (const chunk of chunks()) {
      bytes += encoder.encode(chunk).byteLength;
    }
    if (bytes > capture.options.limits.maxBytes) {
      throw new RangeError("Capture exceeds serialized byte budget");
    }
    for (const chunk of chunks()) {
      if (this.capture !== capture) {
        throw new Error("Capture was released during export");
      }
      yield chunk;
    }
  }

  poll(at = this.now()): void {
    finiteTime(at);
    const capture = this.capture;
    // Enter drain before checking jobs, including idle recording/warmup deadlines.
    if (capture && !capture.terminal && capture.state !== "draining" && at >= capture.deadline!) {
      capture.stop(
        capture.state === "preparing"
          ? "prepare-timeout"
          : capture.state === "warmup"
            ? "warmup-timeout"
            : "max-record-duration",
        at
      );
    }
    const jobsPending = capture?.state === "draining" && this.observedJobs.size > 0;
    if (jobsPending && at >= capture!.deadline!) {
      capture!.stop("capture-job-drain-timeout", at);
      this.cancelObservedJobs("capture-job-drain-timeout", at);
    }
    if (capture && this.store && (!jobsPending || at >= capture.deadline!) && capture.poll(at, this.store)) {
      this.capturedAuxiliaryDrops = this.auxiliaryDrops - this.captureAuxiliaryBegin;
      this.capturedMetadata = this.freezeCaptureMetadata(capture);
      this.publish();
    }
    this.syncStore();
    if (this.baseMode === "off" && capture && this.store && !this.store.hasUnsettledLive()) {
      this.store.clearLive();
      this.syncStore();
    }
    if (this.baseMode === "off" && !capture && this.store && !this.store.hasUnsettledLive()) {
      this.rejected += this.store.rejectedCallbacks;
      this.store = null;
      this.lastStoreRevision = 0;
      this.publish();
    }
    this.scheduleDeadline();
    if (
      this.instrumentationActive &&
      this.baseMode === "off" &&
      !this.capture?.needsAttempts &&
      this.capture?.state !== "preparing" &&
      !this.store?.hasOpenAttempts() &&
      !this.store?.hasUnsettledLive() &&
      this.capture?.state !== "draining"
    ) {
      this.instrumentationActive = false;
      this.retireInstrumentation?.();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    const now = this.now();
    for (const id of this.pendingControls) {
      this.controlPhase(id, "rejected", "runtime-disposed");
    }
    this.cancelObservedJobs("runtime-disposed", now);
    this.baseMode = "off";
    this.capture?.stop("runtime-disposed", now);
    if (this.store) {
      for (const handle of this.store.handles()) {
        this.store.interrupt(handle, now, "runtime-disposed", "dropped");
        this.store.terminatePending(handle, "dropped", "runtime-disposed", now);
      }
    }
    this.poll(now);
    this.disposed = true;
    this.clearDeadline();
    this.publish();
    queueMicrotask(() => this.listeners.clear());
  }

  private activateStore(): FrameStore {
    if (!this.store) {
      this.store = new FrameStore(this.sessionId, this.budget, this.catalog);
    }
    return this.store;
  }

  private resolveMetric(metric: number | string): number {
    if (typeof metric === "string") {
      return this.catalog.metricIndex(metric);
    }
    if (!Number.isSafeInteger(metric) || !this.catalog.metrics[metric]) {
      throw new Error("Unknown numeric metric id");
    }
    return metric;
  }

  private checkContext(context: FrameContext): void {
    const configuration = this.configurations.get(context.configRevision);
    if (!configuration || configuration.outputRevision !== context.outputRevision) {
      throw new Error("Unregistered frame configuration");
    }
    if (context.topologyId !== null && !this.topologies.has(context.topologyId)) {
      throw new Error("Unregistered topology");
    }
  }

  private checkTimingParent(frame: FrameHandle, timing: TimingRequest): void {
    this.assertFrame(frame);
    if (timing.passId !== null) {
      const topology = timing.topologyId === null ? undefined : this.topologies.get(timing.topologyId);
      if (!topology?.passes.some((pass) => pass.id === timing.passId)) {
        throw new Error("Invalid physical pass parent");
      }
    } else if (timing.topologyId !== null) {
      throw new Error("Topology needs a physical pass id");
    }
  }

  private insertDirectory<T>(map: Map<number, T>, id: number, value: T, capacity: number): void {
    assertSerial(id, "directory id");
    const previous = map.get(id);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(value)) {
        throw new Error("Directory id reused with different contents");
      }
      return;
    }
    if (map.size >= capacity) {
      if (map === this.topologies || map === this.configurations) {
        this.reclaimDirectories();
      }
    }
    if (map.size >= capacity) {
      throw new RangeError("Diagnostics directory capacity exceeded");
    }
    map.set(id, freezeRecord(value));
    try {
      this.checkDirectoryBytes();
    } catch (error) {
      map.delete(id);
      throw error;
    }
    this.publish();
  }
  private reclaimDirectories(): void {
    const references = this.store?.directoryReferences();
    for (const id of this.topologies.keys()) {
      if (this.usedTopologies.has(id) && !references?.topologies.has(id)) {
        this.topologies.delete(id);
        this.usedTopologies.delete(id);
      }
    }
    if (!this.capture || this.capture.terminal) {
      for (let index = this.controls.length - 1; index >= 0; index--) {
        const event = this.controls[index]!;
        if (event.configRevision !== null && !references?.configurations.has(event.configRevision)) {
          const requestId = event.requestId;
          for (let i = this.controls.length - 1; i >= 0; i--) {
            if (this.controls[i]!.requestId === requestId) {
              this.controls.splice(i, 1);
            }
          }
          index = Math.min(index, this.controls.length);
        }
      }
    }
    for (const id of this.configurations.keys()) {
      if (
        this.usedConfigurations.has(id) &&
        !references?.configurations.has(id) &&
        !this.controls.some((event) => event.configRevision === id)
      ) {
        this.configurations.delete(id);
        this.usedConfigurations.delete(id);
      }
    }
  }

  private directoryPayload(): object {
    return {
      metrics: this.catalog.metrics,
      scopes: this.catalog.scopes,
      profiles: [...this.profiles.values()].map((profile) => profile.descriptor),
      topologies: [...this.topologies.values()],
      configurations: [...this.configurations.values()],
      observations: [...this.observations.values()],
      jobs: [...this.jobs.values()],
      controls: this.controls,
      environment: this.environment,
      engine: this.engine,
      retainedMetadata: this.capturedMetadata
    };
  }

  private checkDirectoryBytes(): void {
    const reserve = [...this.jobs.values()].reduce(
      (sum, job) => sum + (job.state === "queued" ? 4096 : job.state === "running" ? 2048 : 0),
      0
    );
    const bytes =
      new TextEncoder().encode(JSON.stringify(this.directoryPayload())).byteLength +
      reserve +
      this.pendingControls.size * 8192;
    if (bytes > this.budget.maxDirectoryBytes) {
      throw new RangeError("Diagnostics directory byte capacity exceeded");
    }
    if (this.capture && !this.capture.terminal) {
      if (
        this.jobs.size > this.capture.options.limits.maxJobs ||
        this.topologies.size > this.capture.options.limits.maxTopologyVersions
      ) {
        throw new RangeError("Capture directory count capacity exceeded");
      }
      this.checkCaptureByteReservation(this.capture, bytes);
    }
  }

  private checkCaptureByteReservation(capture: CaptureSession, directoryBytes?: number): void {
    // Card D5: Realistic bounded JSON reservation (~160 KiB/frame) aligned with compact
    // FrameStore (interned clock IDs + sparse reasons) so >= 512 continuous frames fit in 128 MiB.
    const limits = capture.options.limits;
    const frameBound =
      2048 +
      limits.maxMetricSamplesPerFrame * (192 + Math.min(64, this.sessionId.length * 2)) +
      limits.maxSpansPerFrame * 256 +
      (this.budget.maxJobs + this.budget.maxObservations) * 16;
    const directories =
      directoryBytes ?? new TextEncoder().encode(JSON.stringify(this.directoryPayload())).byteLength;
    const conditionBytes = new TextEncoder().encode(
      JSON.stringify(capture.options.conditions ?? null)
    ).byteLength;
    if (directories + conditionBytes + 8192 + limits.maxFrames * frameBound > limits.maxBytes) {
      throw new RangeError("Capture byte ceiling cannot hold its negotiated frame/sample limits");
    }
  }

  private freezeCaptureMetadata(capture: CaptureSession): CaptureMetadata {
    const epochs = new Set<number>();
    const clocks = new Set<string>();
    for (const observation of this.observations.values()) {
      if (observation.provenance) {
        epochs.add(observation.provenance.deviceEpoch);
      }
      if (observation.sourceFrame) {
        epochs.add(observation.sourceFrame.deviceEpoch);
      }
    }
    for (const job of this.jobs.values()) {
      if (job.deviceEpoch !== undefined) {
        epochs.add(job.deviceEpoch);
      }
      if (job.sourceFrame) {
        epochs.add(job.sourceFrame.deviceEpoch);
      }
    }
    for (const event of this.controls) {
      if (event.appliedFrame) {
        epochs.add(event.appliedFrame.deviceEpoch);
      }
    }
    for (const frame of capture.handles) {
      epochs.add(frame.deviceEpoch);
      for (const timing of this.store!.snapshot(frame)!.timings) {
        if (this.catalog.scope(timing.scopeId).domain === "gpu") {
          clocks.add(timing.clockDomain);
        }
      }
    }
    // These are immutable row references in the same runtime, not metric/history copies.
    return {
      format: "eengine-devtools-capture",
      schemaVersion: 1,
      engine: this.engine,
      environment: this.environment,
      session: {
        id: this.sessionId,
        deviceEpochs: [...epochs],
        cpuClock: "performance.now-ms",
        cpuGpuClockAligned: false,
        gpuClockDomains: [...clocks]
      },
      catalogs: {
        metrics: this.catalog.metrics,
        scopes: this.catalog.scopes,
        topologies: [...this.topologies.values()],
        instrumentationProfiles: [...this.profiles.values()].map((profile) => profile.descriptor),
        experiments: []
      },
      configurations: [...this.configurations.values()],
      observations: [...this.observations.values()],
      jobs: [...this.jobs.values()],
      controls: this.controls.slice(),
      overhead: []
    };
  }

  private captureSampling(profileId: string): { groupId: string; everyAttempts: number }[] {
    const groups = new Map<string, number>();
    for (const selection of this.profiles.get(profileId)!.metrics) {
      const group = this.catalog.metrics[selection.metric]!.group;
      const previous = groups.get(group);
      if (previous !== undefined && previous !== selection.everyAttempts) {
        throw new Error("Sampling must be uniform within a counter group");
      }
      groups.set(group, selection.everyAttempts);
    }
    return [...groups].map(([groupId, everyAttempts]) => ({ groupId, everyAttempts }));
  }

  private syncStore(): void {
    const revision = this.store?.revision ?? 0;
    if (revision !== this.lastStoreRevision) {
      this.lastStoreRevision = revision;
      this.publish();
    }
  }
  private publish(): void {
    this.publication = incrementSerial(this.publication);
    if (this.listeners.size === 0 || this.notificationQueued) {
      return;
    }
    this.notificationQueued = true;
    queueMicrotask(() => {
      this.notificationQueued = false;
      for (const listener of this.listeners) {
        try {
          listener(this.publication);
        } catch {
          this.notificationErrors++;
        }
      }
    });
  }

  private scheduleDeadline(): void {
    if (!this.automaticDeadlines || this.disposed) {
      return;
    }
    const deadline = this.capture?.deadline ?? null;
    if (deadline === this.scheduledDeadline) {
      return;
    }
    this.clearDeadline();
    if (deadline !== null) {
      this.scheduledDeadline = deadline;
      this.deadlineTimer = setTimeout(
        () => {
          this.deadlineTimer = null;
          this.scheduledDeadline = null;
          this.poll();
        },
        Math.max(0, Math.min(0x7fffffff, deadline - this.now()))
      );
    }
  }
  private clearDeadline(): void {
    if (this.deadlineTimer !== null) {
      clearTimeout(this.deadlineTimer);
    }
    this.deadlineTimer = null;
    this.scheduledDeadline = null;
  }
  private requireCapture(): CaptureSession {
    if (!this.capture) {
      throw new Error("No capture session");
    }
    return this.capture;
  }
  private assertFrame(frame: FrameHandle): void {
    this.assertAlive();
    if (!this.store?.matches(frame)) {
      throw new Error("Frame receipt is expired");
    }
  }
  private assertAlive(): void {
    if (this.disposed) {
      throw new Error("DevTools runtime is disposed");
    }
  }
}

function freezeRecord<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (object: unknown): void => {
    if (object && typeof object === "object") {
      for (const child of Object.values(object)) {
        freeze(child);
      }
      Object.freeze(object);
    }
  };
  freeze(copy);
  return copy;
}
