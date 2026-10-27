import type { FrameHandle } from "./FrameIdentity.js";
import type { AsyncSampleTicket } from "./FrameStore.js";
import type { CompiledFrameGraph } from "../framegraph/FrameGraph.js";
import type { GpuCounterFieldName } from "../debug/GpuFrameCounters.js";
import type { GpuReadbackTicket } from "../debug/GpuReadbackRing.js";
import { counterByteOffset } from "../debug/GpuFrameCounters.js";
import { bindNativeScopes, enterNativePass, unbindNativeScopes } from "./NativeScopes.js";
import {
  GEOMETRY_COUNTERS,
  RendererInstrumentation,
  VSM_COUNTERS,
  RendererMetric
} from "./RendererInstrumentation.js";
import { NATIVE_SCOPE_CATALOG } from "./NativeScopeCatalog.js";

const SCOPE_CAPACITY = 1 + Math.max(...NATIVE_SCOPE_CATALOG.map((scope) => scope.id));

/** One command's producer receipts and running sums, never history or a second frame authority. */
export class CommandDiagnostics {
  private readonly sums: Float64Array;
  private readonly producedCounters = new Set<GpuCounterFieldName>();
  readonly geometryCountersEnabled: boolean;
  readonly visibilityCountersEnabled: boolean;
  private geometryProductPath: boolean | null = null;
  private readonly timer;
  private readonly counterReadback;
  private counterTicket: GpuReadbackTicket | null = null;
  private topologyId: number | null = null;
  private ended = false;
  private issuedSerial: number | null = null;
  private released = false;

  constructor(
    readonly owner: RendererInstrumentation,
    readonly frame: FrameHandle,
    private readonly encoder: GPUCommandEncoder
  ) {
    this.sums = new Float64Array(owner.metricCount);
    this.timer = owner.timing!.beginFrame(frame);
    this.counterReadback = owner.readback;
    this.geometryCountersEnabled = owner.sampleGeometryCounters(frame);
    this.visibilityCountersEnabled = owner.sampleVisibilityCounters(frame);
    owner.beginCommand();
    bindNativeScopes(encoder, {
      timing: this.timer,
      occurrences: new Uint32Array(SCOPE_CAPACITY),
      clockDomain: frame.sessionId + "/device-" + frame.deviceEpoch,
      topologyId: null,
      passId: null
    });
    if (owner.sampleCounters(frame) || this.visibilityCountersEnabled) {
      encoder.clearBuffer(owner.counterBuffer!);
    }
  }

  associateGraph(graph: CompiledFrameGraph): void {
    if (!this.owner.runtime.isAttemptOpen(this.frame)) {
      return;
    }
    this.topologyId = this.owner.topology(graph, graph.diagnostics());
    if (this.topologyId !== null) {
      this.owner.runtime.associateTopology(this.frame, this.topologyId);
    } else {
      this.owner.runtime.markIncomplete(this.frame, "topology-capacity-exceeded");
    }
  }
  setGeometryProductPath(productPath: boolean): void {
    if (this.geometryProductPath !== null && this.geometryProductPath !== productPath) {
      throw new Error("Geometry producer path changed within one command");
    }
    this.geometryProductPath = productPath;
  }
  temporal(revision: number, index: number): void {
    if (this.owner.runtime.isAttemptOpen(this.frame)) {
      this.owner.runtime.associateTemporal(this.frame, revision, index);
    }
  }

  beginPass(passId: number): AsyncSampleTicket | null {
    enterNativePass(this.encoder, this.topologyId, this.topologyId === null ? null : passId);
    return this.beginCpu(12, this.topologyId === null ? null : passId);
  }
  endPass(ticket: AsyncSampleTicket | null): void {
    if (ticket) {
      this.endCpu(ticket);
    }
    this.leavePass();
  }
  leavePass(): void {
    enterNativePass(this.encoder, null, null);
  }

  beginCpu(scopeId: number, passId: number | null = null): AsyncSampleTicket | null {
    if (!this.owner.runtime.isAttemptOpen(this.frame)) {
      return null;
    }
    if (scopeId === 12 && this.owner.runtime.gpuIntervalLimit(this.frame) === 0) {
      return null;
    }
    return this.owner.runtime.beginCpuScope(this.frame, scopeId, null, passId, passId ?? 0);
  }
  endCpu(ticket: AsyncSampleTicket): void {
    this.owner.runtime.endCpuScope(ticket);
  }
  add(metric: RendererMetric, value: number): void {
    this.sums[metric]! += value;
  }
  copyCounter(field: GpuCounterFieldName, source: GPUBuffer, offset: number): void {
    if (!this.owner.runtime.isAttemptOpen(this.frame)) {
      return;
    }
    const counter = VSM_COUNTERS.find((counter) => counter.field === field);
    if (!counter || !this.owner.counterBuffer || !this.owner.runtime.requestMetric(this.frame, counter.metric)) {
      return;
    }
    this.producedCounters.add(field);
    this.encoder.copyBufferToBuffer(source, offset, this.owner.counterBuffer, counterByteOffset(field), 4);
  }

