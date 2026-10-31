import type { FrameHandle } from "./FrameIdentity.js";
import type { CaptureConditions, CaptureLimits, CapturedFrame, CapturedRange } from "./CaptureSchema.js";
import { finiteTime, type FrameStore, type StoreBudget } from "./FrameStore.js";

export type CaptureState = "preparing" | "warmup" | "recording" | "draining" | "finalized" | "partial";
export interface CaptureStart {
  readonly profileId: string;
  readonly limits: CaptureLimits;
  readonly warmupSuccessfulFrames?: number;
  readonly conditions?: CaptureConditions;
}

/** Selection and Store receipts only. Sample values are never copied into Capture. */
export class CaptureSession {
  private phase: CaptureState = "preparing";
  readonly handles: FrameHandle[] = [];
  readonly options: CaptureStart;
  readonly createdAt = new Date().toISOString();
  private readonly reasons: string[] = [];
  private readonly startedAt: number;
  private phaseStartedAt: number;
  private stopAt: number | null = null;
  private finalizedAt: number | null = null;
  private warmupCompleted = 0;
  private readonly warmupTarget: number;

  constructor(
    readonly id: number,
    options: CaptureStart,
    now: number
  ) {
    finiteTime(now);
    validateCaptureLimits(options.limits);
    this.warmupTarget = options.warmupSuccessfulFrames ?? 0;
    if (!Number.isSafeInteger(this.warmupTarget) || this.warmupTarget < 0) {
      throw new RangeError("Invalid capture warmup frame target");
    }
    if (options.conditions) {
      validateCaptureConditions(options.conditions);
    }
    this.options = Object.freeze({
      ...options,
      conditions: options.conditions ? Object.freeze({ ...options.conditions }) : undefined,
      limits: Object.freeze({ ...options.limits })
    });
    this.startedAt = this.phaseStartedAt = now;
  }

  get stopReasons(): readonly string[] {
    return this.reasons.slice();
  }

  get state(): CaptureState {
    return this.phase;
  }
  get profileId(): string {
    return this.options.profileId;
  }
  get terminal(): boolean {
    return this.phase === "finalized" || this.phase === "partial";
  }
  get recordsAttempts(): boolean {
    return this.phase === "recording";
  }
  get needsAttempts(): boolean {
    return this.phase === "warmup" || this.phase === "recording";
  }

  get deadline(): number | null {
    const limits = this.options.limits;
    switch (this.phase) {
      case "preparing":
        return this.phaseStartedAt + limits.prepareTimeoutMs;
      case "warmup":
        return this.phaseStartedAt + limits.warmupTimeoutMs;
      case "recording":
        return this.phaseStartedAt + limits.maxRecordDurationMs;
      case "draining":
        return this.phaseStartedAt + limits.drainTimeoutMs;
      default:
        return null;
    }
  }

  prepared(now: number): void {
    finiteTime(now);
    if (this.phase !== "preparing") {
      throw new Error("Capture is not preparing");
    }
    this.phase = this.warmupTarget > 0 ? "warmup" : "recording";
    this.phaseStartedAt = now;
  }

  record(frame: FrameHandle): void {
    if (this.phase !== "recording" || this.handles.length >= this.options.limits.maxFrames) {
      throw new Error("Capture has no recording capacity");
    }
    this.handles.push(frame);
  }

  endAttempt(outcome: CapturedFrame["outcome"], retained: boolean, now: number): void {
    if (retained) {
      if (this.phase === "recording" && this.handles.length === this.options.limits.maxFrames) {
        this.stop("max-frames", now);
      }
    } else if (this.phase === "warmup" && outcome === "submitted") {
      this.warmupCompleted++;
      if (this.warmupCompleted === this.warmupTarget) {
        this.phase = "recording";
        this.phaseStartedAt = now;
      }
    }
  }

