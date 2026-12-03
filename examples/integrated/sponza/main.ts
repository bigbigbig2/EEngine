import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  type ExposureDiagnostics,
  type PhysicalLightingDiagnostic,
  type RenderDebugViewName
} from "../../../engine/src/index.ts";
import { TransparencyMode } from "../../../engine/src/material/enums.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { readDevToolsFrames, nativeScopeSummary } from "../../../engine/src/devtools/index.ts";

import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import {
  DEMO_CAPTURE_BUDGET,
  createDevToolsHost,
  demoDiagnosticExperiment,
  mountDemoDevTools
} from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { setupAoControls } from "../../shared/ao-controls.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { setupVsmControls, VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import { calendarSunDirection, formatSunDay, formatSunTime } from "../../shared/sun-calendar.ts";
import { SPONZA_EXPOSURE, SPONZA_GI, SPONZA_PRESENTATION_EV, SPONZA_RESOURCE_BUDGET, SPONZA_VIEWS } from "./preset.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

const element = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing Sponza element #${id}`);
  return value as T;
};

const query = new URLSearchParams(location.search);
/**
 * Construction-time feature switches for bisecting, e.g. `?vsm=0&ao=0&ssr=0&hzb=0&gi=0`.
 * They choose the Renderer configuration and the panel defaults before the first
 * frame, so no feature is toggled at runtime. Absent keys keep the preset.
 */
const featureSwitch = (key: string): boolean | undefined => (query.has(key) ? query.get(key) !== "0" : undefined);
const FEATURE_OVERRIDES = Object.freeze({
  vsm: featureSwitch("vsm"),
  ao: featureSwitch("ao"),
  ssr: featureSwitch("ssr"),
  hzb: featureSwitch("hzb"),
  gi: featureSwitch("gi")
});
// Default 0.75 internal scale with FSR3 + jitter to 1080p output: on a GTX 1650 Ti the
// frame drops from ~20.7 to ~15.3 ms (docs/performance/README.md 2.2i). ?renderScale=1
// starts native with TAA (validation labs pass it so baselines stay comparable).
const SPONZA_DEFAULT_RENDER_SCALE = 0.75;
const RENDER_SCALE = ((): number => {
  const value = query.get("renderScale");
  if (value === null) return SPONZA_DEFAULT_RENDER_SCALE;
  const scale = Number(value);
  if (!(scale > 0 && scale <= 1)) throw new RangeError("renderScale must be in (0, 1]");
  return scale;
})();
const canvas = element<HTMLCanvasElement>("viewport");
const scene = new Scene();
const camera = new PerspectiveCamera();
const abort = new AbortController();
const started = performance.now();
const phases: { phase: string; atMs: number }[] = [];
const gpuErrors: string[] = [];
const cpu: number[] = [];
const intervals: number[] = [];
let phase = "Initializing WebGPU";
let failure: string | null = null;
let renderer: Renderer | undefined;
let controls: FirstPersonControls | undefined;
let pacing: ExampleFramePacing | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let loading: Promise<void> | undefined;
let releasePromise: Promise<void> | undefined;
let disposeDevTools: (() => void) | undefined;
let resizeObserver: ResizeObserver | undefined;
let ready = false;
// Full shading (no bootstrap), complete current-view textures and live GI.
let fullQualityMs: number | null = null;
let giLiveMs: number | null = null;
let closing = false;
let paused = query.has("paused");
let initialized = false;
let frameId = 0;
let refreshId = 0;
let previousSubmit: number | null = null;
let lastSnapshot: ReturnType<typeof liveReport> | undefined;
let teardown: Record<string, unknown> | null = null;
let exposureDiagnostic: ExposureDiagnostics | null = null;
let latestCompletion: Promise<void> = Promise.resolve();
let sourceInfo: Record<string, unknown> | null = null;
const pendingFrames = new Set<{ reject: (error: unknown) => void }>();
let manualSunDirection: readonly [number, number, number] = [0.39036003, 0.8922514, 0.22306285];
const fixedExposure = Number(query.get("fixedExposure") ?? SPONZA_EXPOSURE.fixedExposure);
// Interactive default is eye adaptation; validation captures keep fixed exposure.
const autoExposure =
  (query.get("exposure") ??
    (query.has("performanceCapture") || query.has("fixedExposure") ? "fixed" : SPONZA_EXPOSURE.mode)) === "auto";
const exposurePreset = SPONZA_EXPOSURE.settings;
const exposureNumber = (key: string, fallback: number) => Number(query.get(key) ?? fallback);
/** "log:ev,log:ev" <-> compensation points (URL form of the curve). */
const parseCurve = (text: string | null, fallback: readonly (readonly [number, number])[]) =>
  text === null
    ? fallback
    : text
        .split(",")
        .filter(Boolean)
        .map((point) => point.split(":").map(Number) as unknown as readonly [number, number]);
const formatCurve = (curve: readonly (readonly [number, number])[]) =>
  curve.map(([log, ev]) => `${log}:${ev}`).join(",");
const exposure = {
  lowPercentile: exposureNumber("exposureLow", exposurePreset.lowPercentile),
  highPercentile: exposureNumber("exposureHigh", exposurePreset.highPercentile),
  highlightHeadroom: exposureNumber("exposureHeadroom", exposurePreset.highlightHeadroom),
  highlightBand: exposureNumber("exposureHighlightBand", exposurePreset.highlightBand),
  meteringCenterWeight: exposureNumber("exposureCenter", exposurePreset.meteringCenterWeight),
  keyValue: exposureNumber("exposureKey", exposurePreset.keyValue),
  minAdaptedLogLuminance: exposureNumber("exposureMinAdapted", exposurePreset.minAdaptedLogLuminance),
  maxAdaptedLogLuminance: exposureNumber("exposureMaxAdapted", exposurePreset.maxAdaptedLogLuminance),
  compensationCurve: parseCurve(query.get("exposureCurve"), exposurePreset.compensationCurve),
  speedUp: exposureNumber("exposureSpeedUp", exposurePreset.speedUp),
  speedDown: exposureNumber("exposureSpeedDown", exposurePreset.speedDown)
};

