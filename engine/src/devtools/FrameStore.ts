import {
  assertSerial,
  incrementSerial,
  type FrameContext,
  type FrameHandle,
  type FrameKey,
  type IssuedSubmission
} from "./FrameIdentity.js";
import {
  SAMPLE_STATUSES,
  validateSample,
  type MetricCatalog,
  type PreparedProfile,
  type SampleStatus,
  type SampleValue
} from "./MetricCatalog.js";
import type { CapturedFrame, CapturedTiming } from "./CaptureSchema.js";

export interface StoreBudget {
  readonly liveFrames: number;
  readonly captureFrames: number;
  readonly spansPerFrame: number;
  readonly metricsPerFrame: number;
  readonly maxJobs: number;
  readonly maxObservations: number;
  readonly maxTopologyVersions: number;
  readonly maxConfigurationVersions: number;
  readonly maxDirectoryBytes: number;
  readonly maxBytes: number;
}

export interface FrameOverview {
  readonly key: FrameKey;
  readonly topologyId: number | null;
  readonly revision: number;
  /** Admitted attempt wall interval, including suspension; not CPU busy or GPU elapsed. */
  readonly attemptWallMs: number | null;
  readonly gpuScopeSumMs: number | null;
  readonly gpuCommandMs: number | null;
  readonly pending: number;
  readonly dropped: number;
  readonly open: boolean;
}

export interface AsyncSampleTicket extends FrameHandle {
  readonly kind: "metric" | "timing";
  readonly index: number;
  readonly sampleSerial: number;
  readonly producer: string;
}

export interface SubmittedSampleTicket extends AsyncSampleTicket {
  readonly issuedSerial: number;
}

/** Header and sample columns contain numbers only; strings live in bounded reference columns. */
const enum H {
  Attempt,
  Epoch,
  Generation,
  Revision,
  RendererIndex,
  Submission,
  Topology,
  Config,
  Output,
  TemporalRevision,
  TemporalIndex,
  Begin,
  End,
  Issued,
  Completed,
  Outcome,
  MetricCount,
  TimingCount,
  Open,
  Pending,
  Dropped,
  ReadbackBytes,
  Count
}
const enum M {
  Catalog,
  Value,
  Observed,
  Serial,
  Count
}
const enum T {
  Scope,
  Occurrence,
  Topology,
  Pass,
  Parent,
  Start,
  Duration,
  Observed,
  Serial,
  Count
}
const OUTCOMES = ["aborted", "submitted", "submitted-with-error", "interrupted"] as const;
const REASON_LIMIT = 256;

export function storeAllocationBytes(budget: StoreBudget): number {
  for (const [name, value] of Object.entries(budget)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`Invalid Store budget ${name}`);
    }
  }
  const frames = budget.liveFrames + budget.captureFrames;
  // Compact typed-array storage: interned 1-byte clock IDs + sparse non-null reason maps.
  // Cuts per-frame reserved footprint by ~12x so >= 512 continuous capture frames fit inside 128 MiB.
  const metricBytes = M.Count * 8 + 8 + 1 + 8;
  const timingBytes = T.Count * 8 + 16 + 2 + 1 + 8;
  const bytes =
    frames *
      (H.Count * 8 +
        8 +
        REASON_LIMIT * 2 +
        8 +
        (budget.maxJobs + budget.maxObservations) * 8 +
        budget.metricsPerFrame * metricBytes +
        budget.spansPerFrame * timingBytes) +
    budget.maxDirectoryBytes;
  if (!Number.isSafeInteger(bytes) || bytes > budget.maxBytes) {
    throw new RangeError("Store budget exceeds maxBytes");
  }
  return bytes;
}

/** Internal sole writer storage. Runtime exposes snapshots, never these mutable columns. */
export class FrameStore {
  readonly reservedBytes: number;
  readonly typedArrayBytes: number;
  private readonly headers: Float64Array;
  private readonly metrics: Float64Array;
  private readonly metricU64: BigUint64Array;
  private readonly metricStatus: Uint8Array;
  private readonly metricReasons = new Map<number, string>();
  private readonly timings: Float64Array;
  private readonly timingRaw: BigUint64Array;
  private readonly timingStatus: Uint8Array;
  private readonly timingHasRaw: Uint8Array;
  private readonly timingReasons = new Map<number, string>();
  private readonly clockIds: Uint8Array;
  private readonly clockTable: string[] = [];
  private readonly clockIndex = new Map<string, number>();
  private readonly profiles: (PreparedProfile | null)[];
  private readonly frameReasons: (string | null)[];
  private readonly jobIds: number[][];
  private readonly observationIds: number[][];
  private liveCursor = 0;
  private captureCount = 0;
  private captureCursor = 0;
  private captureReservations = 0;
  private readonly captureHandles: FrameHandle[] = [];
  private nextSample = 0;
  private publication = 0;
  private rejected = 0;
  private frozenCapture = false;

