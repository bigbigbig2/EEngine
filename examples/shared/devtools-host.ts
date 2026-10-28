import {
  DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  prepareRendererProfile,
  readDevToolsFrames,
  mountDevTools,
  type Renderer,
  type RendererConfig,
  type CaptureConditions
} from "../../OEngine/src/index.ts";

export const DEMO_CAPTURE_BUDGET = Object.freeze({
  ...DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  captureFrames: 512,
  maxBytes: 512 * 1024 * 1024
});

/** Optional DOM host. A recovered Renderer must dispose this binding and mount its new port. */
export async function mountDemoDevTools(renderer: Renderer): Promise<() => void> {
  if (new URLSearchParams(location.search).get("devtools") !== "1") {
    return () => {};
  }
  const { mountDevTools } = await import("../../OEngine/src/devtools-ui/index.ts");
  const host = document.createElement("div");
  host.style.cssText =
    "position:fixed;right:12px;bottom:12px;width:min(1100px,calc(100vw - 24px));z-index:1000";
  const toggle = document.createElement("button");
  toggle.textContent = "Show / hide EEngine Tools";
  host.append(toggle);
  document.body.append(host);
  const panel = mountDevTools(host, renderer.devtoolsPort);
  let visible = true;
  toggle.onclick = () => {
    visible = !visible;
    panel.setVisible(visible);
  };
  return () => {
    panel.dispose();
    host.remove();
  };
}

export function demoDiagnosticExperiment(query: URLSearchParams): RendererConfig["diagnosticExperiment"] {
  const slice = query.get("nativeCostSlice");
  if (slice !== null && !["A", "B0", "B", "C", "D", "E", "F", "G", "K"].includes(slice)) {
    throw new Error("Unknown or retired diagnostic shader slice");
  }
  return Object.freeze({
    nativeCostSlice:
      (slice as NonNullable<RendererConfig["diagnosticExperiment"]>["nativeCostSlice"]) ?? undefined,
    vsmReceiverDemand: query.get("vsmDemandDiagnostics") === "1"
  });
}

