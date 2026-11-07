import { WEATHER_METRICS } from "./WeatherMetrics.js";
import type { FrameHandle } from "./FrameIdentity.js";
import type { AsyncSampleTicket } from "./FrameStore.js";
import type { CompiledFrameGraph } from "../framegraph/FrameGraph.js";
import type { GpuCounterFieldName } from "../debug/GpuFrameCounters.js";
import type { GpuReadbackTicket } from "../debug/GpuReadbackRing.js";
import { counterByteOffset } from "../debug/GpuFrameCounters.js";
import {
  GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS,
  GPU_MESHLET_RASTER_WORK_RECORD_STRIDE
} from "../gpu/GpuMeshletRasterWorkAbi.js";
import { GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE } from "./GeometryMetrics.js";
import { GPU_TRAVERSAL_WORK_SCHEMA, GPU_VISIBLE_CLUSTER_RECORD_SCHEMA } from "../gpu/GpuWorkGenerationAbi.js";
import { bindNativeScopes, enterNativePass, unbindNativeScopes } from "./NativeScopes.js";
import {
  GEOMETRY_COUNTERS,
  SHADOW_GEOMETRY_COUNTERS,
  RendererInstrumentation,
  VSM_COUNTERS,
  VISIBILITY_COUNTERS,
  RendererMetric
} from "./RendererInstrumentation.js";
import { NATIVE_SCOPE_CATALOG } from "./NativeScopeCatalog.js";
import { WORK_FACTS } from "./WorkFacts.js";

const SCOPE_CAPACITY = 1 + Math.max(...NATIVE_SCOPE_CATALOG.map((scope) => scope.id));

/** One command's producer receipts and running sums, never history or a second frame authority. */
export class CommandDiagnostics {
  private readonly sums: Float64Array;
  private readonly producedCounters = new Set<GpuCounterFieldName>();
  readonly geometryCountersEnabled: boolean;
  readonly weatherCountersEnabled: boolean;
  /** Diagnostic storage is command-owned and retired with the existing counter ring. */
  get weatherCounterBuffer(): GPUBuffer | null {
    return this.weatherCountersEnabled ? this.owner.counterBuffer : null;
  }
  readonly visibilityCountersEnabled: boolean;
  readonly visibilityDiagnostics: boolean;
  private geometryProductPath: boolean | null = null;
  private readonly timer;
  private readonly counterReadback;
  private counterTicket: GpuReadbackTicket | null = null;
  private topologyId: number | null = null;
  private ended = false;
  private issuedSerial: number | null = null;
  private released = false;
  private vsmExpected = false;

