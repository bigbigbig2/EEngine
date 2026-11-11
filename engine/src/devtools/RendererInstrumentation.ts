import { WEATHER_METRICS, WEATHER_FIELDS, WEATHER_SAMPLE_OFFSET } from "./WeatherMetrics.js";
import { SURFACE_AUDIT_METRICS } from "./SurfaceAuditMetrics.js";
import { DevToolsRuntime } from "./DevToolsRuntime.js";
import { RendererObservations, OBSERVATION_METRICS } from "./RendererObservations.js";
import { WORK_FACTS } from "./WorkFacts.js";
import { MetricCatalog, type InstrumentationProfile, type MetricSelection } from "./MetricCatalog.js";
import type { CapturedConfiguration, CapturedTopology } from "./CaptureSchema.js";
import type { FrameHandle } from "./FrameIdentity.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import { GPUFrameTimingRing } from "../framegraph/GPUFrameTiming.js";
import { GpuTimingRuntime } from "./GpuTimingRuntime.js";
import { GpuMetricReadback } from "./GpuMetricReadback.js";
import { counterByteOffset, type GpuCounterFieldName } from "../debug/GpuFrameCounters.js";
import { NATIVE_SCOPE_CATALOG } from "./NativeScopeCatalog.js";
import type { StoreBudget } from "./FrameStore.js";
import {
  GEOMETRY_SHADOW_SAMPLE_OFFSET,
  GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE,
  SHADOW_GEOMETRY_HEADER_FIELDS
} from "./GeometryMetrics.js";