  stop(reason: string | null, now: number): void {
    finiteTime(now);
    if (this.terminal) {
      return;
    }
    if (reason && !this.reasons.includes(reason)) {
      if (reason.length > 256 || this.reasons.length >= 16) {
        throw new RangeError("Capture reason capacity exceeded");
      }
      this.reasons.push(reason);
    }
    if (this.phase === "draining") {
      return;
    }
    this.stopAt = now;
    this.phaseStartedAt = now;
    this.phase = "draining";
  }

  poll(now: number, store: FrameStore): boolean {
    if (this.terminal) {
      return false;
    }
    if (this.phase !== "draining" && now >= this.deadline!) {
      this.stop(
        this.phase === "preparing"
          ? "prepare-timeout"
          : this.phase === "warmup"
            ? "warmup-timeout"
            : "max-record-duration",
        now
      );
    }
    if (this.phase !== "draining") {
      return false;
    }
    let allSettled = true;
    for (const handle of this.handles) {
      if (!store.isSettled(handle)) {
        allSettled = false;
      }
    }
    if (!allSettled && now >= this.deadline!) {
      this.stop("drain-timeout", now);
      for (const handle of this.handles) {
        store.interrupt(handle, now, "drain-timeout", "dropped");
        store.terminatePending(handle, "dropped", "drain-timeout", now);
      }
      allSettled = true;
    }
    if (!allSettled) {
      return false;
    }
    this.finalizedAt = now;
    this.phase = this.reasons.every((reason) => reason === "max-frames" || reason === "max-record-duration")
      ? "finalized"
      : "partial";
    store.freezeCapture();
    return true;
  }

  range(sampling: CapturedRange["sampling"]): CapturedRange {
    if (!this.terminal) {
      throw new Error("Capture has not drained");
    }
    return {
      ...(this.options.conditions ? { conditions: { ...this.options.conditions } } : {}),
      id: this.id,
      createdAt: this.createdAt,
      state: this.phase as "finalized" | "partial",
      reasons: [...this.reasons],
      warmupSuccessfulFrames: this.warmupCompleted,
      beginHostMs: this.startedAt,
      stopHostMs: this.stopAt!,
      finalizedHostMs: this.finalizedAt!,
      frameKeys: this.handles.map(({ sessionId, deviceEpoch, attemptSerial }) => ({
        sessionId,
        deviceEpoch,
        attemptSerial
      })),
      limits: { ...this.options.limits },
      sampling
    };
  }
}

export function validateCaptureConditions(conditions: CaptureConditions): void {
  if (!conditions || typeof conditions !== "object" || Array.isArray(conditions)) {
    throw new Error("Invalid capture conditions");
  }
  for (const key of ["scene", "camera", "residency", "thermal"] as const) {
    const value = conditions[key];
    if (value !== null && (typeof value !== "string" || value.length === 0 || value.length > 2048)) {
      throw new Error("Invalid capture condition: " + key);
    }
  }
  for (const key of ["device", "driver"] as const) {
    const value = conditions[key];
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== "string" || value.length === 0 || value.length > 2048)
    ) {
      throw new Error("Invalid capture condition: " + key);
    }
  }
}

export function validateCaptureLimits(limits: CaptureLimits): void {
  for (const name of [
    "maxFrames",
    "maxBytes",
    "maxSpansPerFrame",
    "maxMetricSamplesPerFrame",
    "maxJobs",
    "maxTopologyVersions",
    "prepareTimeoutMs",
    "warmupTimeoutMs",
    "maxRecordDurationMs",
    "drainTimeoutMs"
  ] as const) {
    if (!Number.isSafeInteger(limits[name]) || limits[name] < 1) {
      throw new RangeError("Invalid capture limit: " + name);
    }
  }
}

export function captureFitsBudget(limits: CaptureLimits, budget: StoreBudget): boolean {
  return (
    limits.maxFrames <= budget.captureFrames &&
    limits.maxSpansPerFrame <= budget.spansPerFrame &&
    limits.maxMetricSamplesPerFrame <= budget.metricsPerFrame &&
    limits.maxJobs <= budget.maxJobs &&
    limits.maxTopologyVersions <= budget.maxTopologyVersions
  );
}