function setPhase(value: string): void {
  if (closing || phase === value) return;
  phase = value;
  phases.push({ phase, atMs: performance.now() - started });
  element("phase").textContent = value;
}
function append(values: number[], value: number): void {
  values.push(value);
  if (values.length > 600) values.shift();
}
function percentile(values: readonly number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!
  };
}
function resetSamples(): void {
  cpu.length = 0;
  intervals.length = 0;
  previousSubmit = null;
}
function quality() {
  const runtime = initialized ? renderer?.graphics.render_world.runtime(scene) : undefined;
  const leaves = new Set(
    runtime?.appearancePrograms.flatMap((program) =>
      program.samples.map((sample) => sample.binding.texture)
    ) ?? []
  );
  const products = new Set([...leaves].map((texture) => texture.image_source?.identity));
  const masks =
    runtime?.materials.filter((material) => material.transparency_mode === TransparencyMode.AlphaTested) ??
    [];
  return {
    liveProducts: products.size,
    textureLeaves: leaves.size,
    fullMips: [...leaves].every((texture) => {
      const d = texture.image_source?.directory;
      return (
        !!d && d.schemaVersion === 6 && d.mipCount === Math.floor(Math.log2(Math.max(d.width, d.height))) + 1
      );
    }),
    maskMaterials: masks.length,
    exactMasks: masks.every((material) =>
      material.texture_albedo?.image_source?.directory.planes.some(
        (plane) => plane.semantic === "exact-r" && plane.target === "r8" && plane.mode === "resident"
      )
    ),
    materialOverrides: false,
    qualitySearchPassed: false
  };
}
function observeQuality(active: Renderer | undefined): void {
  if (!active || fullQualityMs !== null || closing || active.sceneUsesBootstrapShading(scene)) return;
  const evidence = active.graphics.texture_residency_if_created?.evidence();
  const texturesReady =
    evidence !== undefined &&
    (evidence.virtual?.sources ? evidence.virtual.complete && !evidence.virtual.limited : evidence.pendingTextureCount === 0) &&
    !evidence.pendingTextureCount;
  const giEnabled = active.globalIlluminationSettings.enabled;
  const giReady = !giEnabled || active.globalIlluminationEvidence(scene)?.worldReady === true;
  if (giEnabled && giReady && giLiveMs === null) {
    giLiveMs = performance.now() - started;
    setPhase("GI world live");
  }
  if (texturesReady && giReady) {
    fullQualityMs = performance.now() - started;
    setPhase("Current-view texture demand ready / GI live");
  }
}
function liveReport() {
  const active = initialized ? renderer : undefined;
  observeQuality(active);
  // Async preparation creates deferred attempts too; inspect the bounded store
  // before filtering, rather than let the last 32 empty attempts hide submits.
  const capturedFrames = active ? readDevToolsFrames(active.devtools) : [];
  const gpu = active
    ? capturedFrames
        .map((frame) => nativeScopeSummary(active.devtools, frame))
        .filter((scope) => scope.commandSpanMs !== null)
    : [];
  return {
    schema: "sponza-integrated-v1",
    ready,
    closing,
    paused,
    phase,
    failure,
    frame: active?.frame_count ?? 0,
    elapsedMs: performance.now() - started,
    phases: [...phases],
    source: sourceInfo,
    asset: cooked?.manifest.source ?? null,
    initialization: cooked?.initialization ?? null,
    quality: quality(),
    gpuErrors: [...gpuErrors],
    camera: { position: [camera.position.x, camera.position.y, camera.position.z], fov: camera.fovDegrees },
    viewport: {
      width: active?.resolutionEvidence().output[0] ?? 0,
      height: active?.resolutionEvidence().output[1] ?? 0,
      scale: active?.internal_resolution_scale ?? 1
    },
    effects: active
      ? {
          vsm: active.shadowVisibilityEnabled,
          vsmSettings: active.vsmSettings,
          ao: active.ambientOcclusionSettings,
          ssr: active.screenSpaceReflectionsSettings,
          gi: active.globalIlluminationSettings,
          fsr3: active.fsr3_enabled,
          jitter: active.temporal_jitter_enabled,
          bloom: active.bloom_enabled,
          debug: active.render_debug_view,
          autoExposure,
          fixedExposure,
          presentationEv: Number(ui.value("display-exposure"))
        }
      : null,
    gi: active?.globalIlluminationEvidence(scene) ?? null,
    refinement: active?.sceneRefinementEvidence(scene) ?? null,
    load: {
      fullGeometrySettled: active?.sceneRefinementEvidence(scene)?.phase === "view-settled",
      fullQualityMs,
      giLiveMs
    },
    texture: active?.graphics.texture_residency_if_created?.evidence() ?? null,
    geometry: active ? geometryProductGpuBudgetEvidence(active.device) : null,
    streaming: active?.geometryStreamingEvidence(scene) ?? null,
    memory: active?.memoryEvidence() ?? null,
    accounting: active?.graphics.resource_accounting.snapshot(true) ?? null,
    submission: active?.frameSubmissionEvidence() ?? null,
    profiling: {
      mode: active?.devtools.mode,
      diagnosticFailure: active?.devtoolsFailure,
      frames: capturedFrames
        .filter((frame) => frame.timings.length > 0)
        .slice(-4)
        .map((frame) => ({
          incomplete: frame.incompleteReasons,
          timings: frame.timings.map((timing) => ({
            scope: timing.scopeId,
            status: timing.status,
            reason: timing.reason,
            durationMs: timing.durationMs
          }))
        }))
    },
    timing: {
      renderCallMs: percentile(cpu),
      submissionIntervalMs: percentile(intervals),
      framesPerSecond: intervals.length ? (1000 * intervals.length) / intervals.reduce((sum, value) => sum + value, 0) : null,
      completeCommandGpuMs: percentile(
        gpu.flatMap((scope) => (scope.commandSpanMs === null ? [] : [scope.commandSpanMs]))
      ),
      note: "CPU: render() calls that produced a frame. framesPerSecond: produced frames per second over the window (mean interval). GPU uses the complete command span, including GI and copies."
    },
    budget: SPONZA_RESOURCE_BUDGET,
    exposureDiagnostic
  };
}
function report() {
  return closing
    ? { ...lastSnapshot, closing, ready: false, phase, failure, gpuErrors: [...gpuErrors], teardown }
    : liveReport();
}
const vsmControls = setupVsmControls(ui, () => renderer, resetSamples);
const aoControls = setupAoControls(
  ui,
  () => renderer,
  resetSamples,
  (view) => {
    ui.set("debug-view", view);
    sssrControls.refresh();
  }
);
const sssrControls = setupSssrControls(ui, () => renderer, resetSamples);

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  controls?.stop();
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  controls?.setOrientation();
  camera.update();
  if (cut) renderer?.invalidateTemporalHistory();
  resetSamples();
}
function viewpoint(name: string): void {
  if (name === "overview") {
    const framing = cooked?.framing;
    if (!framing) return;
    const c = framing.center,
      r = framing.radius;
    setCamera([c[0] - r * 1.3, c[1] + r, c[2] + r * 1.5], c);
  } else {
    const view = SPONZA_VIEWS[name as keyof typeof SPONZA_VIEWS];
    if (!view) throw new Error(`Unknown Sponza viewpoint ${name}`);
    setCamera(view.position, view.target);
  }
}
function resize(): void {
  if (!initialized || closing || !renderer) return;
  const bounds = canvas.parentElement!.getBoundingClientRect();
  renderer.resize(Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)));
  camera.aspect = renderer.aspect_ratio;
  camera.update();
}
function syncEffects(): void {
  if (!renderer) return;
  renderer.shadowVisibilityEnabled = ui.flag("vsm");
  renderer.setAmbientOcclusionSettings({ enabled: ui.flag("xegtao") });
  renderer.setScreenSpaceReflectionsSettings({ enabled: ui.flag("ssr") });
  renderer.setGlobalIlluminationSettings({
    enabled: ui.flag("gi"),
    profile: ui.value("gi-profile") as typeof SPONZA_GI.profile
  });
  renderer.bloom_enabled = ui.flag("bloom");
  renderer.fsr3_enabled = ui.flag("fsr3");
  if (!renderer.fsr3_enabled) {
    ui.set("jitter", false);
    ui.set("render-scale", "1");
  }
  renderer.internal_resolution_scale = Number(ui.value("render-scale"));
  renderer.temporal_jitter_enabled = ui.flag("jitter");
  renderer.packed_visibility_hzb_enabled = ui.flag("hzb");
  ui.text("render-scale-value", `${Math.round(renderer.internal_resolution_scale * 100)}%`);
  aoControls.refresh();
  sssrControls.refresh();
  resetSamples();
}
function syncPresentationExposure(): void {
  const ev = Number(ui.value("display-exposure"));
  renderer?.setPresentationExposure(2 ** ev);
  ui.text("display-exposure-value", `${ev >= 0 ? "+" : ""}${ev.toFixed(2)} EV`);
}