export const enum RendererMetric {
  PublishedGeometryPages,
  ViewPrepareCount,
  VsmReasonMask,
  VsmFullInvalidation,
  VsmRebuildDepth,
  VsmSourceRevision,
  VsmCasterRevision,
  GraphCacheHit,
  GraphCacheMiss,
  GraphCacheEviction,
  BufferUploadBytes,
  BufferCopyBytes,
  BufferClearBytes,
  ReadbackBytes,
  VsmInvalidatedPages,
  VsmDirtyPages,
  VsmSelectedPages,
  VsmPendingPages,
  GeometryNodesTested,
  GeometryClustersAccepted,
  GeometryMeshletsSelected,
  GeometryQueueBytes,
  GeometryProductQueueBytes,
  GeometryWorkProduced,
  GeometryCandidateTriangles,
  MeshletQueueAttempted,
  MeshletQueueWritten,
  MeshletQueueConsumed,
  MeshletQueueOverflow,
  MeshletQueueInvalid,
  GeometryVisiblePixels,
  ShadowQueueAttempted,
  ShadowQueueWritten,
  ShadowQueueConsumed,
  ShadowQueueOverflow,
  ShadowQueueInvalid,
  VisibilityEmptyPixels,
  VisibilityInvalidKeyPixels
}
const CPU_METRICS = [
  ["geometry.publishedPages", "GeometryPageStreamingRuntime", "Published pages this attempt", "count"],
  ["renderer.viewPrepareCount", "ViewContext", "View prepare invocations", "count"],
  ["vsm.invalidationReasonMask", "Renderer", "VSM generation reason bitmask", "bits"],
  ["vsm.fullInvalidation", "Renderer", "VSM full invalidation requested", "boolean"],
  ["vsm.rebuildDepth", "Renderer", "VSM depth rebuild requested", "boolean"],
  ["vsm.sourceRevision", "Renderer", "VSM source publication revision", "revision"],
  ["vsm.casterRevision", "Renderer", "VSM caster publication revision", "revision"],
  ["framegraph.cacheHit", "CompiledFrameGraphCache", "Compiled topology cache hit", "count"],
  ["framegraph.cacheMiss", "CompiledFrameGraphCache", "Compiled topology cache miss", "count"],
  ["framegraph.cacheEviction", "CompiledFrameGraphCache", "Compiled topology eviction", "count"],
  [
    "command.bufferUploadBytes",
    "GPUCommandContext",
    "Explicit command-owned writeBuffer/staging logical bytes; unframed uploads excluded",
    "byte"
  ],
  [
    "command.bufferCopyBytes",
    "GPUCommandContext",
    "Explicit command copyBufferToBuffer logical bytes; raw native copies excluded",
    "byte"
  ],
  [
    "command.bufferClearBytes",
    "GPUCommandContext",
    "Explicit command clearBuffer logical bytes; raw native clears excluded",
    "byte"
  ],
  [
    "command.readbackBytes",
    "GPUCommandContext",
    "Explicit owner-reported readback payload; not total device traffic",
    "byte"
  ]
] as const;
export const VSM_COUNTERS = [
  {
    field: "vsmDirtyPagesInvalidated",
    metric: RendererMetric.VsmInvalidatedPages,
    id: "vsm.invalidatedPages",
    source: "VsmDepthBoundsPass damages[3]"
  },
  {
    field: "vsmDirtyPagesDirty",
    metric: RendererMetric.VsmDirtyPages,
    id: "vsm.dirtyPages",
    source: "VsmAtlasRasterPass allocation[0]"
  },
  {
    field: "vsmDirtyPagesSelected",
    metric: RendererMetric.VsmSelectedPages,
    id: "vsm.selectedPages",
    source: "VsmAtlasRasterPass allocation[1]"
  },
  {
    field: "vsmDirtyPagesPending",
    metric: RendererMetric.VsmPendingPages,
    id: "vsm.pendingPages",
    source: "VsmAtlasRasterPass overflowCounters[7]"
  }
] as const;
export const GEOMETRY_COUNTERS = [
  {
    field: "geometryNodesTested",
    metric: RendererMetric.GeometryNodesTested,
    id: "geometry.nodesTested",
    unit: "node",
    coverage: "selected main-view hierarchy root/traversal/leaf producers"
  },
  {
    field: "geometryClustersAccepted",
    metric: RendererMetric.GeometryClustersAccepted,
    id: "geometry.clustersAccepted",
    unit: "cluster",
    coverage: "selected main-view hierarchy root/traversal/leaf producers"
  },
  {
    field: "geometryMeshletsSelected",
    metric: RendererMetric.GeometryMeshletsSelected,
    id: "geometry.meshletsSelected",
    unit: "meshlet",
    coverage:
      "valid meshlets selected by ordinary candidate validation or Product complementary LOD, before bounded reservation"
  },
  {
    field: "geometryQueueBytes",
    metric: RendererMetric.GeometryQueueBytes,
    id: "geometry.queueBytes",
    unit: "byte",
    coverage:
      "published hierarchy traversal/selection payloads plus ordinary MeshletRasterWork payloads; excludes Product MeshletRasterWork, staging/scatter traffic, headers and indirect records"
  },
  {
    field: "geometryProductQueueBytes",
    metric: RendererMetric.GeometryProductQueueBytes,
    id: "geometry.productQueueBytes",
    unit: "byte",
    coverage: "Product MeshletRasterWork records safely published; payload bytes only"
  },
  {
    field: "geometryMeshletWorksProduced",
    metric: RendererMetric.GeometryWorkProduced,
    id: "geometry.workProduced",
    unit: "record",
    coverage: "final main-view MeshletRasterWork header written count; not executed raster or pixel count"
  },
  {
    field: "geometryCandidateTriangles",
    metric: RendererMetric.GeometryCandidateTriangles,
    id: "geometry.candidateTriangles",
    unit: "triangle",
    coverage: "ordinary candidate classifier; Product path not applicable"
  },
  {
    field: "meshletQueueAttempted",
    metric: RendererMetric.MeshletQueueAttempted,
    id: "geometry.queueAttempted",
    unit: "record",
    coverage: "final main-view ordinary or Product work header attempted reservations"
  },
  {
    field: "meshletQueueWritten",
    metric: RendererMetric.MeshletQueueWritten,
    id: "geometry.queueWritten",
    unit: "record",
    coverage: "final main-view ordinary or Product work header written count, same fact as workProduced"
  },
  {
    field: "meshletQueueConsumed",
    metric: RendererMetric.MeshletQueueConsumed,
    id: "geometry.queueConsumed",
    unit: "record",
    coverage: "ordinary validator consumer; Product path not applicable"
  },
  {
    field: "meshletQueueOverflow",
    metric: RendererMetric.MeshletQueueOverflow,
    id: "geometry.queueOverflow",
    unit: "record",
    coverage: "ordinary bounded candidate reservation overflow or Product work reservation overflow"
  },
  {
    field: "meshletQueueInvalid",
    metric: RendererMetric.MeshletQueueInvalid,
    id: "geometry.queueInvalid",
    unit: "record",
    coverage: "ordinary candidate identity/generation rejects or Product work identity rejects"
  }
] as const;
/** Timestamp storage is a capture-only admission. Keep 128 host span slots;
 * larger explicitly budgeted captures can observe many bounded geometry batches
 * without treating truncated stage coverage as complete performance evidence. */