  constructor(
    readonly sessionId: string,
    readonly budget: StoreBudget,
    readonly catalog: MetricCatalog
  ) {
    this.reservedBytes = storeAllocationBytes(budget);
    const count = budget.liveFrames + budget.captureFrames;
    this.headers = new Float64Array(count * H.Count);
    this.metrics = new Float64Array(count * budget.metricsPerFrame * M.Count);
    this.metricU64 = new BigUint64Array(count * budget.metricsPerFrame);
    this.metricStatus = new Uint8Array(count * budget.metricsPerFrame);
    this.timings = new Float64Array(count * budget.spansPerFrame * T.Count);
    this.timingRaw = new BigUint64Array(count * budget.spansPerFrame * 2);
    this.timingStatus = new Uint8Array(count * budget.spansPerFrame);
    this.timingHasRaw = new Uint8Array(count * budget.spansPerFrame);
    this.clockIds = new Uint8Array(count * budget.spansPerFrame);
    this.profiles = new Array(count).fill(null);
    this.frameReasons = new Array(count).fill(null);
    this.jobIds = Array.from({ length: count }, () => []);
    this.observationIds = Array.from({ length: count }, () => []);
    this.typedArrayBytes =
      this.headers.byteLength +
      this.metrics.byteLength +
      this.metricU64.byteLength +
      this.metricStatus.byteLength +
      this.timings.byteLength +
      this.timingRaw.byteLength +
      this.timingStatus.byteLength +
      this.timingHasRaw.byteLength +
      this.clockIds.byteLength;
  }

  private internClock(domain: string): number {
    const existing = this.clockIndex.get(domain);
    if (existing !== undefined) {
      return existing;
    }
    if (this.clockTable.length >= 255) {
      throw new RangeError("Too many unique clock domains in FrameStore");
    }
    const id = this.clockTable.length + 1;
    this.clockTable.push(domain);
    this.clockIndex.set(domain, id);
    return id;
  }

  private clockAt(sample: number): string | null {
    const id = this.clockIds[sample]!;
    return id === 0 ? null : (this.clockTable[id - 1] ?? null);
  }

  private setMetricReason(sample: number, reason: string | null): void {
    if (reason === null) {
      this.metricReasons.delete(sample);
    } else {
      this.metricReasons.set(sample, reason);
    }
  }

  private setTimingReason(sample: number, reason: string | null): void {
    if (reason === null) {
      this.timingReasons.delete(sample);
    } else {
      this.timingReasons.set(sample, reason);
    }
  }

  get revision(): number {
    return this.publication;
  }
  get rejectedCallbacks(): number {
    return this.rejected;
  }
  get retainedFrameCount(): number {
    return this.captureCount;
  }

  begin(
    key: FrameKey,
    context: FrameContext,
    profile: PreparedProfile,
    at: number,
    capture: boolean
  ): FrameHandle {
    if (key.sessionId !== this.sessionId || profile.metrics.length > this.budget.metricsPerFrame) {
      throw new Error("Invalid frame session or metric budget");
    }
    for (const name of CONTEXT_SERIAL_FIELDS) {
      const value = context[name];
      if (value !== null) {
        assertSerial(value, name);
      }
    }
    finiteTime(at);
    if (context.submissionSerial !== null) {
      throw new Error("New attempt is not submitted");
    }
    let slot: number;
    if (capture) {
      if (
        this.frozenCapture ||
        this.captureCount === this.budget.captureFrames ||
        this.captureCursor >= this.captureReservations
      ) {
        throw new Error("Capture storage is full, unreserved, or frozen");
      }
      slot = this.budget.liveFrames + this.captureCursor++;
      this.captureCount++;
    } else {
      slot = this.liveCursor;
      if (this.get(slot, H.Open) === 1) {
        throw new Error("Cannot reuse an open attempt slot");
      }
      this.liveCursor = (slot + 1) % this.budget.liveFrames;
    }
    const generation = incrementSerial(this.get(slot, H.Generation));
    const base = slot * H.Count;
    this.headers.fill(0, base, base + H.Count);
    this.put(slot, H.Attempt, key.attemptSerial);
    this.put(slot, H.Epoch, key.deviceEpoch);
    this.put(slot, H.Generation, generation);
    this.put(slot, H.RendererIndex, context.rendererFrameIndex);
    this.put(slot, H.Submission, -1);
    this.put(slot, H.Topology, context.topologyId ?? -1);
    this.put(slot, H.Config, context.configRevision);
    this.put(slot, H.Output, context.outputRevision);
    this.put(slot, H.TemporalRevision, context.temporalRevision);
    this.put(slot, H.TemporalIndex, context.temporalFrameIndex ?? -1);
    this.put(slot, H.Begin, at);
    this.put(slot, H.End, -1);
    this.put(slot, H.Issued, -1);
    this.put(slot, H.Completed, -1);
    this.put(slot, H.Open, 1);
    this.jobIds[slot]!.length = 0;
    this.observationIds[slot]!.length = 0;
    this.put(slot, H.Outcome, 3);
    this.profiles[slot] = profile;
    this.frameReasons[slot] = null;
    this.put(slot, H.MetricCount, profile.metrics.length);
    for (let index = 0; index < profile.metrics.length; index++) {
      const selection = profile.metrics[index]!;
      const sample = this.metricOffset(slot, index);
      this.metrics[sample * M.Count + M.Catalog] = selection.metric;
      this.metrics[sample * M.Count + M.Observed] = at;
      this.metrics[sample * M.Count + M.Serial] = this.nextSample = incrementSerial(this.nextSample);
      const status =
        selection.capability === "supported"
          ? (key.attemptSerial - 1) % selection.everyAttempts === 0
            ? "pending"
            : "not-sampled"
          : selection.capability;
      this.metricStatus[sample] = SAMPLE_STATUSES.indexOf(status);
      this.setMetricReason(sample, boundedText(selection.reason));
      if (status === "pending") {
        this.put(slot, H.Pending, this.get(slot, H.Pending) + 1);
      }
    }
    this.publish(slot);
    const handle = Object.freeze({ ...key, slot, generation });
    if (capture) {
      this.captureHandles.push(handle);
    }
    return handle;
  }