function compareGi(mode: "all" | "direct-only"): void {
  ui.set("gi", true);
  ui.set("debug-view", "none");
  if (renderer) renderer.render_debug_view = "none";
  ui.set("lighting-contribution", mode === "direct-only" ? "direct-only" : "all");
  syncEffects();
  applySun();
}
function applySun(): void {
  const position = ui.flag("sun-calendar")
    ? calendarSunDirection({
        dayOfYear: Number(ui.value("sun-day")),
        timeOfDay: Number(ui.value("sun-time")),
        latitude: Number(ui.value("sun-latitude")),
        longitude: Number(ui.value("sun-longitude"))
      })
    : null;
  const intensity = Number(ui.value("sun"));
  scene.physical_environment.setSun(position?.direction ?? manualSunDirection, [
    1.474 * intensity,
    1.8504 * intensity,
    1.91198 * intensity
  ]);
  scene.physical_environment.setSkyLuminanceScale(Number(ui.value("sky")));
  scene.physical_environment.setLightingDiagnostic(
    ui.value("lighting-contribution") as PhysicalLightingDiagnostic,
    ui.flag("aerial-perspective")
  );
  ui.text("sun-day-value", formatSunDay(Number(ui.value("sun-day"))));
  ui.text("sun-time-value", formatSunTime(Number(ui.value("sun-time"))));
  ui.text("sun-altitude-value", position ? `${position.altitudeDegrees.toFixed(1)} deg` : "--");
  for (const id of ["sun", "sky"]) ui.text(`${id}-value`, Number(ui.value(id)).toFixed(2));
  renderer?.invalidateTemporalHistory();
  resetSamples();
}
function restore(integrated: boolean): void {
  for (const id of ["vsm", "xegtao", "ssr", "fsr3", "jitter", "hzb", "sun-calendar", "aerial-perspective"])
    ui.set(id, true);
  ui.set("gi", integrated);
  ui.set("gi-profile", SPONZA_GI.profile);
  ui.set("bloom", false);
  ui.set("render-scale", "1");
  ui.set("debug-view", "none");
  ui.set("lighting-contribution", "all");
  for (const [id, value] of [
    ["sun", 2.2],
    ["sky", 3],
    ["sun-day", 44],
    ["sun-time", 13],
    ["sun-latitude", 35],
    ["sun-longitude", 0],
    ["sse", 4]
  ] as const)
    ui.set(id, String(value));
  renderer?.setGlobalIlluminationSettings({ ...SPONZA_GI, enabled: integrated });
  ui.set("display-exposure", String(integrated ? SPONZA_PRESENTATION_EV : 0));
  syncPresentationExposure();
  ui.run("ao-reset");
  ui.run("ssr-reset");
  ui.run("vsm-reset");
  if (renderer) {
    renderer.render_debug_view = "none";
    renderer.packed_visibility_sse_threshold = 4;
  }
  syncEffects();
  applySun();
}
function submitted(): void {
  if (closing || !renderer) return;
  const now = performance.now();
  pacing?.submitted(now);
  if (!paused && previousSubmit !== null) append(intervals, now - previousSubmit);
  previousSubmit = now;
  latestCompletion = renderer.device.queue.onSubmittedWorkDone();
  void latestCompletion.catch(fail);
}
function setPaused(value: boolean): void {
  paused = value;
  ui.set("pause", value);
  ui.disable("step", !value);
  pacing?.setPaused(value);
  controls?.stop();
  resetSamples();
}
async function frames(count: number): Promise<void> {
  if (!ready || closing || !renderer || !pacing || !paused || !Number.isSafeInteger(count) || count < 1)
    throw new Error("frames requires a ready paused demo and positive count");
  const active = renderer,
    target = active.frame_count + count;
  await new Promise<void>((accept, reject) => {
    const waiter = { reject };
    pendingFrames.add(waiter);
    const cleanup = () => {
      clearTimeout(timeout);
      active.onFrameFinished.remove(check);
      pendingFrames.delete(waiter);
    };
    waiter.reject = (error) => {
      cleanup();
      reject(error);
    };
    const check = () => {
      if (active.frame_count >= target) {
        cleanup();
        accept();
      }
    };
    const timeout = setTimeout(
      () => waiter.reject(new Error(`Sponza frames timed out at ${active.frame_count}/${target}`)),
      300000
    );
    active.onFrameFinished.add(check);
    for (let n = 0; n < count; n++) pacing!.step();
  });
  await latestCompletion;
}
function fail(error: unknown): void {
  loader.fail(error);
  if (closing) return;
  failure =
    error instanceof Error
      ? (error.stack ?? error.message)
      : error && typeof error === "object" && "message" in error
        ? String(error.message)
        : String(error);
  ui.text("error", failure);
  console.error(error);
  void release().catch((cleanupError) => {
    ui.text("error", ui.text("error") + `\nRelease: ${String(cleanupError)}`);
  });
}
function release(): Promise<void> {
  return (releasePromise ??= releaseAll());
}
async function releaseAll(): Promise<void> {
  loader.cancel();
  lastSnapshot = liveReport();
  closing = true;
  ui.dispose();
  ready = false;
  phase = "Releasing";
  element("phase").textContent = phase;
  cancelAnimationFrame(frameId);
  clearInterval(refreshId);
  resizeObserver?.disconnect();
  pacing?.dispose();
  controls?.dispose();
  disposeDevTools?.();
  const active = renderer;
  active?.onFrameAvailable.remove(wake);
  active?.onFrameFinished.remove(submitted);
  for (const waiter of [...pendingFrames]) waiter.reject(new Error("Sponza released"));
  abort.abort(new Error("Sponza released"));
  const textureOwner = initialized ? active?.graphics.texture_residency_if_created : undefined;
  const accounting = initialized ? active?.graphics.resource_accounting : undefined;
  let releaseError: unknown;
  try {
    if (active && initialized && !active.deviceLost) {
      await active.releaseScene(scene);
      await active.device.queue.onSubmittedWorkDone();
    } else {
      active?.destroy();
    }
    if (loading) {
      try {
        await loading;
      } catch (error) {
        if (error !== abort.signal.reason && !(error instanceof DOMException && error.name === "AbortError"))
          throw error;
        teardown = { cancelledLoad: String(error) };
      }
    }
    await cooked?.dispose();
    cooked = undefined;
    const texture = textureOwner?.evidence() ?? null;
    // Scene release retires the scene's content (leases, shared products);
    // the device-epoch Product tables and byte pool persist until renderer
    // destroy by design (GpuModelResidency), so the ledger is checked after
    // destroy below, not here.
    const geometry = initialized && active ? geometryProductGpuBudgetEvidence(active.device) : null;
    const content = initialized && active ? active.sourcePublicationEvidence() : null;
    const textureOwnerZero =
      !texture ||
      (texture.allocatedBytes === 0 &&
        texture.residentTextureCount === 0 &&
        texture.retiringTextureCount === 0 &&
        texture.pendingTextureCount === 0 &&
        (!texture.virtual ||
          (texture.virtual.sources === 0 &&
            texture.virtual.resident === 0 &&
            texture.virtual.stagingBytes === 0)));
    teardown = {
      ...teardown,
      texture,
      geometry,
      content: content
        ? {
            contents: content.contents,
            cachedContents: content.cachedContents,
            leases: content.leases,
            sharedGeometryProducts: content.sharedGeometryProducts
          }
        : null,
      textureOwnerZero,
      sceneGi: initialized ? (active?.globalIlluminationEvidence(scene) ?? null) : null
    };
    if (!textureOwnerZero) throw new Error("Sponza texture owner did not retire after release fence");
    if (content && (content.leases !== 0 || content.sharedGeometryProducts !== 0))
      throw new Error(`Sponza geometry content did not retire after release fence: ${JSON.stringify({ contents: content.contents, leases: content.leases, sharedGeometryProducts: content.sharedGeometryProducts })}`);
  } catch (error) {
    releaseError = error;
  } finally {
    await cooked?.dispose();
    cooked = undefined;
    const device = initialized ? active?.device : undefined;
    active?.destroy();
    await Promise.resolve();
    await Promise.resolve();
    const geometryAfterDestroy = device ? geometryProductGpuBudgetEvidence(device) : null;
    if (!releaseError && geometryAfterDestroy && geometryAfterDestroy.totalBytes !== 0) {
      releaseError = new Error(
        `Sponza geometry owner did not retire after device-epoch teardown: ${JSON.stringify(geometryAfterDestroy)}`
      );
    }
    teardown = {
      ...teardown,
      geometryAfterDestroy,
      accountingAfterDestroy: accounting?.snapshot(true) ?? null,
      error: releaseError ? String(releaseError) : null
    };
    initialized = false;
    phase = releaseError ? "Release failed" : "Released";
    element("phase").textContent = phase;
  }
  if (releaseError) throw releaseError;
}
function wake(): void {
  if (!closing && document.visibilityState === "visible") pacing?.ready(performance.now());
}
async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("WebGPU is unavailable");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas context unavailable");
  const kernels = await loader.task("environment", "读取并校验本地图像处理内核", () => exampleImageKernels());
  if (closing) return;
  renderer = new Renderer({
    geometryProducts: {
      metadataBytes: SPONZA_RESOURCE_BUDGET.metadataBytes,
      residency: {
        requestedProfile: "HighEnd",
        configuredCapacityBytes: SPONZA_RESOURCE_BUDGET.geometryCapacityBytes,
        configuredBankBytes: SPONZA_RESOURCE_BUDGET.geometryCapacityBytes / 4
      }
    },
    imageTextureKernels: kernels,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    devtoolsBudget: DEMO_CAPTURE_BUDGET,
    // Diagnostic shader slices / per-bin Surface timing (performance labs only).
    diagnosticExperiment:
      query.has("nativeCostSlice") || query.has("nativeSurfaceBinTiming") || query.has("nativeVtProbe") ? demoDiagnosticExperiment(query) : undefined,
    enableVsm: FEATURE_OVERRIDES.vsm ?? true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: FEATURE_OVERRIDES.ao ?? AO_DEMO_PRESET.enabled },
    screenSpaceReflections: { ...SSSR_KITCHEN_PRESET, enabled: FEATURE_OVERRIDES.ssr ?? SSSR_KITCHEN_PRESET.enabled },
    globalIllumination: { ...SPONZA_GI, enabled: FEATURE_OVERRIDES.gi ?? SPONZA_GI.enabled },
    autoExposure,
    fixedExposure,
    exposure,
    renderScale: RENDER_SCALE
  });
  await loader.initialize(renderer, { context });
  if (closing) {
    renderer.destroy();
    return;
  }
  initialized = true;
  renderer.device.addEventListener("uncapturederror", (event) => {
    gpuErrors.push(event.error.message);
    fail(event.error);
  });
  void renderer.device.lost.then((info) => {
    if (!closing) fail(new Error(`Device lost: ${info.reason}: ${info.message}`));
  });
  renderer.setVsmSettings(VSM_DEMO_PRESET);
  renderer.devtools.setMode("off");
  syncEffects();
  syncPresentationExposure();
  aoControls.apply();
  sssrControls.apply();
  vsmControls.sync();
  applySun();
  const infoResponse = await fetch(new URL("./assets/scene-info.json", location.href), {
    signal: abort.signal
  });
  if (!infoResponse.ok) throw new Error(`Scene info: HTTP ${infoResponse.status}`);
  sourceInfo = await infoResponse.json();
  loading = loadCookedScene(
    renderer,
    scene,
    new URL("./assets/cooked/", location.href).href,
    abort.signal,
    setPhase,
    SPONZA_RESOURCE_BUDGET.geometryCapacityBytes
  ).then((value) => {
    if (closing) {
      value.dispose();
      return;
    }
    cooked = value;
  });
  await loading;
  if (closing) return;
  controls = new FirstPersonControls(camera, canvas);
  controls.movementSpeed = 3;
  controls.lookSpeed = 0.15;
  controls.dampingFactor = 0.35;
  controls.enableSpeedWheel = true;
  camera.fovDegrees = 45;
  camera.near = 0.05;
  camera.far = 1000;
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas.parentElement!);
  resize();
  // ?view=arcade|upper|atrium|overview chooses the first camera (bisecting camera-cut issues).
  viewpoint(query.get("view") ?? "atrium");
  controls.saveState();
  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      controls?.update(delta);
      camera.update();
    },
    (_now, delta) => {
      if (!renderer || closing) return false;
      const begin = performance.now(),
        before = renderer.frame_count;
      if (allowPanelFrame(renderer)) renderer.render(scene, camera, delta);
      // Only calls that produced a frame: a call while two frames are in flight
      // returns at once and would pull the CPU statistic towards zero.
      if (renderer.frame_count > before) append(cpu, performance.now() - begin);
      if (renderer.deviceLost) throw new Error("WebGPU device lost");
      return renderer.frame_count > before;
    }
  );
  pacing.setPaused(paused);
  pacing.setVisible(document.visibilityState === "visible");
  renderer.onFrameFinished.add(submitted);
  renderer.onFrameAvailable.add(wake);
  const animate = () => {
    if (closing) return;
    try {
      pacing!.raf(performance.now());
    } catch (error) {
      fail(error);
    }
    if (!closing) frameId = requestAnimationFrame(animate);
  };
  ready = true;
  frameId = requestAnimationFrame(animate);
  ui.panel.onRefresh(refresh, { intervalMs: 1000 });
  disposeDevTools = await mountDemoDevTools(renderer);
  if (closing) {
    disposeDevTools();
    return;
  }
  setPhase("Offline scene published / refinement active");
  refresh();
}