function rendererGpuIntervalCapacity(spansPerFrame: number): number {
  return Math.max(1, Math.min(4096, spansPerFrame - 128));
}

export const SHADOW_GEOMETRY_COUNTERS = SHADOW_GEOMETRY_HEADER_FIELDS.map((field, index) => ({
  ...field,
  metric: RendererMetric.ShadowQueueAttempted + index,
  byteOffset: GEOMETRY_SHADOW_SAMPLE_OFFSET + index * 4
}));
export const VISIBILITY_COUNTERS = [
  {
    field: "geometryVisiblePixels",
    metric: RendererMetric.GeometryVisiblePixels,
    id: "visibility.validKeyPixels",
    definition: "Pixels with a shape-valid VisibilityKey (primitive 0..127, excluding sentinels)"
  },
  {
    field: "emptyVisibilityPixels",
    metric: RendererMetric.VisibilityEmptyPixels,
    id: "visibility.emptyPixels",
    definition: "Pixels with the empty VisibilityKey sentinel"
  },
  {
    field: "invalidVisibilityKeys",
    metric: RendererMetric.VisibilityInvalidKeyPixels,
    id: "visibility.invalidKeyPixels",
    definition: "Non-empty pixels with invalid sentinel or primitive outside 0..127"
  }
] as const;
export const DEFAULT_RENDERER_DEVTOOLS_BUDGET: StoreBudget = Object.freeze({
  liveFrames: 120,
  captureFrames: 64,
  spansPerFrame: 512,
  metricsPerFrame: 128,
  maxJobs: 32,
  maxObservations: 32,
  maxTopologyVersions: 128,
  maxConfigurationVersions: 128,
  maxDirectoryBytes: 4 * 1024 * 1024,
  maxBytes: 128 * 1024 * 1024
});

/** Cold explicit profile preparation for renderer hosts. This registers descriptors, never reads/retains frames. */
export function prepareRendererProfile(
  runtime: DevToolsRuntime,
  options: {
    mode: "live" | "capture";
    timestampEveryAttempts?: number;
    counterEveryAttempts?: number;
    vsmHeaders?: boolean;
    geometryHeaders?: boolean;
    visibilityCounters?: boolean;
    /** Two opt-in timestamp marker passes around this command, independent of native scope coverage. */
    commandSpan?: boolean;
    producerGroups?: readonly string[];
  }
): string {
  const timestamps = options.timestampEveryAttempts ?? (options.mode === "live" ? 4 : 1);
  const counters = options.counterEveryAttempts ?? timestamps;
  const selectedGroups = [
    ...(options.commandSpan ? ["command-span"] : []),
    ...(options.vsmHeaders ? ["vsm"] : []),
    ...(options.geometryHeaders ? ["geometry"] : []),
    ...(options.visibilityCounters ? ["visibility"] : []),
    ...(options.producerGroups ?? [])
  ];
  if (selectedGroups.includes("visibility") && options.mode !== "capture") {
    throw new Error("VisibilityKey full-resolution reducers are Capture-only");
  }
  if (new Set(selectedGroups).size !== selectedGroups.length) {
    throw new Error("Metric profile producer groups must be unique");
  }
  const id =
    options.mode +
    "-native-" +
    timestamps +
    "-" +
    counters +
    "-" +
    Boolean(options.vsmHeaders) +
    "-" +
    Boolean(options.geometryHeaders) +
    "-" +
    Boolean(options.visibilityCounters) +
    "-" +
    Boolean(options.commandSpan) +
    "-" +
    [...(options.producerGroups ?? [])].sort().join("+");
  if (!runtime.profile(id)) {
    runtime.registerProfile(
      {
        id,
        mode: options.mode,
        groups: ["host", ...selectedGroups],
        timestampScopes: runtime.catalog.scopes
          .filter((scope) => scope.domain === "gpu")
          .map((scope) => scope.id),
        timestampEveryAttempts: timestamps,
        maxGpuIntervals: rendererGpuIntervalCapacity(runtime.capacities.spansPerFrame),
        maxReadbackBytesPerSample:
          rendererGpuIntervalCapacity(runtime.capacities.spansPerFrame) * 16 +
          (selectedGroups.some((group) => ["vsm", "geometry", "visibility", "weather"].includes(group))
            ? GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE
            : 0),
        experimentId: null
      },
      runtime.catalog.metrics
        .map((metric, index): MetricSelection => {
          const enabled = selectedGroups.includes(metric.group);
          return {
            metric: index,
            capability: metric.origin === "gpu" && !enabled ? "not-instrumented" : "supported",
            everyAttempts: metric.origin === "gpu" ? counters : 1,
            reason: metric.origin === "gpu" && !enabled ? "GPU counter group not enabled" : null
          };
        })
        .filter((selection) => {
          const metric = runtime.catalog.metrics[selection.metric]!;
          return (
            metric.group !== "device" &&
            metric.group !== "observation" &&
            (metric.group !== "work" || selectedGroups.includes("work")) &&
            (metric.origin !== "gpu" ||
              (options.vsmHeaders && metric.group === "vsm") ||
              (options.geometryHeaders && metric.group === "geometry") ||
              (options.visibilityCounters && metric.group === "visibility") ||
              (options.producerGroups?.includes(metric.group) ?? false))
          );
        })
    );
  }
  return id;
}