  matches(handle: FrameHandle): boolean {
    return (
      handle.sessionId === this.sessionId &&
      Number.isInteger(handle.slot) &&
      handle.slot >= 0 &&
      handle.slot < this.profiles.length &&
      this.profiles[handle.slot] !== null &&
      this.get(handle.slot, H.Generation) === handle.generation &&
      this.get(handle.slot, H.Attempt) === handle.attemptSerial &&
      this.get(handle.slot, H.Epoch) === handle.deviceEpoch
    );
  }

  metricTicket(handle: FrameHandle, metric: number): AsyncSampleTicket | null {
    if (!this.matches(handle) || this.get(handle.slot, H.Open) !== 1) {
      return null;
    }
    const selectedIndex = this.profiles[handle.slot]!.metricSlots.get(metric);
    if (selectedIndex === undefined) {
      return null;
    }
    const sample = this.metricOffset(handle.slot, selectedIndex);
    return this.metricStatus[sample] === 1
      ? Object.freeze({
          ...handle,
          kind: "metric",
          index: selectedIndex,
          sampleSerial: this.metrics[sample * M.Count + M.Serial]!,
          producer: this.catalog.metrics[metric]!.owner
        })
      : null;
  }

  recordMetric(
    handle: FrameHandle,
    metric: number,
    status: SampleStatus,
    value: SampleValue,
    reason: string | null,
    at: number
  ): void {
    this.require(handle);
    if (this.get(handle.slot, H.Open) !== 1) {
      throw new Error("Cannot record a metric after frame end");
    }
    const descriptor = this.catalog.metrics[metric]!;
    if (descriptor.origin === "gpu" && status === "available") {
      throw new Error("GPU values require an issued async ticket");
    }
    validateSample(descriptor.scalar, status, value, reason);
    finiteTime(at);
    boundedText(reason);
    const ticket = this.metricTicket(handle, metric);
    if (!ticket) {
      return;
    }
    if (status === "pending") {
      return;
    }
    const sample = this.metricOffset(handle.slot, ticket.index);
    if (status === "available") {
      if (descriptor.scalar === "u64") {
        this.metricU64[sample] = BigInt(value as string);
      } else {
        this.metrics[sample * M.Count + M.Value] = value as number;
      }
    }
    this.metricStatus[sample] = SAMPLE_STATUSES.indexOf(status);
    this.put(handle.slot, H.Pending, this.get(handle.slot, H.Pending) - 1);
    this.setMetricReason(sample, reason);
    this.metrics[sample * M.Count + M.Observed] = at;
    this.publish(handle.slot);
  }

  timingTicket(
    handle: FrameHandle,
    timing: Omit<CapturedTiming, "status" | "durationMs" | "rawStartNs" | "rawEndNs" | "reason">
  ): AsyncSampleTicket | null {
    if (!this.matches(handle) || this.get(handle.slot, H.Open) !== 1) {
      return null;
    }
    const index = this.get(handle.slot, H.TimingCount);
    if (index >= this.budget.spansPerFrame) {
      this.put(handle.slot, H.Dropped, this.get(handle.slot, H.Dropped) + 1);
      this.publish(handle.slot);
      return null;
    }
    const descriptor = this.catalog.scope(timing.scopeId);
    assertSerial(timing.occurrence, "scope occurrence");
    finiteTime(timing.observedAtHostMs);
    boundedText(timing.clockDomain);
    if (timing.parentTimingIndex !== null) {
      const parent = timing.parentTimingIndex;
      if (
        !Number.isInteger(parent) ||
        parent < 0 ||
        parent >= index ||
        this.clockAt(this.timingOffset(handle.slot, parent)) !== timing.clockDomain
      ) {
        throw new Error("Invalid timing parent or clock domain");
      }
    }
    if (timing.startMs !== null) {
      finiteTime(timing.startMs);
    }
    const sample = this.timingOffset(handle.slot, index);
    const base = sample * T.Count;
    this.timings[base + T.Scope] = timing.scopeId;
    this.timings[base + T.Occurrence] = timing.occurrence;
    this.timings[base + T.Topology] = timing.topologyId ?? -1;
    this.timings[base + T.Pass] = timing.passId ?? -1;
    this.timings[base + T.Parent] = timing.parentTimingIndex ?? -1;
    this.timings[base + T.Start] = timing.startMs ?? -1;
    this.timings[base + T.Observed] = timing.observedAtHostMs;
    this.timings[base + T.Serial] = this.nextSample = incrementSerial(this.nextSample);
    this.timingStatus[sample] = 1;
    this.timingHasRaw[sample] = 0;
    this.setTimingReason(sample, null);
    this.clockIds[sample] = this.internClock(timing.clockDomain);
    this.put(handle.slot, H.TimingCount, index + 1);
    this.put(handle.slot, H.Pending, this.get(handle.slot, H.Pending) + 1);
    this.publish(handle.slot);
    return Object.freeze({
      ...handle,
      kind: "timing",
      index,
      sampleSerial: this.nextSample,
      producer: descriptor.owner
    });
  }