const cells = new Map<string, HTMLElement>();
for (const [container, names] of [
  ["vsm-state", ["shadow", "pages", "misses", "rasterFailures"]],
  ["render-state", ["effects", "frame", "viewport", "refinement", "giBytes"]],
  ["metrics", ["triangles", "materials", "images", "textures", "geometry", "memory", "cpu", "gpu"]],
  ["scope", ["asset", "runtime", "license", "limitations"]]
] as const) {
  for (const name of names) {
    const dt = document.createElement("dt"),
      dd = document.createElement("dd");
    dt.textContent = name;
    dd.textContent = "--";
    ui.output(container).append(dt, dd);
    cells.set(`${container}/${name}`, dd);
  }
}
function refreshDetails(): void {
  if (closing) return;
  const s = liveReport(),
    r = renderer;
  if (s.refinement?.phase === "view-settled") setPhase("当前视角已就绪 · GI 持续更新");
  else if (ready && s.frame === 0) setPhase("正在准备 GI / 阴影渲染管线");
  else if (ready) setPhase("场景已显示 · 纹理与几何细化中");
  const mib = (value: number | undefined) =>
    value === undefined ? "--" : `${(value / 1024 ** 2).toFixed(1)} MiB`;
  const fmt = (value: { p50: number; p95: number } | null) =>
    value ? `${value.p50.toFixed(2)} / ${value.p95.toFixed(2)} ms` : "--";
  const shadow = s.streaming?.publication.shadowStatus;
  const values: Record<string, string> = {
    "vsm-state/shadow": s.streaming?.publication.shadowValid
      ? "valid"
      : s.streaming?.publication.shadowLimited
        ? "limited"
        : "refining",
    "vsm-state/pages": String(shadow?.pendingPages ?? 0),
    "vsm-state/misses": String(shadow?.allocationMisses ?? 0),
    "vsm-state/rasterFailures": String(shadow?.rasterFailure ?? 0),
    "render-state/effects": "VSM / XeGTAO / SSSR / GI / FSR3 (see switches)",
    "render-state/frame": String(s.frame),
    "render-state/viewport": `${s.viewport.width} x ${s.viewport.height}`,
    "render-state/refinement": s.refinement?.phase ?? "preparing",
    "render-state/giBytes": mib(s.gi ? s.gi.worldBytes + s.gi.screenBytes : undefined),
    "metrics/triangles": String(s.asset?.triangles ?? "--"),
    "metrics/materials": String(s.asset?.materials ?? "--"),
    "metrics/images": String(s.asset?.images ?? "--"),
    "metrics/textures": `${s.quality.liveProducts} live / full mips ${s.quality.fullMips}`,
    "metrics/geometry": mib(s.geometry?.totalBytes),
    "metrics/memory": mib(s.accounting?.totalBytes),
    "metrics/cpu": fmt(s.timing.renderCallMs),
    "metrics/gpu": fmt(s.timing.completeCommandGpuMs),
    "scope/asset": "Pinned Khronos Sponza; all original primitives and materials",
    "scope/runtime": "Offline AVIF/exact products; runtime BC7/BC5/BC4 + VT",
    "scope/license": "CryEngine asset terms / Spark explicit local evaluation rights",
    "scope/limitations":
      "GI voxel-level bias/convergence; no local shadows or full BLEND; no formal FPS claim"
  };
  for (const [key, value] of Object.entries(values)) cells.get(key)!.textContent = value;
  const firstFrame = s.refinement?.firstCompletedAtMs;
  element("elapsed").textContent =
    firstFrame == null
      ? `启动 ${Math.round(s.elapsedMs / 1000)} s`
      : `首帧 ${((firstFrame - started) / 1000).toFixed(1)} s`;
  // Frames produced per second over the sample window (mean interval), so long
  // frames lower it; a median interval hides them.
  ui.text("quick-fps", s.timing.framesPerSecond === null ? "--" : s.timing.framesPerSecond.toFixed(1));
  ui.text("quick-cpu", s.timing.renderCallMs?.p50.toFixed(2) ?? "--");
  ui.text("quick-gpu", s.timing.completeCommandGpuMs?.p50.toFixed(2) ?? "--");
  ui.text(
    "gi-state",
    `${r?.globalIlluminationSettings.enabled ? `GI ${r.globalIlluminationSettings.profile}` : "GI off"} / ${s.gi?.worldReady ? "live" : "preparing"} / ${mib(s.gi ? s.gi.worldBytes + s.gi.screenBytes : undefined)}`
  );
  ui.text("fsr3-generation", String(r?.temporalHistoryEvidence().fsr3Generation ?? 0));
  aoControls.refresh();
  sssrControls.refresh();
}