/** Renderer producer/resource owner, never a second profiler or history. Runtime is the only writer/store. */
export class RendererInstrumentation {
  readonly runtime: DevToolsRuntime;
  readonly observations: RendererObservations;
  readonly metricCount =
    CPU_METRICS.length +
    VSM_COUNTERS.length +
    GEOMETRY_COUNTERS.length +
    VISIBILITY_COUNTERS.length +
    SHADOW_GEOMETRY_COUNTERS.length;
  private device: GPUDevice | null = null;
  private accounting: ResourceAccounting | undefined;
  private ring: GPUFrameTimingRing | null = null;
  private retiringRing: GPUFrameTimingRing | null = null;
  private retiringReadback: GpuMetricReadback | null = null;
  timing: GpuTimingRuntime | null = null;
  readback: GpuMetricReadback | null = null;
  counterBuffer: GPUBuffer | null = null;
  private counterHandle: ReturnType<ResourceAccounting["created"]> | undefined;
  private readonly topologies = new WeakMap<object, number>();
  private topologySequence = 0;
  private configuration: CapturedConfiguration | null = null;
  private lastUse: Promise<void> = Promise.resolve();
  private openCommands = 0;
  private retireRequested = false;
  private monitorId: number | null = null;
  private observedErrors = 0;
  private observedLosses = 0;
  private monitorErrorListener: ((event: GPUUncapturedErrorEvent) => void) | null = null;