  issued(handle: FrameHandle, submission: IssuedSubmission): void {
    this.require(handle);
    assertSerial(submission.serial, "issued serial");
    finiteTime(submission.issuedAtHostMs);
    if (
      submission.deviceEpoch !== handle.deviceEpoch ||
      this.get(handle.slot, H.Submission) !== -1 ||
      this.get(handle.slot, H.Open) !== 1
    ) {
      throw new Error("Invalid issued submission for attempt");
    }
    this.put(handle.slot, H.Submission, submission.serial);
    this.put(handle.slot, H.Issued, submission.issuedAtHostMs);
    this.publish(handle.slot);
  }

  bind(ticket: AsyncSampleTicket, issued: IssuedSubmission): SubmittedSampleTicket {
    if (
      !this.ticketMatches(ticket) ||
      issued.deviceEpoch !== ticket.deviceEpoch ||
      issued.serial !== this.get(ticket.slot, H.Submission)
    ) {
      throw new Error("Cannot bind sample to a different submission");
    }
    return Object.freeze({ ...ticket, issuedSerial: issued.serial });
  }

  timingScopeId(ticket: AsyncSampleTicket): number | null {
    return this.ticketMatches(ticket) && ticket.kind === "timing"
      ? this.timings[this.timingOffset(ticket.slot, ticket.index) * T.Count + T.Scope]!
      : null;
  }

  timingStart(ticket: AsyncSampleTicket): number | null {
    return this.ticketMatches(ticket) && ticket.kind === "timing"
      ? nullable(this.timings[this.timingOffset(ticket.slot, ticket.index) * T.Count + T.Start]!)
      : null;
  }

  isOpen(handle: FrameHandle): boolean {
    return this.matches(handle) && this.get(handle.slot, H.Open) === 1;
  }
  reserveReadback(handle: FrameHandle, bytes: number, ceiling: number): boolean {
    if (!this.isOpen(handle)) {
      return false;
    }
    assertSerial(bytes, "readback byte count");
    const used = this.get(handle.slot, H.ReadbackBytes);
    if (used + bytes > ceiling) {
      return false;
    }
    this.put(handle.slot, H.ReadbackBytes, used + bytes);
    return true;
  }
  cancelReadbackReservation(handle: FrameHandle, bytes: number): void {
    if (this.matches(handle)) {
      this.put(handle.slot, H.ReadbackBytes, this.get(handle.slot, H.ReadbackBytes) - bytes);
    }
  }

  completeMetric(
    ticket: AsyncSampleTicket,
    status: SampleStatus,
    value: SampleValue,
    reason: string | null,
    at: number
  ): boolean {
    if (
      !this.ticketMatches(ticket) ||
      ticket.kind !== "metric" ||
      (!this.submissionMatches(ticket) &&
        !(status !== "available" && this.get(ticket.slot, H.Submission) === -1))
    ) {
      this.rejected++;
      return false;
    }
    const sample = this.metricOffset(ticket.slot, ticket.index);
    const descriptor = this.catalog.metrics[this.metrics[sample * M.Count + M.Catalog]!]!;
    validateSample(descriptor.scalar, status, value, reason);
    if (status === "pending") {
      throw new Error("A completion must be terminal");
    }
    finiteTime(at);
    boundedText(reason);
    if (status === "available") {
      if (descriptor.scalar === "u64") {
        this.metricU64[sample] = BigInt(value as string);
      } else {
        this.metrics[sample * M.Count + M.Value] = value as number;
      }
    }
    this.metricStatus[sample] = SAMPLE_STATUSES.indexOf(status);
    this.put(ticket.slot, H.Pending, this.get(ticket.slot, H.Pending) - 1);
    this.setMetricReason(sample, reason);
    this.metrics[sample * M.Count + M.Observed] = at;
    this.publish(ticket.slot);
    return true;
  }

  completeTiming(
    ticket: AsyncSampleTicket,
    status: SampleStatus,
    durationMs: number | null,
    raw: readonly [bigint, bigint] | null,
    reason: string | null,
    at: number
  ): boolean {
    if (
      !this.ticketMatches(ticket) ||
      ticket.kind !== "timing" ||
      (!this.submissionMatches(ticket) &&
        !(status !== "available" && this.get(ticket.slot, H.Submission) === -1))
    ) {
      this.rejected++;
      return false;
    }
    validateSample("f64", status, durationMs, reason);
    if (status === "pending" || (durationMs !== null && durationMs < 0)) {
      throw new Error("Invalid timing completion");
    }
    finiteTime(at);
    boundedText(reason);
    if (
      raw &&
      (raw[0] < 0n ||
        raw[1] < raw[0] ||
        raw[1] > 0xffffffffffffffffn ||
        status !== "available" ||
        durationMs !== Number(raw[1] - raw[0]) * 1e-6)
    ) {
      throw new Error("Invalid raw GPU timestamp pair");
    }
    const sample = this.timingOffset(ticket.slot, ticket.index);
    this.timings[sample * T.Count + T.Duration] = durationMs ?? 0;
    this.timings[sample * T.Count + T.Observed] = at;
    this.timingStatus[sample] = SAMPLE_STATUSES.indexOf(status);
    this.put(ticket.slot, H.Pending, this.get(ticket.slot, H.Pending) - 1);
    this.setTimingReason(sample, reason);
    if (raw) {
      this.timingHasRaw[sample] = 1;
      this.timingRaw[sample * 2] = raw[0];
      this.timingRaw[sample * 2 + 1] = raw[1];
    }
    this.publish(ticket.slot);
    return true;
  }