for (const id of [
  "gi",
  "gi-profile",
  "vsm",
  "xegtao",
  "ssr",
  "bloom",
  "fsr3",
  "jitter",
  "hzb",
  "render-scale"
])
  ui.onChange(id, () => {
    if (!renderer) return;
    switch (id) {
      case "gi":
        renderer.setGlobalIlluminationSettings({ enabled: ui.flag(id) });
        break;
      case "gi-profile":
        renderer.setGlobalIlluminationSettings({ profile: ui.value(id) as typeof SPONZA_GI.profile });
        break;
      case "vsm":
        renderer.shadowVisibilityEnabled = ui.flag(id);
        break;
      case "xegtao":
        renderer.setAmbientOcclusionSettings({ enabled: ui.flag(id) });
        break;
      case "ssr":
        renderer.setScreenSpaceReflectionsSettings({ enabled: ui.flag(id) });
        break;
      case "bloom":
        renderer.bloom_enabled = ui.flag(id);
        break;
      case "hzb":
        renderer.packed_visibility_hzb_enabled = ui.flag(id);
        break;
      case "jitter":
        renderer.temporal_jitter_enabled = ui.flag(id);
        break;
      case "render-scale":
        renderer.setResolutionScale(ui.number(id));
        break;
      case "fsr3": {
        renderer.fsr3_enabled = ui.flag(id);
        if (!ui.flag(id)) {
          renderer.setResolutionScale(1);
          renderer.temporal_jitter_enabled = false;
          ui.set("render-scale", 1);
          ui.set("jitter", false);
        }
        break;
      }
    }
    resetSamples();
  });
