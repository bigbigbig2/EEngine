import { GPUFrameTimingRing, type GPUFrameTimingSession } from "../framegraph/GPUFrameTiming.js";
import type { GPUTimerTimestampWrites } from "../framegraph/GPUTimer.js";
import type { FrameHandle, IssuedSubmission } from "./FrameIdentity.js";
import type { AsyncSampleTicket } from "./FrameStore.js";
import type { CapturedTiming } from "./CaptureSchema.js";
import type { DevToolsRuntime } from "./DevToolsRuntime.js";

export type GpuNativeScope = Omit<
  CapturedTiming,
  "status" | "durationMs" | "rawStartNs" | "rawEndNs" | "reason" | "observedAtHostMs"
>;

/** Uses the existing query/page/ring owner. It owns no query sets or GPU buffers. */
export class GpuTimingRuntime {
  constructor(
    private readonly runtime: DevToolsRuntime,
    private readonly ring: GPUFrameTimingRing
  ) {}

  prepare(): void {
    this.ring.prepare();
  }

  beginFrame(frame: FrameHandle): GpuTimingFrame {
    if (!this.ring.isPrepared) {
      throw new Error("Prepare query pages outside the render loop");
    }
    return new GpuTimingFrame(
      this.runtime,
      frame,
      this.runtime.gpuIntervalLimit(frame) > 0 ? this.ring.acquire("native") : null,
      this.ring.timestampSupported ? "query-ring-full" : "timestamp-query-unavailable"
    );
  }
}

export class GpuTimingFrame {
  private readonly tickets: (AsyncSampleTicket | null)[];
  private issued: IssuedSubmission | null = null;
  private resolved = false;
  private reading = false;
  private intervals = 0;
  private commandWrites: GPUTimerTimestampWrites | undefined;
  private markerPasses = 0;
  private begun = false;

  constructor(
    private readonly runtime: DevToolsRuntime,
    readonly frame: FrameHandle,
    private readonly session: GPUFrameTimingSession | null,
    private readonly unavailableReason: string
  ) {
    this.tickets = new Array(session?.intervalBudget ?? 0).fill(null);
    session?.bindSourceReceipt(frame);
  }

  /** Explicit command-span profiles include copies/clears between two markers.
   * Reserve the pair first so a saturated native-scope budget cannot lose it. */
  begin(encoder: GPUCommandEncoder): void {
    if (this.begun || this.resolved) {
      throw new Error("GPU command timing has already begun or ended");
    }
    this.begun = true;
    if (!this.runtime.frameProfile(this.frame)?.groups.includes("command-span")) {
      return;
    }
    this.commandWrites = this.writes(
      {
        scopeId: 227,
        occurrence: 0,
        topologyId: null,
        passId: null,
        parentTimingIndex: null,
        clockDomain: this.frame.sessionId + "/device-" + this.frame.deviceEpoch,
        startMs: null
      },
      "compute"
    );
    if (this.commandWrites) {
      encoder
        .beginComputePass({
          label: "DevTools/command span begin",
          timestampWrites: {
            querySet: this.commandWrites.querySet,
            beginningOfPassWriteIndex: this.commandWrites.beginningOfPassWriteIndex
          }
        })
        .end();
      this.markerPasses++;
    }
  }

  writes(scope: GpuNativeScope, type: "compute" | "render"): GPUTimerTimestampWrites | undefined {
    if (this.resolved) {
      throw new Error("GPU timing encoding has ended");
    }
    if (!this.runtime.isGpuScopeSelected(this.frame, scope.scopeId)) {
      return undefined;
    }
    const ticket = this.runtime.requestGpuTiming(this.frame, {
      ...scope,
      observedAtHostMs: this.runtime.now()
    });
    if (!ticket) {
      return undefined;
    }
    if (!this.session || this.intervals >= this.runtime.gpuIntervalLimit(this.frame)) {
      this.runtime.completeGpuTiming(
        ticket,
        null,
        null,
        this.unavailableReason === "timestamp-query-unavailable" ? "unavailable" : "dropped",
        this.session ? "query-profile-capacity-exceeded" : this.unavailableReason
      );
      return undefined;
    }
    if (!this.runtime.reserveGpuReadback(this.frame, 16)) {
      this.runtime.completeGpuTiming(ticket, null, null, "dropped", "readback-profile-capacity-exceeded");
      return undefined;
    }
    const writes = this.session.writes(this.runtime.catalog.scope(scope.scopeId).name, type);
    if (!writes) {
      this.runtime.cancelGpuReadbackReservation(this.frame, 16);
      this.runtime.completeGpuTiming(ticket, null, null, "dropped", "query-page-capacity-exceeded");
      return undefined;
    }
    this.tickets[writes.intervalIndex] = ticket;
    this.intervals++;
    return writes;
  }

  resolve(encoder: GPUCommandEncoder): void {
    if (this.resolved) {
      throw new Error("GPU timing frame is already resolved");
    }
    if (this.commandWrites) {
      encoder
        .beginComputePass({
          label: "DevTools/command span end",
          timestampWrites: {
            querySet: this.commandWrites.querySet,
            endOfPassWriteIndex: this.commandWrites.endOfPassWriteIndex
          }
        })
        .end();
      this.markerPasses++;
    }
    this.session?.resolve(encoder);
    this.resolved = true;
  }

  markIssued(submission: IssuedSubmission): void {
    if (!this.resolved || this.issued || submission.deviceEpoch !== this.frame.deviceEpoch) {
      throw new Error("Invalid GPU timing submission boundary");
    }
    this.issued = Object.freeze({ ...submission });
    this.session?.markIssued(submission.deviceEpoch, submission.serial);
  }

  /** Start after submit returns. Even expired Store receipts still settle and unmap the physical slot. */
  async readback(): Promise<void> {
    const issued = this.issued;
    if (!issued || this.reading) {
      throw new Error("Timing readback needs one issued submission");
    }
    this.reading = true;
    if (!this.session) {
      return;
    }
    let results;
    try {
      results = await this.session.download();
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 256) : "timestamp-map-failed";
      const status = reason.startsWith("Invalid GPU timestamp") ? "invalid" : "unavailable";
      for (const ticket of this.tickets) {
        if (ticket) {
          this.runtime.completeGpuTiming(
            { ...ticket, issuedSerial: issued.serial },
            null,
            null,
            status,
            reason
          );
        }
      }
      return;
    }
    for (const result of results) {
      const ticket = this.tickets[result.intervalIndex];
      if (!ticket) {
        continue;
      }
      const bound = { ...ticket, issuedSerial: issued.serial };
      if (
        result.sourceReceipt !== this.frame ||
        result.deviceEpoch !== issued.deviceEpoch ||
        result.submissionSerial !== issued.serial
      ) {
        this.runtime.completeGpuTiming(bound, null, null, "invalid", "timestamp-source-identity-mismatch");
      } else {
        this.runtime.completeGpuTiming(bound, result.duration_ms, [result.start, result.end]);
      }
      this.tickets[result.intervalIndex] = null;
    }
    for (const ticket of this.tickets) {
      if (ticket) {
        this.runtime.completeGpuTiming(
          { ...ticket, issuedSerial: issued.serial },
          null,
          null,
          "dropped",
          "timestamp-result-missing"
        );
      }
    }
  }

  abort(): void {
    this.session?.abort();
    this.resolved = true;
  }
  evidence() {
    const evidence = this.session?.evidence();
    return evidence ? { ...evidence, markerPasses: this.markerPasses } : null;
  }
}