  end(handle: FrameHandle, outcome: CapturedFrame["outcome"], at: number): void {
    this.require(handle);
    finiteTime(at);
    if (this.get(handle.slot, H.Open) !== 1 || at < this.get(handle.slot, H.Begin)) {
      throw new Error("Attempt is closed or CPU end predates begin");
    }
    const submitted = this.get(handle.slot, H.Submission) !== -1;
    if ((outcome === "submitted" || outcome === "submitted-with-error") !== submitted) {
      throw new Error("Attempt outcome disagrees with issued submission");
    }
    this.put(handle.slot, H.End, at);
    this.put(handle.slot, H.Open, 0);
    this.put(handle.slot, H.Outcome, OUTCOMES.indexOf(outcome));
    if (!submitted) {
      this.terminatePending(handle, "invalid", outcome, at);
    }
    this.publish(handle.slot);
  }

  observeCompletion(handle: FrameHandle, issuedSerial: number, at: number): boolean {
    if (
      !this.matches(handle) ||
      this.isFrozen(handle.slot) ||
      this.get(handle.slot, H.Submission) !== issuedSerial ||
      this.get(handle.slot, H.Completed) !== -1
    ) {
      return false;
    }
    finiteTime(at);
    this.put(handle.slot, H.Completed, at);
    this.publish(handle.slot);
    return true;
  }

  interrupt(
    handle: FrameHandle,
    at: number,
    reason = "interrupted",
    status: "invalid" | "dropped" | "unavailable" = "invalid"
  ): void {
    if (!this.matches(handle) || this.get(handle.slot, H.Open) !== 1) {
      return;
    }
    const submitted = this.get(handle.slot, H.Submission) !== -1;
    this.put(handle.slot, H.End, at);
    this.put(handle.slot, H.Open, 0);
    this.put(handle.slot, H.Outcome, submitted ? 2 : 3);
    this.terminatePending(handle, status, reason, at);
    this.publish(handle.slot);
  }

  terminatePending(
    handle: FrameHandle,
    status: "invalid" | "dropped" | "unavailable",
    reason: string,
    at: number
  ): void {
    if (!this.matches(handle) || this.isFrozen(handle.slot)) {
      return;
    }
    boundedText(reason);
    finiteTime(at);
    if (this.get(handle.slot, H.Pending) === 0) {
      return;
    }
    for (let index = 0; index < this.get(handle.slot, H.MetricCount); index++) {
      const sample = this.metricOffset(handle.slot, index);
      if (this.metricStatus[sample] === 1) {
        this.metricStatus[sample] = SAMPLE_STATUSES.indexOf(status);
        this.setMetricReason(sample, reason);
        this.metrics[sample * M.Count + M.Observed] = at;
      }
    }
    for (let index = 0; index < this.get(handle.slot, H.TimingCount); index++) {
      const sample = this.timingOffset(handle.slot, index);
      if (this.timingStatus[sample] === 1) {
        this.timingStatus[sample] = SAMPLE_STATUSES.indexOf(status);
        this.setTimingReason(sample, reason);
        this.timings[sample * T.Count + T.Observed] = at;
      }
    }
    this.put(handle.slot, H.Pending, 0);
    this.publish(handle.slot);
  }

  isSettled(handle: FrameHandle): boolean {
    return (
      this.matches(handle) && this.get(handle.slot, H.Open) === 0 && this.get(handle.slot, H.Pending) === 0
    );
  }