  constructor(budget?: StoreBudget) {
    const metrics = [
      ...CPU_METRICS.map(([id, owner, definition, unit]) => ({
        id,
        owner,
        definition,
        unit,
        scalar: "f64" as const,
        origin: "cpu" as const,
        group: "host",
        coverage: definition,
        aggregation: "last" as const,
        semanticVersion: 1,
        source: owner
      })),
      ...VSM_COUNTERS.map(({ id, source }) => ({
        id,
        owner: "VSM",
        definition: source,
        unit: "page",
        scalar: "u32" as const,
        origin: "gpu" as const,
        group: "vsm",
        coverage: "Selected VSM allocation/invalidation header; no rasterized-page claim",
        aggregation: "last" as const,
        semanticVersion: 1,
        source
      })),
      ...GEOMETRY_COUNTERS.map(({ id, field, unit, coverage }) => ({
        id,
        owner: "GPUDrivenGeometry",
        definition: coverage,
        unit,
        scalar: "u32" as const,
        origin: "gpu" as const,
        group: "geometry",
        coverage: `Main view only: ${coverage}; excludes shadow work and hardware raster totals`,
        aggregation: "last" as const,
        semanticVersion: 2,
        source: `HierarchicalWorkGenerator / MeshletWorkCandidate / VirtualGeometryMeshletWorkCandidate: ${field}`
      })),
      ...VISIBILITY_COUNTERS.slice(0, 1).map(({ id, definition, field }) => ({
        id,
        owner: "VisibilityCounterPass",
        definition,
        unit: "pixel",
        scalar: "u32" as const,
        origin: "gpu" as const,
        group: "visibility",
        coverage:
          "Final main-view R32Uint from ordinary/Product native winner raster including enabled current-HZB recovery; shape only, no queue generation/identity/triangle validation; Capture-only",
        aggregation: "last" as const,
        semanticVersion: 2,
        source: `VisibilityCounterPass/count_visibility_keys -> ${field}`
      })),
      ...SHADOW_GEOMETRY_COUNTERS.map(({ id, headerOffset }) => ({
        id,
        owner: "ShadowGeometryWork",
        definition: headerOffset === null ? "Legacy record count without a resident-ref producer" :
          `Cumulative light-view resident references at byte ${headerOffset}`,
        unit: "record",
        scalar: "u32" as const,
        origin: "gpu" as const,
        group: "geometry",
        coverage:
          "Shadow selection/work expansion only; consumed counts ordinary validation, not VSM raster; Product consumed is not instrumented",
        aggregation: "last" as const,
        semanticVersion: 1,
        source: headerOffset === null ? "not-instrumented" :
          `Shadow ViewGeometryExecution completion[${headerOffset / 4}] after all batches`
      })),
      ...VISIBILITY_COUNTERS.slice(1).map(({ id, definition, field }) => ({
        id,
        owner: "VisibilityCounterPass",
        definition,
        unit: "pixel",
        scalar: "u32" as const,
        origin: "gpu" as const,
        group: "visibility",
        coverage:
          "Final main-view R32Uint shape classification; valid + empty + invalid equals internal pixel count; Capture-only",
        aggregation: "last" as const,
        semanticVersion: 1,
        source: `VisibilityCounterPass/count_visibility_keys -> ${field}`
      })),
      ...["uncapturedErrorCount", "deviceLostCount"].map((name) => ({
        id: "device." + name,
        owner: "GPUDevice",
        definition: "Observed device events; source frame is unavailable",
        unit: "count",
        scalar: "u32" as const,
        origin: "cpu" as const,
        group: "device",
        coverage: "Installed device listener lifetime; no inferred submission/frame association",
        aggregation: "last" as const,
        semanticVersion: 1,
        source: "GPUDevice event monitor"
      })),
      ...OBSERVATION_METRICS,
      ...WORK_FACTS,
      ...WEATHER_METRICS,
      ...SURFACE_AUDIT_METRICS,
    ];
    const catalog = new MetricCatalog(metrics, NATIVE_SCOPE_CATALOG);
    assertRendererMetricCatalogOrder(catalog);
    this.runtime = new DevToolsRuntime({
      sessionId: "renderer-" + crypto.randomUUID(),
      catalog,
      budget: budget ?? DEFAULT_RENDERER_DEVTOOLS_BUDGET,
      onProfilePrepare: (profile) => this.prepare(profile),
      onInstrumentationIdle: () => this.retire()
    });
    this.observations = new RendererObservations(this.runtime);
    for (const mode of ["live", "capture"] as const) {
      // Prepare only the host defaults. Optional counter combinations are
      // negotiated on demand by prepareRendererProfile against this Store.
      this.runtime.registerProfile(
        {
          id: mode,
          mode,
          groups: ["host"],
          timestampScopes: NATIVE_SCOPE_CATALOG.filter((scope) => scope.domain === "gpu").map(
            (scope) => scope.id
          ),
          maxGpuIntervals: rendererGpuIntervalCapacity(this.runtime.capacities.spansPerFrame),
          maxReadbackBytesPerSample: rendererGpuIntervalCapacity(this.runtime.capacities.spansPerFrame) * 16,
          timestampEveryAttempts: mode === "live" ? 4 : 1,
          experimentId: null
        },
        CPU_METRICS.map((_, metric) => ({
          metric,
          capability: "supported",
          everyAttempts: mode === "live" ? 4 : 1,
          reason: null
        }))
      );
    }
    this.runtime.selectProfile("live");
    const liveProfile = this.runtime.profile("live")!;
    if (
      liveProfile.groups.length !== 1 ||
      liveProfile.groups[0] !== "host" ||
      liveProfile.maxReadbackBytesPerSample !== rendererGpuIntervalCapacity(this.runtime.capacities.spansPerFrame) * 16
    ) {
      throw new Error("Default Live instrumentation must not select GPU counter groups");
    }
  }