  constructor(
    readonly owner: RendererInstrumentation,
    readonly frame: FrameHandle,
    private readonly encoder: GPUCommandEncoder
  ) {
    this.sums = new Float64Array(owner.metricCount);
    this.timer = owner.timing!.beginFrame(frame);
    this.counterReadback = owner.readback;
    this.geometryCountersEnabled = owner.sampleGeometryCounters(frame);
    this.weatherCountersEnabled =
      owner.counterBuffer !== null &&
      WEATHER_METRICS.some((m) => owner.runtime.requestMetric(frame, m.id) !== null);
    this.visibilityCountersEnabled = owner.sampleVisibilityCounters(frame);
    const profile = owner.runtime.frameProfile(frame)!;
    this.visibilityDiagnostics = profile.mode === "capture" && profile.groups.includes("visibility");
    owner.beginCommand();
    bindNativeScopes(encoder, {
      timing: this.timer,
      occurrences: new Uint32Array(SCOPE_CAPACITY),
      clockDomain: frame.sessionId + "/device-" + frame.deviceEpoch,
      topologyId: null,
      passId: null,
      fact: (id, value) => this.hostFact(id, value)
    });
    this.timer.begin(encoder);
    if (owner.sampleCounters(frame) || this.visibilityCountersEnabled || this.weatherCountersEnabled) {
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

  beginCpu(scopeId: number, passId: number | null = null, occurrence = passId ?? 0): AsyncSampleTicket | null {
    if (!this.owner.runtime.isAttemptOpen(this.frame)) {
      return null;
    }
    if (scopeId === 12 && this.owner.runtime.gpuIntervalLimit(this.frame) === 0) {
      return null;
    }
    return this.owner.runtime.beginCpuScope(this.frame, scopeId, null, passId, occurrence, this.topologyId);
  }
  endCpu(ticket: AsyncSampleTicket): void {
    this.owner.runtime.endCpuScope(ticket);
  }
  add(metric: RendererMetric, value: number): void {
    this.sums[metric]! += value;
  }
  expectVsm(enabled: boolean): void {
    this.vsmExpected = enabled;
  }
  counterNotApplicable(field: GpuCounterFieldName, reason: string): void {
    const counter = VSM_COUNTERS.find((candidate) => candidate.field === field);
    if (counter && this.owner.runtime.requestMetric(this.frame, counter.metric)) {
      this.owner.runtime.recordMetric(this.frame, counter.metric, "not-applicable", null, reason);
    }
  }
  private readonly weatherFacts = new Map<string, number | null>();
  hostFact(id: string, value: number | null): void {
    if (!this.owner.runtime.requestMetric(this.frame, id)) {
      return;
    }
    if (id.startsWith("weather.")) {
      if (id === "weather.gridPixels" && value !== null) {
        value += this.weatherFacts.get(id) ?? 0;
      }
      this.weatherFacts.set(id, value);
      return;
    }
    if (this.owner.runtime.requestMetric(this.frame, id)) {
      this.owner.runtime.recordMetric(
        this.frame, id, value === null ? "not-applicable" : "available", value,
        value === null ? "This attempt did not encode this owner product" : null
      );
    }
  }
  visibilityProduced(): void {
    if (this.visibilityCountersEnabled) {
      for (const { field } of VISIBILITY_COUNTERS) {
        this.producedCounters.add(field);
      }
    }
  }
  copyCounter(field: GpuCounterFieldName, source: GPUBuffer, offset: number): void {
    if (!this.owner.runtime.isAttemptOpen(this.frame)) {
      return;
    }
    const counter = VSM_COUNTERS.find((counter) => counter.field === field);
    if (
      !counter ||
      !this.owner.counterBuffer ||
      !this.owner.runtime.requestMetric(this.frame, counter.metric)
    ) {
      return;
    }
    this.producedCounters.add(field);
    this.encoder.copyBufferToBuffer(source, offset, this.owner.counterBuffer, counterByteOffset(field), 4);
  }

  private copyGeometryCounter(field: GpuCounterFieldName, source: GPUBuffer, offset: number): void {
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

  /** Called after the actual main-view hierarchy has encoded, never from the selected profile. */
  geometryHierarchyProduced(bounds: {
    traversalCapacity: number;
    visibleClusterCapacity: number;
    rounds: number;
    meshletCapacity: number;
    product: boolean;
  }): void {
    if (!this.geometryCountersEnabled) {
      return;
    }
    for (const field of ["geometryNodesTested", "geometryClustersAccepted", "geometryQueueBytes"] as const) {
      this.producedCounters.add(field);
    }
    const nodes = bounds.traversalCapacity * bounds.rounds;
    this.boundGeometryMetric(RendererMetric.GeometryNodesTested, nodes);
    this.boundGeometryMetric(RendererMetric.GeometryClustersAccepted, bounds.visibleClusterCapacity);
    this.boundGeometryMetric(
      RendererMetric.GeometryQueueBytes,
      nodes * GPU_TRAVERSAL_WORK_SCHEMA.stride +
        bounds.visibleClusterCapacity * GPU_VISIBLE_CLUSTER_RECORD_SCHEMA.stride +
        (bounds.product ? 0 : bounds.meshletCapacity * GPU_MESHLET_RASTER_WORK_RECORD_STRIDE)
    );
  }

  /** Observe final work headers before temporal prediction or the next frame can reuse them. */
  geometryWorkProduced(
    queue: GPUBuffer,
    product: boolean,
    view: "main" | "shadow",
    maxMeshlets: number
  ): void {
    if (!this.geometryCountersEnabled) {
      return;
    }
    if (view === "shadow") {
      for (const { metric, headerOffset, byteOffset } of SHADOW_GEOMETRY_COUNTERS) {
        if (!this.owner.runtime.requestMetric(this.frame, metric)) {
          continue;
        }
        if (product && metric === RendererMetric.ShadowQueueConsumed) {
          this.owner.runtime.recordMetric(
            this.frame,
            metric,
            "not-instrumented",
            null,
            "Product raster does not update a per-record consumed counter"
          );
          continue;
        }
        this.encoder.copyBufferToBuffer(queue, headerOffset, this.owner.counterBuffer!, byteOffset, 4);
      }
      this.shadowGeometryProduced = true;
      return;
    }
    this.geometryProductPath = product;
    this.boundGeometryMetric(RendererMetric.GeometryMeshletsSelected, maxMeshlets);
    if (product) {
      this.boundGeometryMetric(
        RendererMetric.GeometryProductQueueBytes,
        maxMeshlets * GPU_MESHLET_RASTER_WORK_RECORD_STRIDE
      );
    } else {
      this.boundGeometryMetric(RendererMetric.GeometryCandidateTriangles, maxMeshlets * 128);
    }
    const offsets = GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS;
    this.copyGeometryCounter("geometryMeshletWorksProduced", queue, offsets.writtenCount);
    this.copyGeometryCounter("meshletQueueAttempted", queue, offsets.attemptedCount);
    this.copyGeometryCounter("meshletQueueWritten", queue, offsets.writtenCount);
    this.copyGeometryCounter("meshletQueueOverflow", queue, offsets.overflowCount);
    this.copyGeometryCounter("meshletQueueInvalid", queue, offsets.invalidCount);
    if (product) {
      this.owner.runtime.recordMetric(
        this.frame,
        RendererMetric.MeshletQueueConsumed,
        "not-instrumented",
        null,
        "Product raster does not update a per-record consumed counter"
      );
      this.producedCounters.add("geometryProductQueueBytes");
    } else {
      this.copyGeometryCounter("meshletQueueConsumed", queue, offsets.consumedCount);
      this.producedCounters.add("geometryCandidateTriangles");
    }
    this.producedCounters.add("geometryMeshletsSelected");
  }

  private shadowGeometryProduced = false;

  private boundGeometryMetric(metric: RendererMetric, upperBound: number): void {
    if (!Number.isSafeInteger(upperBound) || upperBound > 0xffffffff) {
      this.owner.runtime.recordMetric(
        this.frame,
        metric,
        "unavailable",
        null,
        "Admitted work exceeds the proven u32 diagnostic accumulation bound"
      );
    }
  }

  resolve(encoder: GPUCommandEncoder): void {
    if (this.owner.runtime.isAttemptOpen(this.frame)) {
      if (this.geometryCountersEnabled) {
        for (const counter of GEOMETRY_COUNTERS) {
          if (
            !this.producedCounters.has(counter.field) &&
            this.owner.runtime.requestMetric(this.frame, counter.metric)
          ) {
            this.owner.runtime.recordMetric(
              this.frame,
              counter.metric,
              this.geometryProductPath === null ||
                (this.geometryProductPath && counter.field === "geometryCandidateTriangles") ||
                (!this.geometryProductPath && counter.field === "geometryProductQueueBytes")
                ? "not-applicable"
                : "not-instrumented",
              null,
              this.geometryProductPath
                ? "This field was not produced on the selected Product geometry path"
                : "This field was not produced on the selected ordinary geometry path"
            );
          }
        }
        if (!this.shadowGeometryProduced) {
          for (const { metric } of SHADOW_GEOMETRY_COUNTERS) {
            this.owner.runtime.recordMetric(
              this.frame,
              metric,
              "not-applicable",
              null,
              "This attempt did not encode a shadow geometry producer"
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
            this.vsmExpected ? "not-instrumented" : "not-applicable",
            null,
            "Selected production branch did not execute this counter producer"
          );
        }
      }
      for (const { field, metric } of VISIBILITY_COUNTERS) {
        if (!this.producedCounters.has(field)) {
          this.owner.runtime.recordMetric(
            this.frame,
            metric,
            this.geometryProductPath === null ? "not-applicable" : "not-instrumented",
            null,
            "This attempt did not encode the final VisibilityKey reducer"
          );
        }
      }
      this.counterTicket =
        this.counterReadback?.encode(encoder, this.owner.counterBuffer!, this.frame) ?? null;
    }
    this.timer.resolve(encoder);
    this.add(
      RendererMetric.ReadbackBytes,
      (this.timer.evidence()?.readbackBytes ?? 0) +
        (this.counterTicket ? GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE : 0)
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
    for (const [id, value] of this.weatherFacts) {
      this.owner.runtime.recordMetric(
        this.frame,
        id,
        value === null ? "not-applicable" : "available",
        value,
        value === null ? "No weather product" : null,
      );
    }
    for (const fact of WORK_FACTS) {
      if (this.owner.runtime.requestMetric(this.frame, fact.id)) {
        this.owner.runtime.recordMetric(
          this.frame, fact.id, this.geometryProductPath === null ? "not-applicable" : "not-instrumented",
          null, "No completed encode receipt for this owner fact"
        );
      }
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