  snapshot(handle: FrameHandle): CapturedFrame | null {
    if (!this.matches(handle)) {
      return null;
    }
    const slot = handle.slot;
    const key = this.key(slot);
    const profile = this.profiles[slot]!;
    const result: CapturedFrame = {
      key,
      context: {
        rendererFrameIndex: this.get(slot, H.RendererIndex),
        submissionSerial: nullable(this.get(slot, H.Submission)),
        topologyId: nullable(this.get(slot, H.Topology)),
        configRevision: this.get(slot, H.Config),
        outputRevision: this.get(slot, H.Output),
        temporalRevision: this.get(slot, H.TemporalRevision),
        temporalFrameIndex: nullable(this.get(slot, H.TemporalIndex))
      },
      revision: this.get(slot, H.Revision),
      outcome: OUTCOMES[this.get(slot, H.Outcome)]!,
      finalization: this.isSettled(handle) ? "complete" : "partial",
      cpuBeginMs: this.get(slot, H.Begin),
      cpuEndMs: nullable(this.get(slot, H.End)),
      issuedAtHostMs: nullable(this.get(slot, H.Issued)),
      completionObservedAtHostMs: nullable(this.get(slot, H.Completed)),
      samplingProfileId: profile.descriptor.id,
      experimentProfileId: profile.descriptor.experimentId,
      timings: [],
      metrics: [],
      observationIds: [...this.observationIds[slot]!],
      jobIds: [...this.jobIds[slot]!],
      incompleteReasons: [
        ...(this.get(slot, H.Dropped) > 0 ? ["span-capacity-exceeded"] : []),
        ...(this.frameReasons[slot] ? [this.frameReasons[slot]!] : [])
      ]
    };
    for (let index = 0; index < this.get(slot, H.MetricCount); index++) {
      const sample = this.metricOffset(slot, index);
      const descriptor = this.catalog.metrics[this.metrics[sample * M.Count + M.Catalog]!]!;
      const status = SAMPLE_STATUSES[this.metricStatus[sample]!]!;
      result.metrics.push({
        metricId: descriptor.id,
        source: { kind: "frame", key },
        status,
        value:
          status !== "available"
            ? null
            : descriptor.scalar === "u64"
              ? this.metricU64[sample]!.toString()
              : this.metrics[sample * M.Count + M.Value]!,
        reason: this.metricReasons.get(sample) ?? null,
        observedAtHostMs: this.metrics[sample * M.Count + M.Observed]!
      });
    }
    for (let index = 0; index < this.get(slot, H.TimingCount); index++) {
      const sample = this.timingOffset(slot, index);
      const base = sample * T.Count;
      const status = SAMPLE_STATUSES[this.timingStatus[sample]!]!;
      result.timings.push({
        scopeId: this.timings[base + T.Scope]!,
        occurrence: this.timings[base + T.Occurrence]!,
        topologyId: nullable(this.timings[base + T.Topology]!),
        passId: nullable(this.timings[base + T.Pass]!),
        parentTimingIndex: nullable(this.timings[base + T.Parent]!),
        clockDomain: this.clockAt(sample)!,
        status,
        startMs: status === "available" ? nullable(this.timings[base + T.Start]!) : null,
        durationMs: status === "available" ? this.timings[base + T.Duration]! : null,
        rawStartNs: this.timingHasRaw[sample] ? this.timingRaw[sample * 2]!.toString() : null,
        rawEndNs: this.timingHasRaw[sample] ? this.timingRaw[sample * 2 + 1]!.toString() : null,
        observedAtHostMs: this.timings[base + T.Observed]!,
        reason: this.timingReasons.get(sample) ?? null
      });
    }
    return result;
  }

  /** Cold bounded rail query: no metric/timing snapshots or raw timestamp strings. */
  overviews(limit: number, captureOnly = false, offset = 0): FrameOverview[] {
    const handles = this.handles(captureOnly);
    const end = Math.max(0, handles.length - offset);
    return handles.slice(Math.max(0, end - limit), end).map((handle) => {
      const slot = handle.slot;
      let commandMs: number | null = null;
      let sum = 0,
        count = 0,
        complete = this.get(slot, H.Dropped) === 0 && this.frameReasons[slot] === null;
      for (let index = 0; index < this.get(slot, H.TimingCount); index++) {
        const sample = this.timingOffset(slot, index),
          base = sample * T.Count;
        const scope = this.catalog.scope(this.timings[base + T.Scope]!);
        if (scope.id === 227 && SAMPLE_STATUSES[this.timingStatus[sample]!] === "available") {
          commandMs = this.timings[base + T.Duration]!;
        }
        if (scope.domain !== "gpu" || scope.role !== "production") {
          continue;
        }
        const parentIndex = this.timings[base + T.Parent]!;
        if (parentIndex >= 0) {
          const parentBase = this.timingOffset(slot, parentIndex) * T.Count;
          if (this.catalog.scope(this.timings[parentBase + T.Scope]!).domain === "gpu") {
            continue;
          }
        }
        count++;
        complete &&= SAMPLE_STATUSES[this.timingStatus[sample]!] === "available";
        sum += this.timings[base + T.Duration]!;
      }
      return {
        key: this.key(slot),
        topologyId: nullable(this.get(slot, H.Topology)),
        revision: this.get(slot, H.Revision),
        attemptWallMs: this.get(slot, H.End) < 0 ? null : this.get(slot, H.End) - this.get(slot, H.Begin),
        gpuScopeSumMs: count && complete ? sum : null,
        gpuCommandMs: commandMs,
        pending: this.get(slot, H.Pending),
        dropped: this.get(slot, H.Dropped),
        open: this.get(slot, H.Open) !== 0
      };
    });
  }

  snapshotKey(key: FrameKey): CapturedFrame | null {
    if (key.sessionId !== this.sessionId) {
      return null;
    }
    for (let slot = 0; slot < this.profiles.length; slot++) {
      if (
        this.profiles[slot] &&
        this.get(slot, H.Attempt) === key.attemptSerial &&
        this.get(slot, H.Epoch) === key.deviceEpoch
      ) {
        return this.snapshot({ ...key, slot, generation: this.get(slot, H.Generation) });
      }
    }
    return null;
  }

  handles(captureOnly = false): FrameHandle[] {
    const result: FrameHandle[] = [];
    if (captureOnly) {
      return [...this.captureHandles];
    }
    for (let slot = 0; slot < this.budget.liveFrames; slot++) {
      if (this.profiles[slot]) {
        result.push(Object.freeze({ ...this.key(slot), slot, generation: this.get(slot, H.Generation) }));
      }
    }
    result.push(...this.captureHandles);
    result.sort((a, b) => a.attemptSerial - b.attemptSerial);
    return result;
  }

