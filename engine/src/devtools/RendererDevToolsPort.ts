import type { Renderer } from "../render/pipeline/RendererCore.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { FrameHandle } from "./FrameIdentity.js";
import { validateCaptureConditions, type CaptureStart } from "./Capture.js";
import {
  RENDER_DEBUG_VIEW_OPTIONS,
  getRenderDebugViewStatus,
  RenderDebugView as DebugView,
  type RenderDebugView
} from "../debug/RenderDebugView.js";
import { prepareRendererProfile } from "./RendererInstrumentation.js";
import type {
  DevToolsPort,
  DevToolsProfile,
  RendererControlRequest,
  ControlReceipt
} from "./DevToolsPort.js";

// These existing debug products require the actual XeGTAO intermediate owner.
const AO_INTERMEDIATE_VIEWS: readonly RenderDebugView[] = [
  DebugView.AoSpatial,
  DebugView.AoTemporal,
  DebugView.AoRaw,
  DebugView.AoEdges,
  DebugView.AoNormal,
  DebugView.AoViewDepth,
  DebugView.AoDepthMip1,
  DebugView.AoDepthMip2,
  DebugView.AoDepthMip3,
  DebugView.AoDepthMip4
];

/** Composition-only adapter. The UI receives port, not this Renderer binding. */
export class RendererDevToolsPort {
  readonly port: DevToolsPort;
  private profile: DevToolsProfile = "daily";
  private readonly pending = new Map<string, number>();
  constructor(private readonly renderer: Renderer) {
    const runtime = renderer.devtools;
    const debugViews = Object.freeze(RENDER_DEBUG_VIEW_OPTIONS.map((view) => Object.freeze({ ...view })));
    this.port = Object.freeze({
      read: Object.freeze({
        sessionId: runtime.sessionId,
        catalog: runtime.catalog,
        status: () => ({
          revision: runtime.revision,
          mode: runtime.mode,
          capture: runtime.captureProgress,
          capacities: runtime.capacities,
          dropped: runtime.droppedAuxiliaryRecords,
          deviceLost: renderer.deviceLost
        }),
        frames: (limit: number, captureOnly = false, offset = 0) =>
          runtime.frameOverviews(Math.min(limit, runtime.capacities.frameSlots), captureOnly, offset),
        snapshot: runtime.snapshot.bind(runtime),
        capture: (maxBytes?: number) => runtime.captureDocument(undefined, maxBytes),
        topology: runtime.topology.bind(runtime),
        configuration: runtime.configuration.bind(runtime),
        observations: runtime.observationRecords.bind(runtime),
        controls: runtime.controlRecords.bind(runtime),
        subscribe: runtime.subscribe.bind(runtime),
        debugViews: () => {
          const aoAvailable = this.aoProductsAvailable();
          return debugViews.map((view) =>
            AO_INTERMEDIATE_VIEWS.includes(view.view) && !aoAvailable
              ? {
                  ...view,
                  status: "unsupported" as const,
                  reason:
                    "Requires enabled nonzero AO and a retained lit-scene XeGTAO producer; enable Live first"
                }
              : view
          );
        }
      }),
      control: Object.freeze({
        mode: (mode: "off" | "live") => {
          if (mode === "live") {
            runtime.selectProfile(this.prepare("live"));
          }
          runtime.setMode(mode);
        },
        profile: (profile: DevToolsProfile) => {
          if (!["daily", "work", "visibility"].includes(profile)) {
            throw new Error("Unknown profile");
          }
          if (runtime.mode === "live") {
            runtime.selectProfile(this.prepare("live", profile));
          }
          this.profile = profile;
        },
        capture: (frames: number, options?: Pick<CaptureStart, "conditions" | "warmupSuccessfulFrames">) => {
          const c = runtime.capacities;
          if (!Number.isSafeInteger(frames) || frames < 1 || frames > c.captureFrameSlots) {
            throw new RangeError("Capture frame count exceeds configured capacity");
          }
          if (options?.conditions) {
            validateCaptureConditions(options.conditions);
          }
          const warmup = options?.warmupSuccessfulFrames ?? 0;
          if (!Number.isSafeInteger(warmup) || warmup < 0) {
            throw new RangeError("Invalid capture warmup frame target");
          }
          const profileId = this.prepare("capture");
          if (runtime.captureState === "finalized" || runtime.captureState === "partial") {
            runtime.releaseCapture();
          }
          runtime.startCapture({
            conditions: options?.conditions,
            warmupSuccessfulFrames: options?.warmupSuccessfulFrames,
            profileId,
            limits: {
              maxFrames: frames,
              maxBytes: c.budgetBytes,
              maxSpansPerFrame: c.spansPerFrame,
              maxMetricSamplesPerFrame: c.metricsPerFrame,
              maxJobs: c.maxJobs,
              maxTopologyVersions: c.maxTopologies,
              prepareTimeoutMs: 120000,
              warmupTimeoutMs: 120000,
              maxRecordDurationMs: 120000,
              drainTimeoutMs: 10000
            }
          });
          runtime.capturePrepared();
          renderer.observeDevToolsResources();
        },
        stop: () => runtime.stopCapture("user"),
        release: () => runtime.releaseCapture(),
        exportJson: () => runtime.exportJsonChunks(),
        checkpoint: () => {
          renderer.observeDevToolsResources();
        },
        request: (request: RendererControlRequest) => this.request(request)
      })
    });
  }
  private prepare(mode: "live" | "capture", profile = this.profile): string {
    return prepareRendererProfile(this.renderer.devtools, {
      mode,
      timestampEveryAttempts: mode === "capture" ? 1 : 4,
      commandSpan: true,
      geometryHeaders: profile === "work",
      vsmHeaders: profile === "work",
      visibilityCounters: mode === "capture" && profile === "visibility",
      producerGroups: profile === "work" ? ["work", "weather"] : [],
    });
  }
  private aoProductsAvailable(): boolean {
    const settings = this.renderer.ambientOcclusionSettings;
    if (!settings.enabled || settings.strength <= 0) {
      return false;
    }
    const row = this.renderer.devtools.frameOverviews(1)[0];
    return (
      row?.topologyId !== null &&
      row?.topologyId !== undefined &&
      (this.renderer.devtools.topology(row.topologyId)?.passes.some((pass) => pass.owner === "xeGtaoMain") ??
        false)
    );
  }
  private request(request: RendererControlRequest): ControlReceipt {
    const runtime = this.renderer.devtools;
    const effects =
      request.id === "admission" ? ["next-frame"] : ["next-frame", "history-reset", "graph-rebuild"];
    let id: number | null;
    try {
      id = runtime.requestControl(request.id, request.value, effects);
    } catch (error) {
      return {
        requestId: null,
        phase: "rejected",
        reason: error instanceof Error ? error.message : String(error),
        effects
      };
    }
    if (id === null) {
      return { requestId: null, phase: "rejected", reason: "Control capacity exhausted", effects };
    }
    try {
      if (this.renderer.deviceLost) {
        throw new Error("Device lost: reconnect to replacement Renderer");
      }
      switch (request.id) {
        case "ao":
        case "sssr":
        case "bloom":
        case "shadows":
        case "hzb":
        case "temporal":
        case "lateHzb":
          if (typeof request.value !== "boolean") {
            throw new TypeError("Expected boolean");
          }
          if (
            request.id === "ao" &&
            !request.value &&
            AO_INTERMEDIATE_VIEWS.includes(this.renderer.render_debug_view)
          ) {
            throw new Error("Select none before disabling AO while an AO intermediate view is active");
          }
          break;
        case "renderScale":
          if (!Number.isFinite(request.value) || request.value <= 0 || request.value > 1) {
            throw new RangeError("Scale must be in (0, 1]");
          }
          break;
        case "vsmBudget":
          if (!Number.isSafeInteger(request.value) || request.value < 1 || request.value > 2048) {
            throw new RangeError("VSM budget must be integer 1..2048");
          }
          break;
        case "admission":
          if (request.value !== "latency" && request.value !== "throughput") {
            throw new Error("Invalid admission profile");
          }
          break;
        case "debugView":
          if (!RENDER_DEBUG_VIEW_OPTIONS.some((view) => view.view === request.value)) {
            throw new Error("Unknown debug view");
          }
          if (getRenderDebugViewStatus(request.value as RenderDebugView).status === "unsupported") {
            throw new Error("Debug view has no supported producer");
          }
          if (
            AO_INTERMEDIATE_VIEWS.includes(request.value as RenderDebugView) &&
            !this.aoProductsAvailable()
          ) {
            throw new Error(
              "AO intermediate debug view requires retained lit-scene AO evidence and enabled nonzero AO"
            );
          }
          break;
        default:
          throw new Error("Unknown renderer control");
      }
      const previous = this.pending.get(request.id);
      switch (request.id) {
        case "ao":
          this.renderer.setAmbientOcclusionSettings({ enabled: request.value });
          break;
        case "sssr":
          this.renderer.setScreenSpaceReflectionsSettings({ enabled: request.value });
          break;
        case "bloom":
          this.renderer.bloom_enabled = request.value;
          break;
        case "shadows":
          this.renderer.shadowVisibilityEnabled = request.value;
          break;
        case "hzb":
          this.renderer.packed_visibility_hzb_enabled = request.value;
          break;
        case "temporal":
          this.renderer.fsr3_enabled = request.value;
          this.renderer.temporal_jitter_enabled = request.value;
          break;
        case "lateHzb":
          this.renderer.packed_visibility_current_hzb_late_recheck_enabled = request.value;
          break;
        case "vsmBudget":
          this.renderer.setVsmSettings({ dirtyPageBudget: request.value });
          break;
        case "renderScale":
          this.renderer.setResolutionScale(request.value);
          break;
        case "admission":
          this.renderer.frameAdmissionProfile = request.value;
          break;
        case "debugView":
          this.renderer.render_debug_view = request.value as RenderDebugView;
          break;
      }
      if (request.id !== "admission") {
        this.renderer.invalidateTemporalHistory();
      }
      if (previous !== undefined) {
        runtime.controlPhase(previous, "rejected", "Superseded before submission");
      }
      this.pending.set(request.id, id);
      runtime.controlPhase(id, "accepted");
      return { requestId: id, phase: "accepted", reason: null, effects };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      runtime.controlPhase(id, "rejected", reason);
      return { requestId: id, phase: "rejected", reason, effects };
    }
  }
  /** Called once per real admitted command; no closure when there is no pending request. */
  observeCommand(command: GPUCommandContext, frame: FrameHandle | null): void {
    if (!this.pending.size) {
      return;
    }
    const requests = [...this.pending];
    command.observeSubmission({
      submitted: () => {
        for (const [control, id] of requests) {
          if (this.pending.get(control) !== id) {
            continue;
          }
          this.renderer.devtools.controlPhase(id, "applied", null, frame);
          this.pending.delete(control);
        }
      },
      aborted: () => {}, // Retry retains accepted requests; aborted work was never applied.
      failed: () => {}
    });
  }
}