  attach(device: GPUDevice, accounting: ResourceAccounting): void {
    if (this.device) {
      throw new Error("Renderer instrumentation already owns a device");
    }
    this.device = device;
    this.accounting = accounting;
    this.monitorId = this.runtime.allocateJobId();
    const now = this.runtime.now();
    this.runtime.recordJob({
      id: this.monitorId,
      parentJobId: null,
      owner: "GPUDevice",
      kind: "device-monitor",
      state: "running",
      queuedAtHostMs: now,
      startedAtHostMs: now,
      endedAtHostMs: null,
      reason: null,
      sourceFrame: null,
      metrics: this.monitorMetrics(now)
    });
    this.monitorErrorListener = (event) => {
      this.observedErrors++;
      this.updateMonitor(event.error.message.slice(0, 256), false);
      if (this.runtime.captureState && !["finalized", "partial"].includes(this.runtime.captureState)) {
        this.runtime.stopCapture("gpu-device-error");
      }
    };
    device.addEventListener("uncapturederror", this.monitorErrorListener);
    void device.lost.then((info) => {
      if (this.device !== device) {
        return;
      }
      this.observedLosses++;
      if (this.monitorErrorListener) {
        device.removeEventListener("uncapturederror", this.monitorErrorListener);
        this.monitorErrorListener = null;
      }
      this.updateMonitor(info.reason + ": " + info.message.slice(0, 200), true);
    });
  }
  private monitorMetrics(at: number) {
    return [this.observedErrors, this.observedLosses].map((value, index) => ({
      metricId: "device." + (index === 0 ? "uncapturedErrorCount" : "deviceLostCount"),
      source: { kind: "job" as const, id: this.monitorId! },
      status: "available" as const,
      value,
      reason: null,
      observedAtHostMs: at
    }));
  }
  private updateMonitor(reason: string, ended: boolean): void {
    if (this.monitorId === null) {
      return;
    }
    const previous = this.runtime.job(this.monitorId);
    if (!previous || previous.state !== "running") {
      return;
    }
    const now = this.runtime.now();
    this.runtime.updateJob({
      ...previous,
      state: ended ? "failed" : "running",
      endedAtHostMs: ended ? now : null,
      reason,
      metrics: this.monitorMetrics(now)
    });
  }

  configurationRevision(input: Omit<CapturedConfiguration, "revision" | "outputRevision">): number {
    const previous = this.configuration;
    if (
      previous &&
      this.runtime.configuration(previous.revision) &&
      previous.outputWidth === input.outputWidth &&
      previous.outputHeight === input.outputHeight &&
      previous.internalWidth === input.internalWidth &&
      previous.internalHeight === input.internalHeight &&
      previous.renderScale === input.renderScale &&
      previous.pixelRatio === input.pixelRatio &&
      previous.cssWidth === input.cssWidth &&
      previous.cssHeight === input.cssHeight &&
      previous.alteredWorkload === input.alteredWorkload &&
      previous.alteredReasons.length === input.alteredReasons.length &&
      previous.alteredReasons.every((reason, i) => reason === input.alteredReasons[i]) &&
      previous.temporalPolicy === input.temporalPolicy &&
      previous.admissionProfile === input.admissionProfile &&
      previous.debugViewId === input.debugViewId &&
      previous.values.length === input.values.length &&
      previous.values.every(
        (v, i) =>
          v.id === input.values[i]!.id &&
          v.status === input.values[i]!.status &&
          v.value === input.values[i]!.value
      )
    ) {
      return previous.revision;
    }
    const revision = (previous?.revision ?? 0) + 1;
    const outputChanged =
      !previous ||
      previous.outputWidth !== input.outputWidth ||
      previous.outputHeight !== input.outputHeight ||
      previous.internalWidth !== input.internalWidth ||
      previous.internalHeight !== input.internalHeight ||
      previous.renderScale !== input.renderScale;
    const configuration = {
      ...input,
      revision,
      outputRevision: (previous?.outputRevision ?? 0) + Number(outputChanged)
    };
    this.runtime.registerConfiguration(configuration);
    this.configuration = structuredClone(configuration);
    return revision;
  }
  get outputRevision(): number {
    return this.configuration?.outputRevision ?? 0;
  }