for (const id of [
  "sun-calendar",
  "sun-day",
  "sun-time",
  "sun-latitude",
  "sun-longitude",
  "sun",
  "sky",
  "aerial-perspective",
  "lighting-contribution"
])
  ui.onChange(id, () => {
    try {
      applySun();
    } catch (error) {
      ui.text("error", String(error));
    }
  });
ui.onAction("restore-bistro", () => restore(false));
ui.onAction("restore-integrated", () => restore(true));
ui.onAction("gi-compare-final", () => compareGi("all"));
ui.onAction("gi-compare-direct", () => compareGi("direct-only"));
ui.set("display-exposure", String(SPONZA_PRESENTATION_EV));
ui.onChange("display-exposure", syncPresentationExposure);
syncPresentationExposure();
ui.onChange("viewpoint", () => viewpoint(ui.value("viewpoint")));
ui.onAction("frame-scene", () => {
  ui.set("viewpoint", "overview");
  viewpoint("overview");
});
ui.onChange("debug-view", () => {
  if (renderer) renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
});
for (const [id, apply] of [
  [
    "move-speed",
    (value: number) => {
      if (controls) controls.movementSpeed = value;
    }
  ],
  [
    "look-speed",
    (value: number) => {
      if (controls) controls.lookSpeed = value;
    }
  ],
  [
    "damping-factor",
    (value: number) => {
      if (controls) controls.dampingFactor = value;
    }
  ],
  [
    "fov",
    (value: number) => {
      camera.fovDegrees = value;
      camera.update();
      renderer?.invalidateTemporalHistory();
    }
  ]
] as const)
  ui.onChange(id, () => {
    const v = Number(ui.value(id));
    apply(v);
    ui.text(`${id}-value`, String(v));
  });
