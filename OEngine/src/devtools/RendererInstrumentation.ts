import { DevToolsRuntime } from "./DevToolsRuntime.js";
import { MetricCatalog, type InstrumentationProfile, type MetricSelection } from "./MetricCatalog.js";
import type { CapturedConfiguration, CapturedTopology } from "./CaptureSchema.js";
import type { FrameHandle } from "./FrameIdentity.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import { GPUFrameTimingRing } from "../framegraph/GPUFrameTiming.js";
import { GpuTimingRuntime } from "./GpuTimingRuntime.js";
import { GpuMetricReadback } from "./GpuMetricReadback.js";
import {
  GPU_COUNTER_BYTE_SIZE,
  counterByteOffset,
  type GpuCounterFieldName
} from "../debug/GpuFrameCounters.js";
import { NATIVE_SCOPE_CATALOG } from "./NativeScopeCatalog.js";
import type { StoreBudget } from "./FrameStore.js";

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
  VsmPendingPages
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
    "ShadeGPUCommandContext",
    "Explicit command-owned writeBuffer/staging logical bytes; unframed uploads excluded",
    "byte"
  ],
  [
    "command.bufferCopyBytes",
    "ShadeGPUCommandContext",
    "Explicit command copyBufferToBuffer logical bytes; raw native copies excluded",
    "byte"
  ],
  [
    "command.bufferClearBytes",
    "ShadeGPUCommandContext",
    "Explicit command clearBuffer logical bytes; raw native clears excluded",
    "byte"
  ],
  [
    "command.readbackBytes",
    "ShadeGPUCommandContext",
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
    source: "VsmAtlasRasterPass allocation[2]"
  }
] as const;
export const DEFAULT_RENDERER_DEVTOOLS_BUDGET: StoreBudget = Object.freeze({
  liveFrames: 120,
  captureFrames: 64,
  spansPerFrame: 512,
  metricsPerFrame: 32,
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
  }
): string {
  const timestamps = options.timestampEveryAttempts ?? (options.mode === "live" ? 4 : 1);
  const counters = options.counterEveryAttempts ?? timestamps;
  const id = options.mode + "-native-" + timestamps + "-" + counters + "-" + Boolean(options.vsmHeaders);
  if (!runtime.profile(id)) {
    runtime.registerProfile(
      {
        id,
        mode: options.mode,
        groups: options.vsmHeaders ? ["host", "vsm"] : ["host"],
        timestampScopes: runtime.catalog.scopes
          .filter((scope) => scope.domain === "gpu")
          .map((scope) => scope.id),
        timestampEveryAttempts: timestamps,
        maxGpuIntervals: 384,
        maxReadbackBytesPerSample: 384 * 16 + (options.vsmHeaders ? GPU_COUNTER_BYTE_SIZE : 0),
        experimentId: null
      },
      runtime.catalog.metrics
        .map(
          (metric, index): MetricSelection => ({
            metric: index,
            capability: metric.origin === "gpu" && !options.vsmHeaders ? "not-instrumented" : "supported",
            everyAttempts: metric.origin === "gpu" ? counters : 1,
            reason: metric.origin === "gpu" && !options.vsmHeaders ? "VSM header group not enabled" : null
          })
        )
        .filter(
          (selection) =>
            runtime.catalog.metrics[selection.metric]!.group !== "device" &&
            (options.vsmHeaders || runtime.catalog.metrics[selection.metric]!.origin !== "gpu")
        )
    );
  }
  return id;
}

/** Renderer producer/resource owner, never a second profiler or history. Runtime is the only writer/store. */
export class RendererInstrumentation {
  readonly runtime: DevToolsRuntime;
  readonly metricCount = CPU_METRICS.length + VSM_COUNTERS.length;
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
      }))
    ];
    const catalog = new MetricCatalog(metrics, NATIVE_SCOPE_CATALOG);
    this.runtime = new DevToolsRuntime({
      sessionId: "renderer-" + crypto.randomUUID(),
      catalog,
      budget: budget ?? DEFAULT_RENDERER_DEVTOOLS_BUDGET,
      onProfilePrepare: (profile) => this.prepare(profile),
      onInstrumentationIdle: () => this.retire()
    });
    for (const mode of ["live", "capture"] as const) {
      for (const counters of [false, true]) {
        const descriptor: InstrumentationProfile = {
          id: mode + (counters ? "-vsm" : ""),
          mode,
          groups: counters ? ["host", "vsm"] : ["host"],
          timestampScopes: NATIVE_SCOPE_CATALOG.filter((scope) => scope.domain === "gpu").map(
            (scope) => scope.id
          ),
          maxGpuIntervals: 384,
          maxReadbackBytesPerSample: 384 * 16 + (counters ? GPU_COUNTER_BYTE_SIZE : 0),
          timestampEveryAttempts: mode === "live" ? 4 : 1,
          experimentId: null
        };
        this.runtime.registerProfile(
          descriptor,
          metrics
            .map(
              (metric, index): MetricSelection => ({
                metric: index,
                capability: metric.origin === "gpu" && !counters ? "not-instrumented" : "supported",
                everyAttempts: mode === "live" ? 4 : 1,
                reason: metric.origin === "gpu" && !counters ? "VSM header group not enabled" : null
              })
            )
            .filter(
              (selection) =>
                metrics[selection.metric]!.group !== "device" &&
                (counters || metrics[selection.metric]!.origin !== "gpu")
            )
        );
      }
    }
    this.runtime.selectProfile("live");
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
    return (
      frame !== null &&
      this.counterBuffer !== null &&
      this.runtime.requestMetric(frame, RendererMetric.VsmDirtyPages) !== null
    );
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
    if (!this.device || !this.accounting) {
      throw new Error("Initialize the Renderer before enabling DevTools");
    }
    if (profile.maxGpuIntervals > 384) {
      throw new RangeError("Renderer timestamp profile exceeds its prepared 384 interval capacity");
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
      const ring = new GPUFrameTimingRing(this.device, 3, 384, this.accounting);
      ring.prepare();
      this.ring = ring;
      this.timing = new GpuTimingRuntime(this.runtime, ring);
    }
    if (profile.groups.includes("vsm") && !this.counterBuffer) {
      const buffer = this.device.createBuffer({
        label: "DevTools/VSM header sample",
        size: GPU_COUNTER_BYTE_SIZE,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE
      });
      try {
        this.readback = new GpuMetricReadback(this.device, this.runtime, {
          byteLength: GPU_COUNTER_BYTE_SIZE,
          label: "DevTools/VSM header",
          accounting: this.accounting,
          fields: VSM_COUNTERS.map(({ field, metric }) => ({
            metric,
            byteOffset: counterByteOffset(field),
            encoding: "u32" as const
          }))
        });
        this.counterHandle = this.accounting.created(
          { kind: "buffer", category: "profiler", owner: "DevTools/VSM", bytes: GPU_COUNTER_BYTE_SIZE },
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