  topology(graph: object, descriptor: Omit<CapturedTopology, "id">): number | null {
    const existing = this.topologies.get(graph);
    if (existing !== undefined && this.runtime.topology(existing)) {
      return existing;
    }
    const id = ++this.topologySequence;
    try {
      this.runtime.registerTopology({ ...descriptor, id });
    } catch (error) {
      if (!(error instanceof RangeError) || !error.message.includes("capacity")) {
        throw error;
      }
      return null;
    }
    this.topologies.set(graph, id);
    return id;
  }

  sampleCounters(frame: FrameHandle | null): boolean {
    if (frame === null || this.counterBuffer === null) return false;
    for (const counter of VSM_COUNTERS) {
      if (this.runtime.requestMetric(frame, counter.metric) !== null) return true;
    }
    for (const counter of GEOMETRY_COUNTERS) {
      if (this.runtime.requestMetric(frame, counter.metric) !== null) return true;
    }
    return VISIBILITY_COUNTERS.some(({ metric }) => this.runtime.requestMetric(frame, metric) !== null);
  }
  sampleGeometryCounters(frame: FrameHandle | null): boolean {
    return (
      frame !== null &&
      this.counterBuffer !== null &&
      GEOMETRY_COUNTERS.some(({ metric }) => this.runtime.requestMetric(frame, metric) !== null)
    );
  }
  sampleVisibilityCounters(frame: FrameHandle | null): boolean {
    return (
      frame !== null &&
      this.counterBuffer !== null &&
      this.runtime.frameProfile(frame)?.mode === "capture" &&
      VISIBILITY_COUNTERS.some(({ metric }) => this.runtime.requestMetric(frame, metric) !== null)
    );
  }

  get visibilityDiagnostics(): boolean {
    const runtime = this.runtime;
    if (runtime.mode === "off" || runtime.profileId === null) {
      return false;
    }
    return runtime.profile(runtime.profileId)?.groups.includes("visibility") ?? false;
  }

  retain(fence: Promise<void>): void {
    this.lastUse = fence;
  }
  beginCommand(): void {
    this.openCommands++;
  }
  releaseCommand(): void {
    if (this.openCommands <= 0) {
      throw new Error("Unbalanced diagnostics resource lease");
    }
    this.openCommands--;
    if (this.openCommands === 0 && this.retireRequested) {
      this.retire();
    }
  }

  private prepare(profile: InstrumentationProfile): void {
    if (profile.groups.includes("visibility") && profile.mode !== "capture") {
      throw new Error("VisibilityKey full-resolution reducers are Capture-only");
    }
    if (!this.device || !this.accounting) {
      throw new Error("Initialize the Renderer before enabling DevTools");
    }
    const intervalCapacity = rendererGpuIntervalCapacity(this.runtime.capacities.spansPerFrame);
    if (profile.maxGpuIntervals > intervalCapacity) {
      throw new RangeError("Renderer timestamp profile exceeds its admitted interval capacity");
    }
    if (
      GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE > this.device.limits.maxBufferSize ||
      GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE > this.device.limits.maxStorageBufferBindingSize
    ) {
      throw new RangeError("GPU diagnostics sample exceeds device buffer limits");
    }
    if ((this.retiringRing?.evidence().slots ?? 0) > 0 || (this.retiringReadback?.stats.pending ?? 0) > 0) {
      throw new RangeError(
        "Previous GPU diagnostics retirement is still pending; retry profile preparation after settlement"
      );
    }
    this.retiringRing = null;
    this.retiringReadback = null;
    const createdRing = this.ring === null;
    if (!this.ring) {
      const ring = new GPUFrameTimingRing(this.device, 3, intervalCapacity, this.accounting);
      ring.prepare();
      this.ring = ring;
      this.timing = new GpuTimingRuntime(this.runtime, ring);
    }
    if (
      (profile.groups.includes("vsm") ||
        profile.groups.includes("geometry") ||
        profile.groups.includes("visibility") ||
        profile.groups.includes("weather")) &&
      !this.counterBuffer
    ) {
      const buffer = this.device.createBuffer({
        label: "DevTools/GPU counter sample",
        size: GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE
      });
      try {
        this.readback = new GpuMetricReadback(this.device, this.runtime, {
          byteLength: GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE,
          label: "DevTools/GPU counters",
          accounting: this.accounting,
          fields: [
            ...[...VSM_COUNTERS, ...GEOMETRY_COUNTERS, ...VISIBILITY_COUNTERS].map(({ field, metric }) => ({
              metric,
              byteOffset: counterByteOffset(field),
              encoding: "u32" as const
            })),
            ...SHADOW_GEOMETRY_COUNTERS.map(({ metric, byteOffset }) => ({
              metric,
              byteOffset,
              encoding: "u32" as const,
            })),
            ...WEATHER_FIELDS.map(([name], index) => ({
              metric: this.runtime.catalog.metricIndex(`weather.${name}`),
              byteOffset: WEATHER_SAMPLE_OFFSET + index * 4,
              encoding: "u32" as const,
            })),
          ],
        });
        this.counterHandle = this.accounting.created(
          {
            kind: "buffer",
            category: "profiler",
            owner: "DevTools/GPU counters",
            bytes: GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE
          },
          buffer
        );
        this.counterBuffer = buffer;
      } catch (error) {
        buffer.destroy();
        if (createdRing) {
          this.ring?.destroy();
          this.retiringRing = this.ring;
          this.ring = null;
          this.timing = null;
        }
        throw error;
      }
    }
  }