ui.onChange("sse", () => {
  if (renderer && ui.validate("sse")) renderer.packed_visibility_sse_threshold = Number(ui.value("sse"));
});
ui.onChange("auto-forward", () => {
  if (controls) controls.autoForward = ui.flag("auto-forward");
});
ui.onChange("pause", () => setPaused(ui.flag("pause")));
ui.onAction("step", () => pacing?.step());
document.addEventListener("visibilitychange", () => {
  pacing?.setVisible(document.visibilityState === "visible");
  resetSamples();
});
ui.set("pause", paused);
ui.disable("step", !paused);
ui.onChange("profile", () => {
  if (!renderer) return;
  // Reserve the complete interval before potentially saturating native scopes.
  const id = "sponza-complete-command";
  if (!renderer.devtools.profile(id)) {
    renderer.devtools.registerProfile(
      {
        id,
        mode: "live",
        groups: ["command-span"],
        timestampScopes: renderer.devtools.catalog.scopes
          .filter(
            (scope) =>
              scope.domain === "gpu" &&
              scope.id >= 100 &&
              !scope.owner.startsWith("Scgi") &&
              !scope.owner.startsWith("GeometryQuery")
          )
          .map((scope) => scope.id),
        timestampEveryAttempts: 1,
        maxGpuIntervals: 384,
        maxReadbackBytesPerSample: 384 * 16,
        experimentId: null
      },
      []
    );
  }
  renderer.devtools.selectProfile(id);
  renderer.devtools.setMode(ui.flag("profile") ? "live" : "off");
  resetSamples();
});
ui.set("exposure-mode", autoExposure ? "auto" : "fixed");
ui.set("fixed-exposure", String(fixedExposure));
const [curveDark, curveBright] = [exposure.compensationCurve[0] ?? [-9.5, 0], exposure.compensationCurve.at(-1) ?? [-5, 0]];
for (const [id, value] of [
  ["exposure-low", exposure.lowPercentile * 100],
  ["exposure-high", exposure.highPercentile * 100],
  ["exposure-headroom", exposure.highlightHeadroom],
  ["exposure-highlight-band", exposure.highlightBand],
  ["exposure-center", exposure.meteringCenterWeight],
  ["exposure-min-adapted", exposure.minAdaptedLogLuminance],
  ["exposure-max-adapted", exposure.maxAdaptedLogLuminance],
  ["exposure-key", exposure.keyValue],
  ["exposure-speed-up", exposure.speedUp],
  ["exposure-speed-down", exposure.speedDown],
  ["exposure-curve-dark-log", curveDark[0]],
  ["exposure-curve-dark-ev", curveDark[1]],
  ["exposure-curve-bright-log", curveBright[0]],
  ["exposure-curve-bright-ev", curveBright[1]]
] as const)
  ui.set(id, String(value));
/** Metering fields that apply live (Renderer.setExposureSettings, no reload). */
const EXPOSURE_LIVE = [
  "exposure-low",
  "exposure-high",
  "exposure-headroom",
  "exposure-highlight-band",
  "exposure-center",
  "exposure-min-adapted",
  "exposure-max-adapted",
  "exposure-key",
  "exposure-speed-up",
  "exposure-speed-down",
  "exposure-curve-dark-log",
  "exposure-curve-dark-ev",
  "exposure-curve-bright-log",
  "exposure-curve-bright-ev"
];
const exposureFromUi = () => ({
  lowPercentile: Number(ui.value("exposure-low")) / 100,
  highPercentile: Number(ui.value("exposure-high")) / 100,
  highlightHeadroom: Number(ui.value("exposure-headroom")),
  highlightBand: Number(ui.value("exposure-highlight-band")),
  meteringCenterWeight: Number(ui.value("exposure-center")),
  minAdaptedLogLuminance: Number(ui.value("exposure-min-adapted")),
  maxAdaptedLogLuminance: Number(ui.value("exposure-max-adapted")),
  keyValue: Number(ui.value("exposure-key")),
  speedUp: Number(ui.value("exposure-speed-up")),
  speedDown: Number(ui.value("exposure-speed-down")),
  compensationCurve: [
    [Number(ui.value("exposure-curve-dark-log")), Number(ui.value("exposure-curve-dark-ev"))],
    [Number(ui.value("exposure-curve-bright-log")), Number(ui.value("exposure-curve-bright-ev"))]
  ] as [number, number][]
});
const syncExposure = () => {
  // Live metering only exists in auto mode; mode itself needs a reload.
  const fixed = !autoExposure;
  ui.disable("fixed-exposure", ui.value("exposure-mode") !== "fixed");
  for (const id of EXPOSURE_LIVE) ui.disable(id, fixed);
};
ui.onChange("exposure-mode", syncExposure);
syncExposure();
for (const id of EXPOSURE_LIVE)
  ui.onChange(id, () => {
    if (!renderer || !autoExposure || !ui.validate(id)) return;
    try {
      renderer.setExposureSettings(exposureFromUi());
      ui.text("error", "");
    } catch (error) {
      // Whole patch rejected (e.g. curve points out of order); the live policy is unchanged.
      ui.text("error", String(error));
    }
  });
