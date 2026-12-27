import {
  DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  prepareRendererProfile,
  readDevToolsFrames,
  mountDevTools,
  type CaptureConditions
} from "../../engine/src/devtools.ts";
import type { Renderer, RendererConfig, ScreenSpaceReflectionResolution } from "../../engine/src/index.ts";
import { notifyDevToolsChange, registerDevToolsController } from "./devtools-bridge.ts";

export const DEMO_CAPTURE_BUDGET = Object.freeze({
  ...DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  captureFrames: 512,
  spansPerFrame: 4096,
  maxBytes: 512 * 1024 * 1024
});

function resolveDevToolsTheme(): "dark" | "light" {
  return document.documentElement.dataset.eenginePanelTheme === "alabaster" ? "light" : "dark";
}

/** Shared DevTools mount: no floating corner launcher button; controlled from the「诊断」tab or ` hotkey. */
function createDemoDevToolsUi(renderer: Renderer) {
  const host = document.createElement("div");
  host.className = "example-devtools-launcher";
  document.body.append(host);
  const panel = mountDevTools(host, renderer.devtoolsPort);
  panel.element.style.pointerEvents = "auto";
  panel.element.setAttribute("data-theme", resolveDevToolsTheme());
  panel.setVisible(false);

  const syncTheme = () => {
    panel.element.setAttribute("data-theme", resolveDevToolsTheme());
  };
  window.addEventListener("eengine-panel-theme-change", syncTheme);

  panel.onVisibilityChange = () => {
    notifyDevToolsChange();
  };

  const unregister = registerDevToolsController({
    isVisible: () => !panel.element.hidden,
    setVisible: (visible) => {
      syncTheme();
      panel.setVisible(visible);
    }
  });

  const keyHandler = (event: KeyboardEvent) => {
    if (
      event.key === "`" &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      (event.target === document.body || (event.target as HTMLElement)?.tagName === "CANVAS")
    ) {
      event.preventDefault();
      syncTheme();
      panel.setVisible(panel.element.hidden);
    }
  };
  window.addEventListener("keydown", keyHandler);
  return {
    panel,
    dispose() {
      unregister();
      window.removeEventListener("eengine-panel-theme-change", syncTheme);
      window.removeEventListener("keydown", keyHandler);
      panel.dispose();
      host.remove();
    }
  };
}

/** Recovered Renderers must dispose this binding and mount their new port. */
export async function mountDemoDevTools(renderer: Renderer): Promise<() => void> {
  if (new URLSearchParams(location.search).get("devtools") === "0") return () => {};
  return createDemoDevToolsUi(renderer).dispose;
}

export function demoDiagnosticExperiment(query: URLSearchParams): RendererConfig["diagnosticExperiment"] {
  const slice = query.get("nativeCostSlice");
  if (slice !== null && !["A", "B0", "B", "C", "D", "E", "F", "G", "K"].includes(slice)) {
    throw new Error("Unknown or retired diagnostic shader slice");
  }
  return Object.freeze({
    nativeCostSlice:
      (slice as NonNullable<RendererConfig["diagnosticExperiment"]>["nativeCostSlice"]) ?? undefined,
    vsmReceiverDemand: query.get("vsmDemandDiagnostics") === "1",
    nativeSurfaceBinTiming: query.get("nativeSurfaceBinTiming") === "1",
    nativeVtProbe:
      (query.get("nativeVtProbe") as NonNullable<RendererConfig["diagnosticExperiment"]>["nativeVtProbe"]) ?? undefined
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
  let panel: import("../../engine/src/devtools.ts").DevToolsPanel | null = null;
  let uiBinding: ReturnType<typeof createDemoDevToolsUi> | null = null;
  const owner = () => {
    const renderer = options.renderer();
    if (!renderer?.device) {
      throw new Error("Renderer is not initialized");
    }
    return renderer;
  };
  const disposeUi = () => {
    uiBinding?.dispose();
    uiBinding = null;
    panel = null;
  };
  const host = {
    disposeUi,
    async ui(visible: boolean) {
      const renderer = owner();
      if (!panel) {
        uiBinding = createDemoDevToolsUi(renderer);
        panel = uiBinding.panel;
      }
      panel.element.setAttribute("data-theme", resolveDevToolsTheme());
      panel.setVisible(visible);
      notifyDevToolsChange();
      return panel.viewStats;
    },
    uiStats() {
      return panel?.viewStats ?? null;
    },
    /** Local validation host access; not part of the engine public API. */
    inspectRenderer() {
      return owner();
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
          commandSpan: true,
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
          commandSpan: true,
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
      aoMode?: "performance" | "fast" | "directional" | "reference";
      sssr?: boolean;
      reflectionResolution?: ScreenSpaceReflectionResolution;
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
      if (settings.aoMode !== undefined) {
        renderer.setAmbientOcclusionSettings({ mode: settings.aoMode });
      }
      if (settings.sssr !== undefined) {
        renderer.setScreenSpaceReflectionsSettings({ enabled: settings.sssr });
      }
      if (settings.reflectionResolution !== undefined) {
        renderer.setScreenSpaceReflectionsSettings({ reflectionResolution: settings.reflectionResolution });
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
  if (new URLSearchParams(location.search).get("devtools") !== "0") {
    const timer = setInterval(() => {
      try {
        if (options.renderer()?.device) {
          clearInterval(timer);
          void host.ui(false);
        }
      } catch {}
    }, 100);
    setTimeout(() => clearInterval(timer), 15000);
  }
  return host;
}