  freezeCapture(): void {
    this.frozenCapture = true;
  }
  reserveCaptureFrames(count: number): void {
    if (
      this.frozenCapture ||
      this.captureCount !== 0 ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > this.budget.captureFrames
    ) {
      throw new RangeError("Invalid capture frame reservation");
    }
    this.captureReservations = count;
    this.captureCursor = 0;
    this.captureHandles.length = 0;
  }
  releaseCapture(): void {
    for (let slot = this.budget.liveFrames; slot < this.profiles.length; slot++) {
      this.profiles[slot] = null;
      this.frameReasons[slot] = null;
      this.jobIds[slot]!.length = 0;
      this.observationIds[slot]!.length = 0;
    }
    const liveMetricEnd = this.budget.liveFrames * this.budget.metricsPerFrame;
    const liveTimingEnd = this.budget.liveFrames * this.budget.spansPerFrame;
    for (const k of this.metricReasons.keys()) {
      if (k >= liveMetricEnd) this.metricReasons.delete(k);
    }
    for (const k of this.timingReasons.keys()) {
      if (k >= liveTimingEnd) this.timingReasons.delete(k);
    }
    this.clockIds.fill(0, liveTimingEnd);
    this.captureCount = 0;
    this.captureCursor = 0;
    this.captureReservations = 0;
    this.captureHandles.length = 0;
    this.frozenCapture = false;
    this.publication = incrementSerial(this.publication);
  }
  clearLive(): void {
    let changed = false;
    for (let slot = 0; slot < this.budget.liveFrames; slot++) {
      if (this.profiles[slot]) {
        changed = true;
      }
      this.profiles[slot] = null;
      this.frameReasons[slot] = null;
      this.jobIds[slot]!.length = 0;
      this.observationIds[slot]!.length = 0;
    }
    if (!changed) {
      return;
    }
    const liveMetricEnd = this.budget.liveFrames * this.budget.metricsPerFrame;
    const liveTimingEnd = this.budget.liveFrames * this.budget.spansPerFrame;
    for (const k of this.metricReasons.keys()) {
      if (k < liveMetricEnd) this.metricReasons.delete(k);
    }
    for (const k of this.timingReasons.keys()) {
      if (k < liveTimingEnd) this.timingReasons.delete(k);
    }
    this.clockIds.fill(0, 0, liveTimingEnd);
    this.publication = incrementSerial(this.publication);
  }

  hasUnsettledLive(): boolean {
    for (let slot = 0; slot < this.budget.liveFrames; slot++) {
      if (this.profiles[slot] && (this.get(slot, H.Open) === 1 || this.get(slot, H.Pending) > 0)) {
        return true;
      }
    }
    return false;
  }
  hasOpenAttempts(): boolean {
    for (let slot = 0; slot < this.profiles.length; slot++) {
      if (this.profiles[slot] && this.get(slot, H.Open) === 1) {
        return true;
      }
    }
    return false;
  }
  markIncomplete(handle: FrameHandle, reason: string): void {
    this.require(handle);
    boundedText(reason);
    if (!this.isOpen(handle)) {
      throw new Error("Incomplete reason needs an open attempt");
    }
    this.frameReasons[handle.slot] ??= reason;
    this.publish(handle.slot);
  }
  directoryReferences(): {
    topologies: Set<number>;
    configurations: Set<number>;
    jobs: Set<number>;
    observations: Set<number>;
  } {
    const topologies = new Set<number>(),
      configurations = new Set<number>();
    const jobs = new Set<number>(),
      observations = new Set<number>();
    for (let slot = 0; slot < this.profiles.length; slot++) {
      if (!this.profiles[slot]) {
        continue;
      }
      configurations.add(this.get(slot, H.Config));
      for (const id of this.jobIds[slot]!) {
        jobs.add(id);
      }
      for (const id of this.observationIds[slot]!) {
        observations.add(id);
      }
      for (let i = 0; i < this.get(slot, H.TimingCount); i++) {
        const id = this.timings[this.timingOffset(slot, i) * T.Count + T.Topology]!;
        if (id >= 0) {
          topologies.add(id);
        }
      }
      const topology = this.get(slot, H.Topology);
      if (topology >= 0) {
        topologies.add(topology);
      }
    }
    return { topologies, configurations, jobs, observations };
  }

  attach(handle: FrameHandle, kind: "job" | "observation", id: number): void {
    this.require(handle);
    if (this.isFrozen(handle.slot)) {
      throw new Error("Capture is frozen");
    }
    const ids = kind === "job" ? this.jobIds[handle.slot]! : this.observationIds[handle.slot]!;
    const capacity = kind === "job" ? this.budget.maxJobs : this.budget.maxObservations;
    if (ids.includes(id)) {
      return;
    }
    if (ids.length >= capacity) {
      throw new RangeError("Frame relation capacity exceeded");
    }
    ids.push(id);
    this.publish(handle.slot);
  }

  getAttemptOutcome(handle: FrameHandle): CapturedFrame["outcome"] | null {
    return this.matches(handle) ? OUTCOMES[this.get(handle.slot, H.Outcome)]! : null;
  }