ui.onAction("apply-exposure", () => {
  if (!["fixed-exposure", ...EXPOSURE_LIVE].every((id) => ui.validate(id))) return;
  if (Number(ui.value("exposure-low")) >= Number(ui.value("exposure-high"))) {
    ui.text("error", "Exposure low percentile must be below high percentile");
    return;
  }
  const live = exposureFromUi();
  const url = new URL(location.href);
  for (const [key, value] of [
    ["exposure", ui.value("exposure-mode")],
    ["fixedExposure", ui.value("fixed-exposure")],
    ["exposureLow", live.lowPercentile],
    ["exposureHigh", live.highPercentile],
    ["exposureHeadroom", live.highlightHeadroom],
    ["exposureHighlightBand", live.highlightBand],
    ["exposureCenter", live.meteringCenterWeight],
    ["exposureMinAdapted", live.minAdaptedLogLuminance],
    ["exposureMaxAdapted", live.maxAdaptedLogLuminance],
    ["exposureKey", live.keyValue],
    ["exposureSpeedUp", live.speedUp],
    ["exposureSpeedDown", live.speedDown],
    ["exposureCurve", formatCurve(live.compensationCurve)]
  ] as const)
    url.searchParams.set(key, String(value));
  void release()
    .then(() => location.assign(url.href))
    .catch(failCleanup);
});
ui.onAction("read-exposure", () => {
  if (!renderer || closing) return;
  void renderer
    .readExposureDiagnostics()
    .then((sample) => {
      if (!closing) {
        exposureDiagnostic = sample;
        ui.text("exposure-diagnostic", JSON.stringify(sample));
      }
    })
    .catch(failCleanup);
});
ui.onAction("reset-exposure", () => {
  renderer?.resetExposure();
  exposureDiagnostic = null;
  ui.text("exposure-diagnostic", "Exposure reset");
});
function failCleanup(error: unknown): void {
  ui.text("error", ui.text("error") + `\n${String(error)}`);
  console.error(error);
}
ui.onAction("release", () => {
  void release().catch(failCleanup);
});
ui.onAction("reload", () => {
  void release()
    .then(() => location.reload())
    .catch(failCleanup);
});
ui.onAction("export", () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "sponza-integrated.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
Object.assign(window, { sponzaDemo: { report, release, frames, setPaused, setCamera, viewpoint, scene } });
// Same validation-host status/capture port as Bistro and Dungeon (L4 qualification host).
Object.assign(window, {
  rendererDevTools: createDevToolsHost({
    renderer: () => renderer,
    report,
    release,
    observations: () => ({ cpu, intervals }),
    resetSamples,
    setCamera: (position, target, cut) => setCamera(position, target, cut),
    closeView: () => viewpoint("overview")
  })
});
window.addEventListener("pagehide", () => {
  void release().catch(failCleanup);
});
ui.set("gi", SPONZA_GI.enabled);
ui.set("gi-profile", SPONZA_GI.profile);
// URL feature switches become the panel state too, so the first syncEffects()
// agrees with the construction config and never toggles a feature live.
for (const [id, value] of [
  ["vsm", FEATURE_OVERRIDES.vsm],
  ["xegtao", FEATURE_OVERRIDES.ao],
  ["ssr", FEATURE_OVERRIDES.ssr],
  ["hzb", FEATURE_OVERRIDES.hzb],
  ["gi", FEATURE_OVERRIDES.gi]
] as const) {
  if (value !== undefined) ui.set(id, value);
}
if (RENDER_SCALE < 1) {
  ui.set("fsr3", true);
  ui.set("jitter", true);
  ui.set("render-scale", RENDER_SCALE);
}
void start()
  .then(() => {
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "sponza",
      panel: ui.panel,
      ui,
      renderer: () => renderer,
      scene: () => scene,
      camera,
      controls: () => controls,
      canvas,
      modules: ["vsm", "ao", "sssr", "gi"],
      physicalSky: true,
      nativeBaseline: false,
      resetCamera: () => viewpoint("atrium"),
      release: release,
      report: report,
      framing: () => cooked?.framing,
      applySunDirection: (direction) => {
        manualSunDirection = [...direction];
      }
    });
  })
  .catch((error) => {
    if (!closing) fail(error);
  });

window.addEventListener("pagehide", () => ui.dispose(), { once: true });

ui.panel.onRefresh(refreshDetails, { folder: ui.section("Diagnostics"), intervalMs: 2000 });

function refresh(): void {
  if (!renderer || !ui.panel.active) return;
  const progress = renderer.sceneRefinementEvidence(scene);
  if (progress)
    setPhase(
      progress.phase === "view-settled"
        ? "当前视角已就绪"
        : progress.phase === "limited"
          ? "当前视角受容量限制"
          : "场景精化中"
    );
  const timing = percentile(cpu);
  ui.text("quick-cpu", timing ? timing.p50.toFixed(2) + " ms" : "--");
}