  copyGeometryCounter(field: GpuCounterFieldName, source: GPUBuffer, offset: number): void {
    const counter = GEOMETRY_COUNTERS.find((counter) => counter.field === field);
    if (
      !counter ||
      !this.geometryCountersEnabled ||
      !this.owner.counterBuffer ||
      !this.owner.runtime.requestMetric(this.frame, counter.metric)
    ) {
      return;
    }
    this.producedCounters.add(field);
    this.encoder.copyBufferToBuffer(source, offset, this.owner.counterBuffer, counterByteOffset(field), 4);
  }

  resolve(encoder: GPUCommandEncoder): void {
    if (this.owner.runtime.isAttemptOpen(this.frame)) {
      if (this.geometryCountersEnabled && this.geometryProductPath !== null) {
        const commonGeometryFields: GpuCounterFieldName[] = [
          "geometryNodesTested",
          "geometryClustersAccepted",
          "geometryMeshletsSelected",
          "geometryQueueBytes",
          "geometryMeshletWorksProduced",
          "meshletQueueOverflow",
          "meshletQueueInvalid"
        ];
        const pathFields: GpuCounterFieldName[] = this.geometryProductPath
          ? ["geometryProductQueueBytes"]
          : [
              "geometryCandidateTriangles",
              "meshletQueueAttempted",
              "meshletQueueWritten",
              "meshletQueueConsumed"
            ];
        for (const field of [...commonGeometryFields, ...pathFields]) {
          this.producedCounters.add(field);
        }
        for (const counter of GEOMETRY_COUNTERS) {
          if (
            !this.producedCounters.has(counter.field) &&
            this.owner.runtime.requestMetric(this.frame, counter.metric)
          ) {
            this.owner.runtime.recordMetric(
              this.frame,
              counter.metric,
              "not-applicable",
              null,
              this.geometryProductPath
                ? "No equivalent producer on the selected Product geometry path"
                : "Product MeshletRasterWork is not used on the selected ordinary geometry path"
            );
          }
        }
      }
      for (const counter of VSM_COUNTERS) {
        if (
          !this.producedCounters.has(counter.field) &&
          this.owner.runtime.requestMetric(this.frame, counter.metric)
        ) {
          this.owner.runtime.recordMetric(
            this.frame,
            counter.metric,
            "not-applicable",
            null,
            "Selected production branch did not execute this counter producer"
          );
        }
      }
      this.counterTicket =
        this.counterReadback?.encode(encoder, this.owner.counterBuffer!, this.frame) ?? null;
    }
    this.timer.resolve(encoder);
    this.add(
      RendererMetric.ReadbackBytes,
      (this.timer.evidence()?.readbackBytes ?? 0) + (this.counterTicket ? 848 : 0)
    );
  }

  issued(submission: { serial: number; issuedAtHostMs: number }): void {
    const issued = { deviceEpoch: this.frame.deviceEpoch, ...submission };
    if (this.owner.runtime.isAttemptOpen(this.frame)) {
      this.owner.runtime.issueSubmission(this.frame, submission.serial, submission.issuedAtHostMs);
    }
    this.issuedSerial = issued.serial;
    this.timer.markIssued(issued);
    if (this.counterTicket) {
      this.counterReadback!.markIssued(this.counterTicket, issued);
    }
  }
  retain(fence: Promise<void>): void {
    this.owner.retain(fence);
    this.release();
    const serial = this.issuedSerial!;
    void fence.then(
      () => this.owner.runtime.observeCompletion(this.frame, serial),
      () => undefined
    );
  }
  readback(): void {
    unbindNativeScopes(this.encoder);
    void this.timer.readback();
  }
  abort(cause: unknown): void {
    this.timer.abort();
    if (this.counterTicket) {
      this.counterReadback!.abort(this.counterTicket, cause);
    }
    unbindNativeScopes(this.encoder);
    this.release();
  }
  end(outcome: "aborted" | "submitted" | "submitted-with-error"): void {
    if (this.ended) {
      throw new Error("Attempt diagnostics ended twice");
    }
    this.ended = true;
    if (!this.owner.runtime.isAttemptOpen(this.frame)) {
      return;
    }
    for (let metric = 0; metric < RendererMetric.VsmInvalidatedPages; metric++) {
      this.owner.runtime.recordMetric(this.frame, metric, "available", this.sums[metric]!);
    }
    this.owner.runtime.endAttempt(this.frame, outcome);
  }
  private release(): void {
    if (!this.released) {
      this.released = true;
      this.owner.releaseCommand();
    }
  }
}