  associateTopology(handle: FrameHandle, topologyId: number): void {
    this.require(handle);
    if (!this.isOpen(handle)) {
      throw new Error("Topology association needs an open attempt");
    }
    const previous = this.get(handle.slot, H.Topology);
    // Context retains the primary graph; each timing carries its actual graph.
    if (previous === -1) {
      this.put(handle.slot, H.Topology, topologyId);
    }
    this.publish(handle.slot);
  }
  associateTemporal(handle: FrameHandle, revision: number, index: number): void {
    this.require(handle);
    assertSerial(revision, "temporal revision");
    assertSerial(index, "temporal index");
    if (!this.isOpen(handle)) {
      throw new Error("Temporal context needs an open attempt");
    }
    this.put(handle.slot, H.TemporalRevision, revision);
    this.put(handle.slot, H.TemporalIndex, index);
    this.publish(handle.slot);
  }

  getContext(handle: FrameHandle): FrameContext | null {
    if (!this.matches(handle)) {
      return null;
    }
    const slot = handle.slot;
    return {
      rendererFrameIndex: this.get(slot, H.RendererIndex),
      submissionSerial: nullable(this.get(slot, H.Submission)),
      topologyId: nullable(this.get(slot, H.Topology)),
      configRevision: this.get(slot, H.Config),
      outputRevision: this.get(slot, H.Output),
      temporalRevision: this.get(slot, H.TemporalRevision),
      temporalFrameIndex: nullable(this.get(slot, H.TemporalIndex))
    };
  }

  profileId(handle: FrameHandle): string | null {
    return this.matches(handle) ? this.profiles[handle.slot]!.descriptor.id : null;
  }

  private key(slot: number): FrameKey {
    return {
      sessionId: this.sessionId,
      deviceEpoch: this.get(slot, H.Epoch),
      attemptSerial: this.get(slot, H.Attempt)
    };
  }
  private ticketMatches(ticket: AsyncSampleTicket): boolean {
    if (
      !this.matches(ticket) ||
      this.isFrozen(ticket.slot) ||
      !Number.isInteger(ticket.index) ||
      ticket.index < 0
    ) {
      return false;
    }
    if (ticket.kind === "metric") {
      if (ticket.index >= this.get(ticket.slot, H.MetricCount)) {
        return false;
      }
      const sample = this.metricOffset(ticket.slot, ticket.index);
      return (
        this.metricStatus[sample] === 1 &&
        this.metrics[sample * M.Count + M.Serial] === ticket.sampleSerial &&
        this.catalog.metrics[this.metrics[sample * M.Count + M.Catalog]!]!.owner === ticket.producer
      );
    }
    if (ticket.index >= this.get(ticket.slot, H.TimingCount)) {
      return false;
    }
    const sample = this.timingOffset(ticket.slot, ticket.index);
    return (
      this.timingStatus[sample] === 1 &&
      this.timings[sample * T.Count + T.Serial] === ticket.sampleSerial &&
      this.catalog.scope(this.timings[sample * T.Count + T.Scope]!).owner === ticket.producer
    );
  }
  private submissionMatches(ticket: AsyncSampleTicket): boolean {
    const descriptor =
      ticket.kind === "metric"
        ? this.catalog.metrics[
            this.metrics[this.metricOffset(ticket.slot, ticket.index) * M.Count + M.Catalog]!
          ]!
        : this.catalog.scope(this.timings[this.timingOffset(ticket.slot, ticket.index) * T.Count + T.Scope]!);
    const isGpu = "origin" in descriptor ? descriptor.origin === "gpu" : descriptor.domain === "gpu";
    return (
      !isGpu || ("issuedSerial" in ticket && ticket.issuedSerial === this.get(ticket.slot, H.Submission))
    );
  }
  private isFrozen(slot: number): boolean {
    return this.frozenCapture && slot >= this.budget.liveFrames;
  }
  private require(handle: FrameHandle): void {
    if (!this.matches(handle)) {
      throw new Error("Expired frame receipt");
    }
  }
  private get(slot: number, column: H): number {
    return this.headers[slot * H.Count + column]!;
  }
  private put(slot: number, column: H, value: number): void {
    this.headers[slot * H.Count + column] = value;
  }
  private metricOffset(slot: number, index: number): number {
    return slot * this.budget.metricsPerFrame + index;
  }
  private timingOffset(slot: number, index: number): number {
    return slot * this.budget.spansPerFrame + index;
  }
  private publish(slot: number): void {
    this.put(slot, H.Revision, incrementSerial(this.get(slot, H.Revision)));
    this.publication = incrementSerial(this.publication);
  }
}

export function finiteTime(value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError("Invalid host time");
  }
}
function nullable(value: number): number | null {
  return value < 0 ? null : value;
}
const CONTEXT_SERIAL_FIELDS = [
  "rendererFrameIndex",
  "submissionSerial",
  "topologyId",
  "configRevision",
  "outputRevision",
  "temporalRevision",
  "temporalFrameIndex"
] as const;
function boundedText(value: string | null): string | null {
  if (value !== null && (typeof value !== "string" || value.length > REASON_LIMIT)) {
    throw new RangeError("Diagnostic text exceeds budget");
  }
  return value;
}