/** Demo automation glue only. Every frame/capture read comes from the Renderer Runtime. */
export function createDevToolsHost(options: {
  renderer: () => Renderer | undefined;
  report: () => unknown;
  release: () => Promise<void>;
  setCamera: (
    position: readonly [number, number, number],
    target: readonly [number, number, number],
    cut: boolean
  ) => void;
  closeView: () => void;
  observations?: () => unknown;
  resetSamples?: () => void;
}) {
  let panel: import("../../OEngine/src/devtools-ui/DevToolsPanel.ts").DevToolsPanel | null = null;
  let panelHost: HTMLElement | null = null;
  const owner = () => {
    const renderer = options.renderer();
    if (!renderer?.device) {
      throw new Error("Renderer is not initialized");
    }
    return renderer;
  };
  const disposeUi = () => {
    panel?.dispose();
    panel = null;
    panelHost?.remove();
    panelHost = null;
  };
  return {
    disposeUi,
    async ui(visible: boolean) {
      const renderer = owner();
      if (!panel) {
        panelHost = document.createElement("div");
        panelHost.style.cssText =
          "position:fixed;right:12px;bottom:12px;width:min(1100px,calc(100vw - 24px));z-index:1000";
        const toggle = document.createElement("button");
        toggle.textContent = "Show / hide EEngine Tools";
        toggle.onclick = () => {
          if (panel) {
            panel.setVisible(panel.element.hidden);
          }
        };
        panelHost.append(toggle);
        document.body.append(panelHost);
        panel = mountDevTools(panelHost, renderer.devtoolsPort);
      }
      panel.setVisible(visible);
      return panel.viewStats;
    },
    uiStats() {
      return panel?.viewStats ?? null;
    },
    status() {
      const renderer = options.renderer();
      if (!renderer?.device) {
        return {
          ready: false,
          frame: 0,
          deviceLost: false,
          diagnosticFailure: null,
          mode: "off",
          capture: null,
          capacities: null,
          deviceMonitor: null
        };
      }
      return {
        ready: true,
        frame: renderer.frame_count,
        deviceLost: renderer.deviceLost,
        diagnosticFailure: renderer.devtoolsFailure,
        mode: renderer.devtools.mode,
        capture: renderer.devtools.captureProgress,
        capacities: renderer.devtools.capacities,
        deviceMonitor: renderer.devtools.jobRecords().find((job) => job.kind === "device-monitor") ?? null
      };
    },
    retention() {
      const renderer = owner();
      const port = renderer.devtoolsPort;
      const capacities = port.read.status().capacities;
      const frames = port.read.frames(capacities.frameSlots);
      return {
        sessionId: port.read.sessionId,
        capacities,
        frames: frames.length,
        oldest: frames[0]?.key ?? null,
        latest: frames.at(-1)?.key ?? null,
        observations: port.read.observations().length,
        jobs: renderer.devtools.jobRecords().length,
        controls: port.read.controls().length,
        dropped: port.read.status().dropped
      };
    },
    metadata(engine: { version: string | null; commit: string | null; dirty: boolean | null }) {
      owner().devtools.setCaptureMetadata({ engine });
    },
    select(options: {
      enabled: boolean;
      timestampEveryAttempts?: number;
      vsmHeaders?: boolean;
      geometryHeaders?: boolean;
    }) {
      const runtime = owner().devtools;
      runtime.selectProfile(
        prepareRendererProfile(runtime, {
          mode: "live",
          timestampEveryAttempts: options.timestampEveryAttempts ?? 4,
          vsmHeaders: options.vsmHeaders,
          geometryHeaders: options.geometryHeaders
        })
      );
      runtime.setMode(options.enabled ? "live" : "off");
    },
    beginCapture(options: {
      frames: number;
      warmup?: number;
      timestampEveryAttempts?: number;
      vsmHeaders?: boolean;
      geometryHeaders?: boolean;
      visibilityCounters?: boolean;
      counterEveryAttempts?: number;
      workFacts?: boolean;
      conditions?: CaptureConditions;
    }) {
      const runtime = owner().devtools,
        capacity = runtime.capacities;
      if (runtime.captureState === "finalized" || runtime.captureState === "partial") {
        runtime.releaseCapture();
      }
      runtime.startCapture({
        profileId: prepareRendererProfile(runtime, {
          mode: "capture",
          timestampEveryAttempts: options.timestampEveryAttempts ?? 1,
          vsmHeaders: options.vsmHeaders,
          geometryHeaders: options.geometryHeaders,
          visibilityCounters: options.visibilityCounters,
          counterEveryAttempts: options.counterEveryAttempts,
          producerGroups: options.workFacts ? ["work"] : []
        }),
        warmupSuccessfulFrames: options.warmup ?? 0,
        conditions: options.conditions,
        limits: {
          maxFrames: options.frames,
          maxBytes: capacity.budgetBytes,
          maxSpansPerFrame: capacity.spansPerFrame,
          maxMetricSamplesPerFrame: capacity.metricsPerFrame,
          maxJobs: capacity.maxJobs,
          maxTopologyVersions: capacity.maxTopologies,
          prepareTimeoutMs: 120000,
          warmupTimeoutMs: 120000,
          maxRecordDurationMs: 120000,
          drainTimeoutMs: 10000
        }
      });
      runtime.capturePrepared();
      owner().observeDevToolsResources();
      return runtime.captureProgress;
    },
    capture() {
      return owner().devtools.captureDocument();
    },
    exportJson() {
      return owner().devtoolsPort.control.exportJson();
    },
    releaseCapture() {
      owner().devtools.releaseCapture();
    },
    frames() {
      return readDevToolsFrames(owner().devtools);
    },
    observations() {
      return options.observations?.() ?? null;
    },
    resetSamples() {
      if (!options.resetSamples) {
        throw new Error("This example does not expose measurement sample reset");
      }
      options.resetSamples();
    },
    temporal() {
      return owner().temporalHistoryEvidence();
    },
    vsm() {
      return { capabilities: owner().vsmCapabilities, diagnostics: owner().vsmDiagnostics() };
    },
    setVsm(settings: Parameters<Renderer["setVsmSettings"]>[0]) {
      owner().setVsmSettings(settings);
    },
    resources() {
      const renderer = owner();
      const id = renderer.observeDevToolsResources();
      return {
        id,
        records: renderer.devtools.observationRecords(),
        dropped: renderer.devtools.droppedAuxiliaryRecords
      };
    },
    setEffects(settings: {
      ao?: boolean;
      sssr?: boolean;
      temporal?: boolean;
      bloom?: boolean;
      shadows?: boolean;
      hzb?: boolean;
      lateHzb?: boolean;
      renderScale?: number;
      admissionProfile?: "latency" | "throughput";
    }) {
      const renderer = owner();
      if (settings.ao !== undefined) {
        renderer.setAmbientOcclusionSettings({ enabled: settings.ao });
      }
      if (settings.sssr !== undefined) {
        renderer.setScreenSpaceReflectionsSettings({ enabled: settings.sssr });
      }
      if (settings.temporal !== undefined) {
        renderer.fsr3_enabled = settings.temporal;
        renderer.temporal_jitter_enabled = settings.temporal;
      }
      if (settings.bloom !== undefined) {
        renderer.bloom_enabled = settings.bloom;
      }
      if (settings.shadows !== undefined) {
        renderer.shadowVisibilityEnabled = settings.shadows;
      }
      if (settings.hzb !== undefined) {
        renderer.packed_visibility_hzb_enabled = settings.hzb;
      }
      if (settings.lateHzb !== undefined) {
        renderer.packed_visibility_current_hzb_late_recheck_enabled = settings.lateHzb;
      }
      if (settings.renderScale !== undefined) {
        renderer.setResolutionScale(settings.renderScale);
      }
      if (settings.admissionProfile !== undefined) {
        renderer.frameAdmissionProfile = settings.admissionProfile;
      }
      renderer.invalidateTemporalHistory();
    },
    setCamera(
      position: readonly [number, number, number],
      target: readonly [number, number, number],
      cut = true
    ) {
      options.setCamera(position, target, cut);
    },
    closeView() {
      options.closeView();
    },
    report: options.report,
    async release() {
      disposeUi();
      await options.release();
    }
  };
}