  retire(): void {
    if (this.openCommands > 0) {
      this.retireRequested = true;
      return;
    }
    this.retireRequested = false;
    this.ring?.destroy();
    this.retiringRing = this.ring ?? this.retiringRing;
    this.ring = null;
    this.timing = null;
    this.readback?.destroy();
    this.retiringReadback = this.readback ?? this.retiringReadback;
    this.readback = null;
    const buffer = this.counterBuffer;
    const handle = this.counterHandle;
    if (buffer && handle) {
      const accounting = this.accounting!;
      accounting.setRetired(handle, true);
      const release = () => {
        buffer.destroy();
        accounting.destroyed(handle);
      };
      void this.lastUse.then(release, release);
    }
    this.counterBuffer = null;
    this.counterHandle = undefined;
  }

  destroy(): void {
    if (this.device && this.monitorErrorListener) {
      this.device.removeEventListener("uncapturederror", this.monitorErrorListener);
      this.monitorErrorListener = null;
    }
    if (this.monitorId !== null) {
      const monitor = this.runtime.job(this.monitorId);
      if (monitor?.state === "running") {
        this.runtime.updateJob({
          ...monitor,
          state: "cancelled",
          endedAtHostMs: this.runtime.now(),
          reason: "renderer-destroyed"
        });
      }
    }
    this.runtime.dispose();
    this.retire();
    this.device = null;
  }
}

function assertRendererMetricCatalogOrder(catalog: MetricCatalog): void {
  let expected = 0;
  for (const [id] of CPU_METRICS) {
    if (catalog.metricIndex(id) !== expected++) {
      throw new Error(`Renderer metric ordinal does not match catalog order for '${id}'`);
    }
  }
  for (const { id, metric } of VSM_COUNTERS) {
    if (metric !== expected || catalog.metricIndex(id) !== expected++) {
      throw new Error(`Renderer metric ordinal does not match catalog order for '${id}'`);
    }
  }
  for (const { id, metric } of GEOMETRY_COUNTERS) {
    if (metric !== expected || catalog.metricIndex(id) !== expected++) {
      throw new Error(`Renderer metric ordinal does not match catalog order for '${id}'`);
    }
  }
  if (
    RendererMetric.GeometryVisiblePixels !== expected ||
    catalog.metricIndex("visibility.validKeyPixels") !== expected
  ) {
    throw new Error("Visibility metric ordinal does not match catalog order");
  }
  expected++;
  for (const { id, metric } of SHADOW_GEOMETRY_COUNTERS) {
    if (metric !== expected || catalog.metricIndex(id) !== expected++) {
      throw new Error(`Shadow geometry metric ordinal does not match catalog order for '${id}'`);
    }
  }
  for (const { id, metric } of VISIBILITY_COUNTERS.slice(1)) {
    if (metric !== expected || catalog.metricIndex(id) !== expected++) {
      throw new Error(`Visibility metric ordinal does not match catalog order for '${id}'`);
    }
  }
}
