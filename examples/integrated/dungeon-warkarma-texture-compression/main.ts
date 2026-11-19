import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import {
  createDevToolsHost,
  DEMO_CAPTURE_BUDGET,
  demoDiagnosticExperiment
} from "../../shared/devtools-host.ts";
import {
  readDevToolsFrames,
  nativeScopeSummary,
  prepareRendererProfile
} from "../../../engine/src/devtools/index.ts";
import { exampleImageKernels } from "../../shared/image-kernels";
import { materialTextureLeaves } from "../../../engine/src/assets/PcMaterialTextures.ts";
import {
  createDefaultWebCookWorker,
  webCookCatalogSceneFraming,
  type WebCookSceneCatalogSnapshot
} from "../../../engine/src/assets.ts";
import {
  loadModel,
  type ModelAsset,
  type ModelInstance,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  RenderDebugView,
  type RenderDebugViewName,
  type ExposureDiagnostics,
  type PhysicalLightingDiagnostic,
  Scene
} from "../../../engine/src/index.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { createTextureQualityReader } from "./texture-quality.ts";
import { connectDungeonGiControls, dungeonGiStartup } from "./surfel-gi-controls.ts";
import { dungeonResourceBudget } from "./resource-budget.ts";
import { TransparencyMode } from "../../../engine/src/material/enums.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";

import { loadCookedScene } from "./cooked-scene.ts";
import { VSM_DEMO_PRESET, setupVsmControls } from "../../shared/vsm-controls.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import { setupReflectionMaterials } from "./reflection-materials.ts";
import { SSSR_V6_PERFORMANCE_PRESET } from "../../shared/sssr-preset.ts";
import { AO_V6_PERFORMANCE_PRESET as DUNGEON_AO_DEFAULT_SETTINGS } from "../../shared/ao-preset.ts";
import type { AmbientOcclusionSettings } from "../../../engine/src/render/ao/AmbientOcclusionSettings.ts";
import { calendarSunDirection, formatSunDay, formatSunTime, SUN_CALENDAR_YEAR } from "./sun-calendar.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: new URLSearchParams(location.search).get("mode") === "raw" ? "raw" : "cooked",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

const MiB = 1024 ** 2;
const query = new URLSearchParams(location.search);

const initialGi = dungeonGiStartup(query);
const performanceCapture = query.get("performanceCapture") === "1";
const textureQuality = createTextureQualityReader();
const fixture = false;
const cookedMode = query.get("mode") !== "raw";
const resourceBudget = dungeonResourceBudget(query.get("geometryMiB"));
const geometryCapacityBytes = resourceBudget.geometryCapacityBytes;
const autoExposure = query.get("exposure") === "auto";
const requestedExposure = Number(query.get("fixedExposure") ?? 5);
const fixedExposure =
  Number.isFinite(requestedExposure) && requestedExposure > 0 && requestedExposure <= 64
    ? requestedExposure
    : 5;
const exposureSettings = {
  lowPercentile: Number(query.get("exposureLow") ?? 0.6),
  highPercentile: Number(query.get("exposureHigh") ?? 0.95),
  highlightHeadroom: Number(query.get("exposureHeadroom") ?? 2)
};
let exposureDiagnostic: ExposureDiagnostics | null = null;
let sunDirection: readonly [number, number, number] = [0.39036003, 0.8922514, 0.22306285];
const sunIrradiance = [1.474, 1.8504, 1.91198] as const;
const cookedBase = new URL(query.get("cookedBase") ?? "./assets/playground-cooked/", location.href).href;
const sourceUrl = new URL("./assets/dungeon_warkarma.glb", location.href).href;
const scope = [
  ["Virtual Texture", "STREAMING VT"],
  ["Texture Page Table", "INTEGER MAPPING"],
  ["GPU Texture Feedback", "DELAYED / BOUNDED"],
  ["Physical Texture Page Cache", "FORMAT ATLASES"],
  ["Mip/Page Eviction", "BUDGETED LRU"],
  ["BC5 Normal", "GPU XY / RECONSTRUCT Z"],
  ["BC6H Environment", "NOT IMPLEMENTED"],
  ["Spark GPU Encoder", "EXPLICIT KERNEL SCOPE"],
  ["ASTC production fallback", "NOT TARGET"],
  ["ETC2 production fallback", "NOT TARGET"],
  ["RGBA material fallback", "REMOVED BY DESIGN"],
  ["Full BLEND transparency path", "NOT COMPLETE"]
];
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = element<HTMLCanvasElement>("viewport");
const scene = new Scene();
const camera = new PerspectiveCamera();
const abort = new AbortController();
const started = performance.now();
const phases: Array<{ phase: string; atMs: number }> = [];
const cpu = { normal: [] as number[], profiled: [] as number[] };
const intervals: number[] = [];
const interactionCpu: number[] = [];
const callbacks: Array<{
  atMs: number;
  submitted: boolean;
  source: "raf" | "ready";
  frameIndex: number | null;
  cpuMs: number;
  temporal?: ReturnType<Renderer["temporalHistoryEvidence"]>;
}> = [];
let resumeFrame: (() => void) | undefined;
let observeFrameCompletion: (() => void) | undefined;
let observeSubmission: (() => void) | undefined;
let lastSubmittedAt: number | null = null;
let submissionWindowBegin: number | null = null;
let sampledSubmissions = 0;
let renderer: Renderer | undefined;
let devtoolsHost: ReturnType<typeof createDevToolsHost> | null = null;
let asset: ModelAsset | undefined;
let rawInstance: ModelInstance | undefined;
let loaded = false;
const coldMaterialBatches = new Set<
  readonly import("../../../engine/src/material/StandardMaterial.ts").StandardMaterial[]
>();
let loading: Promise<unknown> | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let controls: OrbitControls | undefined;
let framing: Pick<ReturnType<typeof webCookCatalogSceneFraming>, "center" | "radius"> | undefined;
let catalog: WebCookSceneCatalogSnapshot | undefined;
let resizeObserver: ResizeObserver | undefined;
let phase = "Initializing WebGPU";
let failure: { phase: string; atMs: number; message: string; stack?: string } | null = null;
let closing = false;
let settled = false;
let profiled = false;
let sourceBytes = 0;
let firstUsefulMs: number | null = null;
let fullQualityMs: number | null = null;
let fullFrame = Infinity;
let stableFrames = 0;
let completionPending = false;
let frameId = 0;
let refreshId = 0;
let teardown: unknown = null;
let progressTimings: Readonly<Record<string, number>> | null = null;
let lastSnapshot: ReturnType<typeof snapshot> | undefined;
let paused = false;
let framePacing: ExampleFramePacing | undefined;
let sampleResetFrame = 0;
let geometryActivity = "PENDING";
let geometryDelta = { uploadedBytes: 0, evicted: 0, reloads: 0 };
let lastGeometrySample: { uploaded: number; evicted: number; reloads: number } | undefined;

function resetFrameSamples(): void {
  cpu.normal.length = 0;
  cpu.profiled.length = 0;
  intervals.length = 0;
  interactionCpu.length = 0;
  callbacks.length = 0;
  lastSubmittedAt = null;
  submissionWindowBegin = null;
  sampledSubmissions = 0;
  stableFrames = 0;
  sampleResetFrame = renderer?.frame_count ?? 0;
}

function setPhase(value: string): void {
  if (closing || phase === value) return;
  phase = value;
  phases.push({ phase: value, atMs: performance.now() - started });
  element("phase").textContent = value;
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

function append(values: number[], value: number): void {
  values.push(value);
  if (values.length > 600) values.shift();
}

function snapshot() {
  const runtime = renderer?.graphics?.render_world.runtime(scene);
  const texture = renderer?.graphics?.texture_residency_if_created?.evidence() ?? null;
  const masks = runtime?.materials.filter((m) => m.transparency_mode === TransparencyMode.AlphaTested) ?? [];
  const quality = {
    ...textureQuality.read(runtime ?? undefined),
    maskMaterials: masks.length,
    exactMaskCoverage: masks.every((m) =>
      m.texture_albedo?.image_source?.directory.planes.some(
        (p) => p.semantic === "exact-r" && p.target === "r8" && p.mode === "resident"
      )
    ),
    nativeMaterialPublication: !!runtime?.nativeMaterials,
    sourceMaterialLimitation: "Known source-material conversion limitation",
    webCookSpecularSupport: cookedMode
      ? "Not used: cooked materials use parseGltfMaterial"
      : "NOT MAPPED: specular factors/color/maps are omitted by current WebCook mapper",
    gltfMaterialParserSpecularSupport:
      "Factors saturated to [0,1]; scalar alpha + sRGB RGB textures + UV transforms supported",
    visualChecks: "NOT YET VERIFIED: base color, normal detail, MASK vegetation, VSM, mips"
  };
  const gpu: number[] = [],
    surface: number[] = [];
  for (const frame of renderer ? readDevToolsFrames(renderer.devtools, 32) : []) {
    if (frame.context.rendererFrameIndex < Math.max(fullFrame, sampleResetFrame) + 60) {
      continue;
    }
    const scopes = nativeScopeSummary(renderer!.devtools, frame);
    if (scopes.commandSpanMs !== null) {
      gpu.push(scopes.commandSpanMs);
    }
    const surfaceMs = scopes.stageScopeSumMs.surface;
    if (surfaceMs !== undefined) {
      surface.push(surfaceMs);
    }
  }
  const distribution = texture?.formatDistribution ?? [];
  const count = (format: string) =>
    distribution
      .filter((v) => v.format.startsWith(format))
      .reduce((sum, v) => sum + v.residentTextureCount, 0);
  const neutralBytes =
    texture?.packageSegments.reduce((sum, s) => sum + s.allocatedBytes / s.allocatedCapacity, 0) ?? 0;
  const freeBytes =
    texture?.packageSegments.reduce(
      (sum, s) => sum + (s.freeLayerCount * s.allocatedBytes) / s.allocatedCapacity,
      0
    ) ?? 0;
  const streaming = renderer?.geometryStreamingEvidence(scene) ?? null;
  const callbackElapsedMs = callbacks.length > 1 ? callbacks.at(-1)!.atMs - callbacks[0]!.atMs : 0;
  const sampleElapsedMs =
    submissionWindowBegin !== null && lastSubmittedAt !== null
      ? performance.now() - submissionWindowBegin
      : 0;
  const sampledCallbacks = callbacks.slice(1);
  const rafCallbacks = callbacks.filter((sample) => sample.source === "raf");
  const submittedCallbacks = sampledCallbacks.reduce((sum, sample) => sum + Number(sample.submitted), 0);
  const submission = renderer?.frameSubmissionEvidence() ?? null;
  const completion = { normal: [] as number[], profiled: [] as number[] };
  for (const frame of renderer ? readDevToolsFrames(renderer.devtools, 32) : []) {
    if (
      frame.context.rendererFrameIndex >= Math.max(fullFrame, sampleResetFrame) + 60 &&
      frame.completionObservedAtHostMs !== null &&
      frame.issuedAtHostMs !== null
    ) {
      completion.profiled.push(frame.completionObservedAtHostMs - frame.issuedAtHostMs);
    }
  }
  const geometryPages =
    streaming?.products.reduce(
      (sum, product) => ({
        resident: sum.resident + product.residentPages,
        pinned: sum.pinned + product.pinnedPages,
        retiring: sum.retiring + product.retiringPages,
        residentBytes: sum.residentBytes + product.residentBytes,
        uploadedBytes: sum.uploadedBytes + product.uploadedBytes,
        evicted: sum.evicted + product.evictedPages,
        reloads: sum.reloads + product.reloads,
        thrashBytes: sum.thrashBytes + product.thrashBytes,
        failed: sum.failed + product.failedPages
      }),
      {
        resident: 0,
        pinned: 0,
        retiring: 0,
        residentBytes: 0,
        uploadedBytes: 0,
        evicted: 0,
        reloads: 0,
        thrashBytes: 0,
        failed: 0
      }
    ) ?? null;
  return {
    schema: "dungeon-warkarma-texture-compression-demo-v1",
    fixture,
    mode: cookedMode ? "Cooked" : "Raw",
    offlineCook: cooked?.manifest.evidence ?? null,
    playground: cooked?.manifest.playground ?? null,
    sourceUrl: cookedMode ? cookedBase : sourceUrl,
    baseline: "RTX 2060 8GB / Windows / Chrome WebGPU (user supplied)",
    adapter: renderer?.adapter_info ?? null,
    browser: navigator.userAgent,
    driverActualVram: "UNKNOWN",
    phase,
    failure,
    elapsedMs: performance.now() - started,
    phases,
    asset: cooked?.manifest.source ?? {
      bytes: sourceBytes,
      triangles:
        catalog?.primitives.reduce((sum, p) => sum + p.triangleCount * p.instanceNodeIndices.length, 0) ??
        null,
      primitives: catalog?.primitiveCount ?? null,
      meshes: catalog ? new Set(catalog.instances.map((n) => n.meshIndex)).size : null,
      materials: catalog ? new Set(catalog.primitives.map((p) => p.materialIndex)).size : null,
      textures: catalog?.textures.length ?? null,
      images: catalog?.images.length ?? null,
      transferMode: catalog?.sourceTransferMode ?? null
    },
    texture,
    formats: { bc7: count("bc7"), bc4: count("bc4"), r8Coverage: count("r8unorm") },
    overhead: {
      neutralBytes,
      freeBytes,
      allocationMinusLiveBytes: texture ? texture.allocatedBytes - texture.residentTextureBytes : null
    },
    preparation: renderer?.texturePreparationEvidence() ?? null,
    upload: texture
      ? {
          mandatoryBytes: texture.uploadBytes,
          totalBytes: texture.uploadBytes,
          imageEncoding: texture.imageEncoding,
          virtualBytes: texture.virtual?.uploadBytes ?? 0,
          virtualCopyBytes: texture.virtual?.physicalCopyBytes ?? 0
        }
      : null,
    load: {
      firstUsefulMs,
      fullQualityMs,
      providerComplete: settled,
      initialization: cooked?.initialization ?? null,
      rendererInitialization: renderer?.device ? renderer.initializationEvidence(scene) : null,
      fullGeometrySettled: renderer?.sceneRefinementEvidence(scene)?.phase === "view-settled",
      refinement: renderer?.sceneRefinementEvidence(scene) ?? null,
      glbReadMs: null,
      gltfParseMs: null,
      note: cookedMode
        ? "Offline material catalog + OEGPACK ranges + validated TextureProducts; original GLB is not fetched"
        : "Range catalog read+parse are combined in producer catalogMs; no whole 1GB ArrayBuffer read",
      timings: progressTimings,
      sourcePublication: renderer?.sourcePublicationEvidence() ?? null
    },
    stable: {
      cpuScope:
        "Synchronous render() calls including deferred ticks, not submitted-frame CPU; interaction sampled separately; async resumes and preparation callbacks excluded. Canonical View prepare scopes cover admitted synchronous segments; Surfel GI wait scopes are async wall, not CPU busy.",
      interactionCpuMs: percentile(interactionCpu),
      pacing: {
        mode: framePacing?.mode ?? (performanceCapture ? "max-throughput" : "interactive"),
        interactionTicks: framePacing?.interactionTicks ?? 0,
        readyWakeups: framePacing?.readyWakeups ?? 0,
        submittedFrames: framePacing?.submittedFrames ?? 0
      },
      normal: { renderCallMs: percentile(cpu.normal), gpuFrameMs: null, surfaceMs: null },
      profiled: {
        renderCallMs: percentile(cpu.profiled),
        completeCommandGpuMs: percentile(gpu),
        surfaceScopeSumMs: percentile(surface)
      },
      rafIntervalMs: percentile(
        rafCallbacks.slice(1).map((sample, index) => sample.atMs - rafCallbacks[index]!.atMs)
      ),
      submittedIntervalMs: percentile(intervals),
      submissions: {
        sampleElapsedMs,
        callbackElapsedMs,
        callbacks: sampledCallbacks.length,
        rafCallbacks: sampledCallbacks.filter((sample) => sample.source === "raf").length,
        readyCallbacks: sampledCallbacks.filter((sample) => sample.source === "ready").length,
        submitted: sampledSubmissions,
        synchronouslySubmittedCallbacks: submittedCallbacks,
        lastSubmitAgeMs: lastSubmittedAt === null ? null : performance.now() - lastSubmittedAt,
        noSynchronousSubmitCallbacks: sampledCallbacks.length - submittedCallbacks,
        framesPerSecond:
          sampledSubmissions > 1 && sampleElapsedMs > 0
            ? ((sampledSubmissions - 1) * 1000) / sampleElapsedMs
            : null,
        scope:
          "All visible unpaused Renderer onFrameFinished notifications, including refinement; not a settled-cost qualification, GPU completion or presentation",
        callbacksPerSecond:
          callbackElapsedMs > 0 ? (sampledCallbacks.length * 1000) / callbackElapsedMs : null,
        presentedFramesPerSecond: null
      },
      completionLatencyMs: {
        normal: percentile(completion.normal),
        profiled: percentile(completion.profiled)
      },
      submission,
      warmupFrames: 60,
      visibility: document.visibilityState
    },
    quality,
    memory: renderer?.graphics ? renderer.memoryEvidence() : null,
    resourceAccounting: renderer?.graphics?.resource_accounting.snapshot() ?? null,
    geometry: renderer?.device ? geometryProductGpuBudgetEvidence(renderer.device) : null,
    geometryMetadata: renderer?.sourcePublicationEvidence()?.products ?? null,
    geometryRequestedCapacityBytes: geometryCapacityBytes,
    resourceBudget,
    streaming,
    geometryPages,
    renderState: {
      frame: renderer?.frame_count ?? 0,
      paused,
      view: renderer?.render_debug_view ?? "none",
      vsm: renderer?.shadowVisibilityEnabled ?? false,
      vsmSettings: renderer?.vsmSettings ?? null,
      gtao: renderer?.ambientOcclusionSettings.enabled ?? false,
      ambientOcclusionSettings: renderer?.ambientOcclusionSettings ?? null,
      fsr3: renderer?.fsr3_enabled ?? false,
      bloom: renderer?.bloom_enabled ?? false,
      jitter: renderer?.temporalJitterActive ?? false,
      hzb: renderer?.packed_visibility_hzb_enabled ?? false,
      sse: renderer?.packed_visibility_sse_threshold ?? null,
      renderScale: renderer?.internal_resolution_scale ?? null,
      controls: controls
        ? {
            damping: controls.enableDamping,
            dampingFactor: controls.dampingFactor,
            rotateSpeed: controls.rotateSpeed
          }
        : null,
      temporal: renderer && renderer.frame_count > 0 ? renderer.temporalHistoryEvidence() : null,
      resolution: renderer?.resolutionEvidence() ?? null,
      exposure: {
        autoExposure,
        fixedExposure,
        settings: exposureSettings,
        lastRequestedGpuSample: exposureDiagnostic
      },
      environment: scene.physical_environment.snapshot(),
      sunCalendar: {
        enabled: ui.flag("sun-calendar"),
        year: SUN_CALENDAR_YEAR,
        ...readSunCalendar()
      },
      authoredLights: 0,
      authoredHdr: false,
      ssr: renderer?.screenSpaceReflectionsSettings ?? null,
      surfelGi: renderer?.surfelGiSettings ?? null,
      surfelGiEvidence: renderer?.surfelGiEvidence() ?? null,
      stages: renderer?.mainFrameGraphEvidence()?.program.stages ?? [],
      camera: {
        position: [camera.position.x, camera.position.y, camera.position.z],
        near: camera.near,
        far: camera.far,
        fov: camera.fovDegrees,
        target: controls ? [controls.target.x, controls.target.y, controls.target.z] : null
      },
      geometryActivity,
      geometryDelta,
      streamingError:
        renderer?.geometryStreamingError() ?? streaming?.lastError ?? streaming?.scheduler.lastError ?? null,
      visualStability: "NOT VERIFIED: full texture mips do not establish geometry or lighting stability"
    },
    diagnostics: renderer
      ? {
          deviceLost: renderer.deviceLost,
          rejectedCallbacks: renderer.devtools.rejectedCallbacks,
          observerErrors: renderer.devtools.observerErrors
        }
      : null,
    scope,
    teardown,
    acceptance: fixture
      ? "SMOKE FIXTURE ONLY"
      : "NOT PASS: geometry/exposure stability and visual texture/MASK/VSM acceptance unresolved"
  };
}

const rows: Array<[string, string]> = [
  ["Hardware", ""],
  ["Adapter", "adapter"],
  ["Baseline", "baseline"],
  ["Driver actual VRAM", "driver"],
  ["Scene", ""],
  ["Triangles", "triangles"],
  ["Primitives / materials", "scene"],
  ["Source images", "images"],
  ["Texture", ""],
  ["Cooked tasks", "tasks"],
  ["TextureProducts", "products"],
  ["BC7 / BC4 / R8", "formats"],
  ["Live bytes", "live"],
  ["Allocated bytes", "allocated"],
  ["Peak bytes", "peak"],
  ["Retiring bytes", "retiring"],
  ["Pending / in-flight", "pending"],
  ["Segments", "segments"],
  ["Neutral / free bytes", "overhead"],
  ["Current min mip (max)", "mip"],
  ["Upload", ""],
  ["Mandatory image bytes", "mandatory"],
  ["Uploaded bytes", "uploaded"],
  ["Load / frame", ""],
  ["Raw preparation", "preparation"],
  ["First completed", "first"],
  ["Current-view texture demand", "full"],
  ["Submitted FPS / interval P50", "fps"],
  ["Presented FPS", "presented"],
  ["RAF interval P50/P95", "raf"],
  ["RAF / ready / no synchronous submit", "callbacks"],
  ["Interaction CPU P50/P95", "interactionCpu"],
  ["Off render() call P50/P95 (excludes async resumes)", "cpu"],
  ["Observed render() call P50/P95 (excludes async resumes)", "profiledCpu"],
  ["Normal submit/completion P50/P95", "completion"],
  ["Profiled submit/completion P50/P95", "profiledCompletion"],
  ["In-flight / limit", "inFlight"],
  ["Completion / publication deferrals", "deferrals"],
  ["Profiled GPU P50/P95", "gpu"],
  ["Profiled Surface P50/P95", "surface"],
  ["GraphicsContext partial capacity (excludes external owners)", "total"]
];
const cells = new Map<string, HTMLElement>();
for (const [label, key] of rows) {
  const dt = document.createElement("dt");
  dt.textContent = label;
  ui.output("metrics").append(dt);
  if (!key) {
    dt.className = "group";
    continue;
  }
  const dd = document.createElement("dd");
  dd.textContent = "UNKNOWN";
  cells.set(key, dd);
  ui.output("metrics").append(dd);
}
const renderCells = new Map<string, HTMLElement>();
for (const [key, label] of [
  ["effects", "Active effects"],
  ["exposure", "Exposure"],
  ["geometryActivity", "Geometry activity"],
  ["geometryDelta", "Last 0.5 s upload / evict / reload"],
  ["pages", "Resident / pinned pages"],
  ["geometryBytes", "Resident slots / payload / internal slack"],
  ["geometryCapacity", "Shared heap / metadata"],
  ["geometryRequested", "Requested geometry capacity"],
  ["io", "Pending / in-flight"],
  ["evictions", "Evictions / reloads"],
  ["thrash", "Short-term thrash bytes"],
  ["blocked", "Blocked uploads"],
  ["overflow", "Demand / readback overflow"],
  ["geometryErrors", "Failed / stream error"],
  ["frame", "Submitted frame"],
  ["temporal", "FSR3 generation / color resets"],
  ["resolution", "Internal / output"],
  ["jitter", "Raster / FSR jitter (pixels)"],
  ["clip", "Camera near / far"],
  ["stages", "Frame stages"]
]) {
  const dt = document.createElement("dt"),
    dd = document.createElement("dd");
  dt.textContent = label!;
  dd.textContent = "PENDING";
  renderCells.set(key!, dd);
  ui.output("render-state").append(dt, dd);
}
for (const [label, value] of scope) {
  const dt = document.createElement("dt"),
    dd = document.createElement("dd");
  dt.textContent = label!;
  dd.textContent = value!;
  ui.output("scope").append(dt, dd);
}
const bytes = (n?: number | null) =>
  n === undefined || n === null ? "UNKNOWN" : `${(n / MiB).toFixed(2)} MiB`;
const time = (n?: number | null) =>
  n === undefined || n === null ? "PENDING" : `${(n / 1000).toFixed(1)} s`;
const pair = (p: ReturnType<typeof percentile>) =>
  p ? `${p.p50.toFixed(2)} / ${p.p95.toFixed(2)} ms` : "UNKNOWN";

function refreshDetails(): void {
  if (closing || !renderer) return;
  const s = snapshot();
  lastSnapshot = s;
  const t = s.texture,
    p = s.preparation;
  const g = s.geometryPages,
    scheduler = s.streaming?.scheduler;
  if (g) {
    geometryDelta = lastGeometrySample
      ? {
          uploadedBytes: g.uploadedBytes - lastGeometrySample.uploaded,
          evicted: g.evicted - lastGeometrySample.evicted,
          reloads: g.reloads - lastGeometrySample.reloads
        }
      : { uploadedBytes: 0, evicted: 0, reloads: 0 };
    const changed =
      lastGeometrySample &&
      (g.uploadedBytes !== lastGeometrySample.uploaded ||
        g.evicted !== lastGeometrySample.evicted ||
        g.reloads !== lastGeometrySample.reloads);
    geometryActivity =
      s.renderState.streamingError || g.failed || scheduler?.failed
        ? "ERROR"
        : paused
          ? "RENDER PAUSED"
          : changed
            ? geometryDelta.evicted || geometryDelta.reloads
              ? "EVICTING / RELOADING"
              : "PAGES CHANGING"
            : scheduler?.pending || scheduler?.inFlightBytes
              ? "IO / DEMAND PENDING"
              : "NO PAGE CHANGE IN LAST 0.5 s";
    lastGeometrySample = { uploaded: g.uploadedBytes, evicted: g.evicted, reloads: g.reloads };
  }
  const state = s.renderState;
  cells.get("presented")!.textContent = "UNAVAILABLE";
  cells.get("raf")!.textContent = pair(s.stable.rafIntervalMs);
  cells.get("interactionCpu")!.textContent = pair(s.stable.interactionCpuMs);
  ui.text("quick-fps", s.stable.submissions.framesPerSecond?.toFixed(1) ?? "--");
  const activeCpu = profiled ? s.stable.profiled.renderCallMs : s.stable.normal.renderCallMs;
  ui.text("quick-cpu", activeCpu ? `${activeCpu.p50.toFixed(1)} ms` : "--");
  ui.text(
    "quick-gpu",
    profiled && s.stable.profiled.completeCommandGpuMs
      ? `${s.stable.profiled.completeCommandGpuMs.p50.toFixed(1)} ms`
      : "--"
  );
  ui.text("fsr3-generation", String(state.temporal?.fsr3Generation ?? 0));
  const vsm = renderer.vsmCapabilities;
  for (const [key, value] of Object.entries({
    profile: vsm?.profile ?? "Unavailable",
    atlas: vsm ? `${vsm.atlasDimension} x ${vsm.atlasDimension}` : "--",
    clips: String(vsm?.clipLevels ?? 0),
    page: vsm ? `${vsm.pageSize} px + ${vsm.border} px border` : "--",
    slots: String(vsm?.residentSlots ?? 0),
    filter: renderer.vsmSettings.filterMode
  }))
    vsmCells.get(key)!.textContent = value;
  const shadow = s.streaming?.publication;
  const shadowStatus = shadow?.shadowStatus;
  vsmCells.get("dirtyBudget")!.textContent = String(renderer.vsmSettings.dirtyPageBudget);
  vsmCells.get("shadow")!.textContent = shadow
    ? shadow.shadowValid
      ? "valid"
      : shadow.shadowLimited
        ? "limited"
        : "invalid"
    : "--";
  vsmCells.get("misses")!.textContent = String(shadowStatus?.allocationMisses ?? 0);
  vsmCells.get("evictions")!.textContent = String(shadowStatus?.evictions ?? 0);
  vsmCells.get("coarseMisses")!.textContent = String(shadowStatus?.coarseMisses ?? 0);
  vsmCells.get("sourceVertices")!.textContent = String(shadowStatus?.sourceVertices ?? 0);
  vsmCells.get("sourceTriangles")!.textContent = String(shadowStatus?.sourceTriangles ?? 0);
  vsmCells.get("chunkCompletion")!.textContent = shadowStatus
    ? `${shadowStatus.completedChunks} / ${shadowStatus.expectedChunks}`
    : "0 / 0";
  vsmCells.get("rejectedTriangles")!.textContent = String(shadowStatus?.rejectedTriangles ?? 0);
  vsmCells.get("rasterFailures")!.textContent = String(shadowStatus?.rasterFailure ?? 0);
  vsmCells.get("pendingPages")!.textContent = String(shadowStatus?.pendingPages ?? 0);
  const ao = renderer.ambientOcclusionSettings;
  sssrControls.refresh();
  const materialAo = cooked?.materials.filter((material) => !!material.texture_occlusion).length ?? 0;
  const materialAoNote =
    materialAo > 0 ? ` Authored material AO (ORM.R): ${materialAo} materials.` : " No authored material AO.";
  ui.text(
    "ao-state",
    ao.enabled && ao.strength > 0
      ? `XeGTAO V3 ${ao.mode} · ${ao.radiusMeters} m · strength ${ao.strength}.${materialAoNote}`
      : `Screen XeGTAO off · visibility 1.${materialAoNote}`
  );
  const temporalAo = renderer.fsr3_enabled;
  ui.text(
    "ao-runtime",
    `World radius ${(ao.radiusMeters / ao.metersPerWorldUnit).toPrecision(4)} · ` +
      `power ${ao.finalValuePower} · ` +
      (temporalAo ? "FSR3 temporal reconstruction on." : "FSR3 off: spatial AO only.")
  );
  ui.disable("ao-view-temporal", !temporalAo);
  for (const [id, view] of aoViewButtons) {
    ui.output(id).setAttribute("aria-pressed", String(renderer.render_debug_view === view));
  }
  const jitterEvidence = state.temporal?.jitter;
  const committedJitter =
    jitterEvidence && "committed" in jitterEvidence ? jitterEvidence.committed : jitterEvidence?.lastJitter;
  const renderValues: Record<string, string> = {
    effects: [
      state.vsm && "VSM",
      state.gtao && (state.ambientOcclusionSettings?.strength ?? 0) > 0 && "XeGTAO",
      state.fsr3 && (state.temporal?.temporalPolicy === "native" ? "FSR3 Native AA" : "FSR3 Upscaling"),
      state.bloom && "Bloom",
      state.jitter && "Jitter",
      "Sun / Sky / IBL / Atmosphere"
    ]
      .filter(Boolean)
      .join("\n"),
    exposure: autoExposure ? "AUTO (GPU metering)" : `FIXED ${fixedExposure}`,
    geometryActivity,
    geometryDelta: `${bytes(geometryDelta.uploadedBytes)} / ${geometryDelta.evicted} / ${geometryDelta.reloads}`,
    pages: g ? `${g.resident} / ${g.pinned}` : "PENDING",
    geometryBytes: g
      ? `${bytes(g.residentBytes)} / ${bytes(s.streaming?.products.reduce((sum, p) => sum + p.residentPayloadBytes, 0))} / ${bytes(s.streaming?.products.reduce((sum, p) => sum + p.residentInternalSlackBytes, 0))}`
      : "PENDING",
    geometryCapacity: `${bytes(s.geometry?.allocatedBytes)} / ${bytes(s.geometry?.metadataBytes)}`,
    geometryRequested: `${resourceBudget.profile}: ${bytes(s.geometryRequestedCapacityBytes)}`,
    io: `${scheduler?.pending ?? 0} / ${bytes(scheduler?.inFlightBytes)}`,
    evictions: `${g?.evicted ?? 0} / ${g?.reloads ?? 0}`,
    thrash: bytes(g?.thrashBytes),
    blocked: String(scheduler?.blockedUploads ?? 0),
    overflow: `${scheduler?.demandOverflow ?? 0} / ${s.streaming?.readback.overflow ?? 0}`,
    geometryErrors: `${(g?.failed ?? 0) + (scheduler?.failed ?? 0)} / ${state.streamingError ?? "none"}`,
    frame: String(state.frame),
    temporal: `${state.temporal?.fsr3Generation ?? 0} / ${state.temporal?.color.invalidationCount ?? 0} (${state.temporal?.color.lastInvalidationReason ?? "none"})`,
    resolution: `${state.resolution?.internal.join(" × ")} → ${state.resolution?.output.join(" × ")}\nCSS ${state.resolution?.css.join(" × ")} / DPR ${state.resolution?.pixelRatio}`,
    jitter: `${committedJitter?.map((value) => value.toFixed(3)).join(", ") ?? ""}\nphase ${state.temporal?.phaseIndex} / ${state.temporal?.jitter?.phaseCount}`,
    clip: `${camera.near.toFixed(3)} / ${camera.far.toFixed(1)}`,
    stages: state.stages.join("\n")
  };
  for (const [key, value] of Object.entries(renderValues)) renderCells.get(key)!.textContent = value;
  if (p?.activeBatches) setPhase(`Preparing BC Texture Products (${p.cookedTasks} cooked)`);
  else if (!settled && (renderer?.sourcePublicationEvidence()?.admissions ?? 0))
    setPhase("Mapping / publishing GPU Render World");
  else if (renderer?.sceneRefinementEvidence(scene)) {
    const state = renderer.sceneRefinementEvidence(scene)!;
    setPhase(
      state.phase === "view-settled"
        ? `View settled (epoch ${state.epoch})`
        : state.phase === "limited"
          ? `Capacity limited (epoch ${state.epoch})`
          : state.firstCompletedAtMs === null
            ? "Bootstrap ready / waiting for first completed frame"
            : "Refining geometry / visible texture pages / valid shadows"
    );
  }
  const raf = s.stable.submittedIntervalMs;
  const values: Record<string, string> = {
    adapter:
      [s.adapter?.description, s.adapter?.device, s.adapter?.vendor, s.adapter?.architecture]
        .filter(Boolean)
        .join(" ") || "UNKNOWN",
    baseline: "RTX 2060 8GB",
    driver: "UNKNOWN",
    triangles: s.asset.triangles?.toLocaleString() ?? "UNKNOWN",
    scene: `${s.asset.primitives ?? "?"} / ${s.asset.materials ?? "?"}`,
    images: String(s.asset.images ?? "UNKNOWN"),
    tasks: String(p?.cookedTasks ?? 0),
    products: String(s.quality.productCount),
    formats: `${s.formats.bc7} / ${s.formats.bc4} / ${s.formats.r8Coverage}`,
    live: `${bytes(t?.residentTextureBytes)} resident / ${t?.virtual?.resident ?? 0} VT pages (${t?.virtual?.pinned ?? 0} pinned)`,
    allocated: `${bytes(t?.allocatedBytes)} resident / ${bytes(t?.virtual?.allocatedBytes)} VT`,
    peak: `${bytes(t?.allocatedPeakBytes)} resident; VT staging ${bytes(t?.virtual?.stagingPeakBytes)}`,
    retiring: bytes(t?.retiringTextureBytes),
    pending: `${t?.pendingTextureCount ?? 0} resident; ${t?.virtual?.pending ?? 0} VT pages${t?.virtual?.limited ? " (capacity limited)" : ""}`,
    segments: String(t?.segmentCount ?? 0),
    overhead: `${bytes(s.overhead.neutralBytes)} / ${bytes(s.overhead.freeBytes)}`,
    mip: t?.virtual?.sources
      ? `target ${t.virtual.demand.targetMip} / actual ${t.virtual.demand.actualMip}; missing ${t.virtual.demand.missing}`
      : t
        ? t.pendingTextureCount
          ? "INITIALIZING"
          : "0 (complete resident chain)"
        : "UNKNOWN",
    mandatory: bytes(s.upload?.mandatoryBytes),
    uploaded: `${bytes(s.upload?.totalBytes)} resident / ${bytes(s.upload?.virtualBytes)} VT (${bytes(s.upload?.virtualCopyBytes)} padded copy)`,
    preparation: time((p?.wallMs ?? 0) + (p?.activeElapsedMs ?? 0)),
    first: time(firstUsefulMs),
    full: time(fullQualityMs),
    fps:
      raf && s.stable.submissions.framesPerSecond !== null
        ? `${s.stable.submissions.framesPerSecond.toFixed(1)} / ${raf.p50.toFixed(2)} ms`
        : "PENDING",
    callbacks: `${s.stable.submissions.rafCallbacks} / ${s.stable.submissions.readyCallbacks} / ${s.stable.submissions.noSynchronousSubmitCallbacks}`,
    cpu: pair(s.stable.normal.renderCallMs),
    profiledCpu: pair(s.stable.profiled.renderCallMs),
    completion: pair(s.stable.completionLatencyMs.normal),
    profiledCompletion: pair(s.stable.completionLatencyMs.profiled),
    inFlight: `${s.stable.submission?.inFlight ?? 0} / ${s.stable.submission?.inFlightLimit ?? 0}`,
    deferrals: `${s.stable.submission?.completionDeferredTicks ?? 0} / ${s.stable.submission?.publicationDeferredTicks ?? 0}`,
    gpu: pair(s.stable.profiled.completeCommandGpuMs),
    surface: pair(s.stable.profiled.surfaceScopeSumMs),
    total: bytes(s.memory?.allocatedBytes)
  };
  for (const [key, value] of Object.entries(values)) cells.get(key)!.textContent = value;
  element("elapsed").textContent = time(performance.now() - started);
}

async function start(): Promise<void> {
  if (fixture) document.querySelector("h1")!.textContent = "Texture Compression Smoke Fixture";
  if (!navigator.gpu) throw new Error("WebGPU is unavailable");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas context is unavailable");
  ui.text("mode-name", cookedMode ? "Cooked" : "Raw");
  const alternateMode = new URL(location.href);
  alternateMode.searchParams.set("mode", cookedMode ? "raw" : "cooked");
  ui.link(cookedMode ? "Switch to Raw" : "Switch to Cooked", alternateMode.href);
  ui.text("mode-switch", cookedMode ? "Raw" : "Cooked");
  ui.text(
    "importer-note",
    cookedMode
      ? "glTF material importer: KHR_materials_specular factors/maps supported."
      : "Raw mode loads the original Dungeon model without the playground."
  );
  if (!cookedMode) {
    const head = await fetch(sourceUrl, { method: "HEAD", signal: abort.signal });
    if (!head.ok) throw new Error(`Local GLB unavailable: HTTP ${head.status}`);
    sourceBytes = Number(head.headers.get("content-length"));
  }
  renderer = new Renderer({
    geometryProducts: {
      metadataBytes: 128 * MiB,
      residency: {
        requestedProfile: "HighEnd",
        configuredCapacityBytes: geometryCapacityBytes,
        configuredBankBytes: geometryCapacityBytes / 4
      }
    },
    devtoolsBudget:
      query.get("devtools") === "1" || query.get("performanceCapture") === "1"
        ? DEMO_CAPTURE_BUDGET
        : undefined,
    diagnosticExperiment:
      query.get("devtools") === "1" || query.get("performanceCapture") === "1"
        ? demoDiagnosticExperiment(query)
        : undefined,
    imageTextureKernels: await loader.task("environment", "读取并校验本地图像处理内核", () =>
      exampleImageKernels()
    ),
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: DUNGEON_AO_DEFAULT_SETTINGS,
    screenSpaceReflections: SSSR_V6_PERFORMANCE_PRESET,
    autoExposure,
    fixedExposure,
    exposure: exposureSettings,
    surfelGi: initialGi,
    renderScale: 1
  });
  for (const [id, set] of effectSwitches) set(renderer, ui.flag(id));
  applyAmbientOcclusionControls();
  sssrControls.apply();
  await loader.initialize(renderer, { context });
  if (closing) return;
  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  if (performanceCapture) controls.dispose();
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas.parentElement!);
  resize();
  let inputAt = performance.now();
  const loadingInput = () => {
    if (closing || loaded) return;
    const now = performance.now();
    controls?.update(Math.min(0.1, (now - inputAt) / 1000));
    inputAt = now;
    frameId = requestAnimationFrame(loadingInput);
  };
  frameId = requestAnimationFrame(loadingInput);
  connectDungeonGiControls(ui, renderer, resetFrameSamples, () => {
    ui.set("lighting-contribution", "all");
    applyLightingDiagnostic();
    sssrControls.refresh();
  });
  renderer.setVsmSettings(VSM_DEMO_PRESET);
  vsmControls.sync();
  renderer.devtools.setMode("off");
  if (query.get("devtools") === "1") await devtoolsHost?.ui(true);
  applySunControls();
  scene.physical_environment.setSkyLuminanceScale(Number(ui.value("sky")));
  setPhase("Reading / parsing GLB range catalog");
  ui.panel.onRefresh(refresh, { intervalMs: 500 });
  if (cookedMode) {
    loading = loadCookedScene(
      renderer,
      scene,
      cookedBase,
      abort.signal,
      setPhase,
      geometryCapacityBytes,
      reflectionMaterials.register,
      (value) => {
        framing = value;
        frameScene();
      }
    ).then((value) => {
      cooked = value;
      sourceBytes = value.manifest.source.bytes;
      framing = value.framing;
      return value;
    });
  } else {
    const runtimeProfile = "portable-single";
    loading = (async () => {
      asset = await loader.task("assets", "读取 Raw GLB 并建立模型目录", () =>
        loadModel(sourceUrl, {
          cook: {
            worker: createDefaultWebCookWorker({
              runtimeProfile,
              maxWorkers: 1,
              maxSourceWindowBytes: 64 * MiB,
              maxCanonicalInputBytes: 32 * MiB,
              maxDecodedProductBytes: 128 * MiB,
              maxSessionSpillBytes: 2048 * MiB,
              maxTrianglesPerProduct: 128 * 1024,
              maxVerticesPerProduct: 512 * 1024,
              maxDomainsPerProduct: 64
            }),
            runtimeProfile,
            budgets: {
              maxConcurrentWorkers: 1,
              maxSourceBytes: 128 * MiB,
              maxWasmBytes: 512 * MiB,
              maxOutputBytes: 256 * MiB,
              maxQueuedEvents: 2048
            },
            initialOutputPageCredits: 128,
            maxBufferedBytes: 128 * MiB,
            onProgress: (value) => {
              progressTimings = value.timings;
            }
          },
          onCatalogReady: (value) => {
            catalog = value;
            framing = webCookCatalogSceneFraming(value);
            if (webCookCatalogSceneFraming(value).unknownBoundPrimitives)
              throw new Error("Cannot frame the complete source catalog");
            frameScene();
            setPhase("Mapping scene/materials / preparing Geometry Products");
          },

          onMaterials: (materials) => {
            coldMaterialBatches.add(materials);
            reflectionMaterials.register(materials);
            setPhase("Preparing image products / GPU encoding");
          }
        })
      );
      if (closing) {
        asset.release();
        return;
      }
      rawInstance = asset.instantiate();
      scene.add(rawInstance);
    })();
  }
  await loading;
  loaded = true;
  cancelAnimationFrame(frameId);
  if (closing) return;
  diagnosticControlsDisabled(false);
  reflectionMaterials.setReady(true);
  resize();
  if (performanceCapture && query.has("performanceCamera")) {
    const values = query.get("performanceCamera")!.split(",").map(Number);
    if (values.length !== 6 || !values.every(Number.isFinite))
      throw new RangeError("Invalid diagnostic camera");
    camera.position.set(values[0]!, values[1]!, values[2]!);
    controls.target.set(values[3]!, values[4]!, values[5]!);
    controls.reset();
    camera.lookAt({ x: values[3]!, y: values[4]!, z: values[5]! });
    camera.update();
    renderer.invalidateTemporalHistory();
  }
  const completionOwner = renderer;
  observeFrameCompletion = () => {
    if (closing || completionPending || (firstUsefulMs !== null && fullQualityMs !== null)) return;
    completionPending = true;
    void completionOwner.device.queue
      .onSubmittedWorkDone()
      .then(() => {
        if (closing || renderer !== completionOwner) return;
        if (firstUsefulMs === null) {
          firstUsefulMs = performance.now() - started;
          setPhase("First completed frame / refining");
        }
        const evidence = completionOwner.graphics.texture_residency_if_created?.evidence();
        if (
          evidence &&
          (evidence.virtual?.sources
            ? evidence.virtual.complete && !evidence.virtual.limited
            : evidence.pendingTextureCount === 0) &&
          !evidence.pendingTextureCount
        ) {
          fullQualityMs = performance.now() - started;
          fullFrame = completionOwner.frame_count;
          setPhase("Current-view texture demand ready / geometry and shadows refining");
          if (observeFrameCompletion) completionOwner.onFrameFinished.remove(observeFrameCompletion);
          observeFrameCompletion = undefined;
        }
        completionPending = false;
      })
      .catch(fail);
  };
  // Surfel GI can submit after render() returns. Observe the real submit signal,
  // rather than assuming a synchronous frame_count delta proves all submissions.
  renderer.onFrameFinished.add(observeFrameCompletion);
  observeSubmission = () => {
    if (closing || renderer !== completionOwner) return;
    const now = performance.now();
    framePacing?.submitted(now);
    const stableView =
      !cookedMode || completionOwner.sceneRefinementEvidence(scene)?.phase === "view-settled";
    if (!stableView) stableFrames = 0;
    if (fullQualityMs !== null && stableView) stableFrames++;
    // Submission throughput remains useful during refinement. Stable-cost
    // eligibility only gates CPU call samples, never the real frame counter.
    if (!paused && document.visibilityState === "visible") {
      submissionWindowBegin ??= now;
      sampledSubmissions++;
      if (lastSubmittedAt !== null) append(intervals, now - lastSubmittedAt);
      lastSubmittedAt = now;
    } else {
      submissionWindowBegin = null;
      lastSubmittedAt = null;
      sampledSubmissions = 0;
      intervals.length = 0;
    }
  };
  renderer.onFrameFinished.add(observeSubmission);
  const draw = (now: number, submittedFrameDelta: number, source: "raf" | "ready"): boolean => {
    if (closing || !renderer) return false;
    try {
      profiled = renderer.devtools.mode !== "off";
      const begin = performance.now();
      const beforeFrame = renderer.frame_count;
      if (allowPanelFrame(renderer)) renderer.render(scene, camera, submittedFrameDelta);
      const submitted = renderer.frame_count > beforeFrame;
      const duration = performance.now() - begin;
      const stableView = !cookedMode || renderer.sceneRefinementEvidence(scene)?.phase === "view-settled";
      const canSample =
        !paused && stableView && fullQualityMs !== null && document.visibilityState === "visible";
      if (canSample && (performanceCapture || stableFrames > 60)) {
        callbacks.push({
          atMs: now,
          submitted,
          source,
          frameIndex: submitted ? renderer.frame_count - 1 : null,
          cpuMs: duration,
          ...(performanceCapture && profiled && submitted
            ? { temporal: renderer.temporalHistoryEvidence() }
            : {})
        });
        if (callbacks.length > (performanceCapture ? 8000 : 600)) callbacks.shift();
      }
      if (canSample && stableFrames > 60) {
        append(cpu[profiled ? "profiled" : "normal"], duration);
      }
      if (renderer.deviceLost) throw new Error("WebGPU device lost");
      return submitted;
    } catch (error) {
      fail(error);
      return false;
    }
  };
  framePacing = new ExampleFramePacing(
    performanceCapture ? "max-throughput" : "interactive",
    (interactionDelta) => {
      const begin = performance.now();
      controls!.update(interactionDelta);
      if (!controls!.enabled) camera.update();
      if (
        !paused &&
        (!cookedMode || renderer?.sceneRefinementEvidence(scene)?.phase === "view-settled") &&
        fullQualityMs !== null &&
        stableFrames > 60
      ) {
        append(interactionCpu, performance.now() - begin);
      }
    },
    draw
  );
  framePacing.setPaused(paused);
  framePacing.setVisible(document.visibilityState === "visible");
  const frame = () => {
    try {
      // Use callback execution time for both clocks. A RAF presentation timestamp
      // can precede a ready callback that ran before this delayed RAF callback.
      framePacing!.raf(performance.now());
    } catch (error) {
      fail(error);
    }
    if (!closing) frameId = requestAnimationFrame(frame);
  };
  resumeFrame = () => {
    if (!closing) framePacing?.ready(performance.now());
  };
  renderer.onFrameAvailable.add(resumeFrame);
  frameId = requestAnimationFrame(frame);
  await loader.task("geometry", "生成模型几何产品并准备材质", () => asset?.whenContentReady());
  if (!cooked) await loader.prepare(renderer, scene);
  if (cooked) await cooked.settled();
  settled = true;
  if (!closing) {
    setPhase(
      renderer?.sceneRefinementEvidence(scene)?.phase === "limited"
        ? "Capacity limited / valid coarse retained"
        : renderer?.sceneRefinementEvidence(scene)?.phase === "view-settled"
          ? "Current view settled"
          : "Source preparation complete / refinement active"
    );
    refresh();
  }
}

function resize(): void {
  if (!renderer) return;
  const bounds = canvas.parentElement!.getBoundingClientRect();
  renderer.resize(Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)));
  camera.aspect = renderer.aspect_ratio;
  controls?.updateViewportSize();
  camera.update();
}

function frameScene(): void {
  if (!framing || !controls || !renderer) return;
  const c = framing.center,
    r = framing.radius;
  camera.fovDegrees = 45;
  ui.set("fov", "45");
  ui.text("fov-value", "45 deg");
  camera.near = Math.max(0.01, r / 5000);
  camera.far = r * 20;
  const halfFov = Math.atan(Math.tan(Math.PI / 6) * Math.min(1, camera.aspect));
  const distance = (r / Math.sin(halfFov)) * 1.12;
  camera.position.set(c[0] + distance * 0.6, c[1] + distance * 0.5, c[2] + distance * Math.sqrt(0.39));
  camera.lookAt({ x: c[0], y: c[1], z: c[2] });
  controls.target.set(c[0], c[1], c[2]);
  controls.minDistance = r / 1000;
  controls.maxDistance = r * 15;
  controls.reset();
  camera.update();
  renderer.invalidateTemporalHistory();
}

function fail(error: unknown): void {
  loader.fail(error);
  if (closing) return;
  failure = {
    phase,
    atMs: performance.now() - started,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined
  };
  ui.text("error", `${failure.phase}: ${failure.message}`);
  console.error(error);
  refresh();
  void release().catch((cleanupError) => {
    ui.text("error", ui.text("error") + `\nRelease: ${String(cleanupError)}`);
  });
}

async function release(): Promise<void> {
  loader.cancel();
  if (closing) return;
  devtoolsHost?.disposeUi();
  lastSnapshot = renderer ? snapshot() : undefined;
  closing = true;
  ui.dispose();
  framePacing?.dispose();
  textureQuality.clear();
  exposureDiagnostic = null;
  ui.text("exposure-diagnostic", "Renderer released; previous exposure sample is stale");
  if (resumeFrame) renderer?.onFrameAvailable.remove(resumeFrame);
  resumeFrame = undefined;
  if (observeFrameCompletion) renderer?.onFrameFinished.remove(observeFrameCompletion);
  observeFrameCompletion = undefined;
  if (observeSubmission) renderer?.onFrameFinished.remove(observeSubmission);
  observeSubmission = undefined;
  diagnosticControlsDisabled(true);
  cancelAnimationFrame(frameId);
  clearInterval(refreshId);
  resizeObserver?.disconnect();
  document.removeEventListener("visibilitychange", visibilityChanged);
  controls?.dispose();
  abort.abort(new Error("Demo released"));
  ui.disable("release", true);
  element("phase").textContent = "Releasing";
  const owner = renderer?.graphics?.texture_residency_if_created;
  try {
    if (loaded && renderer) {
      await renderer.releaseScene(scene);
      await renderer.device.queue.onSubmittedWorkDone();
      await Promise.resolve();
      await Promise.resolve();
    } else {
      // Destroy cancels the Renderer-owned cold codec, including pre-publication work.
      asset?.release();
      renderer?.destroy();
      if (loading) {
        try {
          await loading;
        } catch (error) {
          teardown = { abortedPublication: error instanceof Error ? error.message : String(error) };
        }
      }
    }
    const texture = owner?.evidence() ?? null;
    const zero =
      !texture ||
      (texture.allocatedBytes === 0 &&
        texture.residentTextureCount === 0 &&
        texture.retiringTextureCount === 0 &&
        texture.pendingTextureCount === 0 &&
        texture.quarantinedTextureCount === 0 &&
        (!texture.virtual ||
          (texture.virtual.sources === 0 &&
            texture.virtual.resident === 0 &&
            texture.virtual.stagingBytes === 0)));
    teardown = {
      texture,
      textureOwnerZero: zero,
      geometry: renderer?.device ? geometryProductGpuBudgetEvidence(renderer.device) : null,
      prior: teardown
    };
    if (!zero) throw new Error("TextureResidency did not reach zero after release fence");
    element("phase").textContent = "Released";
  } finally {
    cooked?.dispose();
    cooked = undefined;
    loaded = false;
    loading = undefined;
    if (rawInstance) {
      scene.remove(rawInstance);
      rawInstance.dispose();
      rawInstance = undefined;
    }
    asset?.release();
    renderer?.destroy();
    for (const materials of coldMaterialBatches) {
      for (const material of materials) {
        for (const texture of materialTextureLeaves(material)) texture.image_source?.close();
      }
    }
    coldMaterialBatches.clear();
    reflectionMaterials.clear();
  }
}

ui.onAction("frame-scene", frameScene);

const vsmCells = new Map<string, HTMLElement>();
for (const [key, label] of [
  ["profile", "Profile"],
  ["atlas", "Atlas"],
  ["clips", "Clip levels"],
  ["page", "Page size"],
  ["slots", "Resident slot capacity"],
  ["filter", "Shadow filter"],
  ["dirtyBudget", "Dirty page budget"],
  ["shadow", "Shadow status"],
  ["misses", "Allocation misses"],
  ["evictions", "Evictions"],
  ["coarseMisses", "Coarse misses"],
  ["sourceVertices", "Source vertices"],
  ["sourceTriangles", "Source triangles"],
  ["chunkCompletion", "Chunk completion"],
  ["rejectedTriangles", "Rejected triangles"],
  ["rasterFailures", "Raster failures"],
  ["pendingPages", "Pending pages"]
]) {
  const dt = document.createElement("dt"),
    dd = document.createElement("dd");
  dt.textContent = label!;
  dd.textContent = "--";
  vsmCells.set(key!, dd);
  ui.output("vsm-state").append(dt, dd);
}
const vsmControls = setupVsmControls(ui, () => renderer, resetFrameSamples);
const sssrControls = setupSssrControls(ui, () => renderer, resetFrameSamples, SSSR_V6_PERFORMANCE_PRESET);
const reflectionMaterials = setupReflectionMaterials(ui, () => {
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
});
function diagnosticControlsDisabled(disabled: boolean): void {
  ui.panel.setEnabled(!disabled);
  ui.disable("step", disabled || !paused);
}
diagnosticControlsDisabled(true);
// OrbitControls listens above the canvas; focused sidebar inputs own their keys.

ui.set("exposure-mode", autoExposure ? "auto" : "fixed");
ui.set("fixed-exposure", String(fixedExposure));
ui.set("exposure-low", String(exposureSettings.lowPercentile * 100));
ui.set("exposure-high", String(exposureSettings.highPercentile * 100));
ui.set("exposure-headroom", String(exposureSettings.highlightHeadroom));
function applyLightingDiagnostic(): void {
  if (renderer && ui.value("lighting-contribution") !== "all" && renderer.surfelGiSettings.debug !== "off") {
    renderer.setSurfelGiSettings({ debug: "off" });
  }
  scene.physical_environment.setLightingDiagnostic(
    ui.value("lighting-contribution") as PhysicalLightingDiagnostic,
    ui.flag("aerial-perspective")
  );
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
}
if (query.get("aoLightingValidation") === "1") {
  Object.assign(window, { __aoLightingValidation: { renderer: () => renderer, scene } });
}
ui.onChange("lighting-contribution", applyLightingDiagnostic);
ui.onChange("aerial-perspective", applyLightingDiagnostic);
ui.onAction("read-exposure", async () => {
  const active = renderer;
  if (!active) return;
  ui.disable("read-exposure", true);
  try {
    const sample = await active.readExposureDiagnostics();
    if (renderer !== active) return;
    exposureDiagnostic = sample;
    ui.text(
      "exposure-diagnostic",
      sample.autoExposure
        ? `Exposure ${sample.exposure.toPrecision(5)} · Metered L ${sample.meteredLuminance.toPrecision(5)} · Adapted L ${sample.adaptedLuminance.toPrecision(5)} · Log L ${sample.adaptedLogLuminance.toFixed(3)} stops · Highlight L ${sample.highlightLuminance.toPrecision(5)} (one-shot)`
        : `Fixed exposure ${sample.exposure.toPrecision(5)} · Meter disabled (one-shot)`
    );
  } catch (error) {
    ui.text("exposure-diagnostic", `Diagnostic unavailable: ${String(error)}`);
  } finally {
    ui.disable("read-exposure", renderer === null || closing);
  }
});
ui.onAction("reset-exposure", () => {
  renderer?.resetExposure();
  exposureDiagnostic = null;
  ui.text("exposure-diagnostic", "Exposure reset; read again after the next frame");
});

ui.onChange("debug-view", () => {
  if (!renderer) return;
  if (ui.value("debug-view") !== "none" && renderer.surfelGiSettings.debug !== "off") {
    renderer.setSurfelGiSettings({ debug: "off" });
  }
  renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
  sssrControls.refresh();
  resetFrameSamples();
});
ui.observe("debug-view", () => renderer?.render_debug_view ?? ui.draft("debug-view"));
const effectSwitches = [
  ["ssr", (r: Renderer, v: boolean) => r.setScreenSpaceReflectionsSettings({ enabled: v })],
  [
    "vsm",
    (r: Renderer, v: boolean) => {
      r.shadowVisibilityEnabled = v;
    }
  ],
  [
    "xegtao",
    (r: Renderer, v: boolean) => {
      r.setAmbientOcclusionSettings({ enabled: v });
    }
  ],
  [
    "fsr3",
    (r: Renderer, v: boolean) => {
      r.fsr3_enabled = v;
      if (v) {
        ui.set("jitter", r.temporal_jitter_enabled);
      }
    }
  ],
  [
    "bloom",
    (r: Renderer, v: boolean) => {
      r.bloom_enabled = v;
    }
  ],
  [
    "jitter",
    (r: Renderer, v: boolean) => {
      r.temporal_jitter_enabled = v;
    }
  ],
  [
    "hzb",
    (r: Renderer, v: boolean) => {
      r.packed_visibility_hzb_enabled = v;
    }
  ]
] as const;
const aoControlIds = ["ao-radius", "ao-world-scale", "ao-strength", "ao-power", "ao-mode"] as const;
ui.set("ao-mode", DUNGEON_AO_DEFAULT_SETTINGS.mode);
function applyAmbientOcclusionControls(): void {
  if (!renderer) return;
  for (const id of aoControlIds) {
    if (!ui.validate(id)) return;
  }
  renderer.setAmbientOcclusionSettings({
    radiusMeters: Number(ui.value("ao-radius")),
    metersPerWorldUnit: Number(ui.value("ao-world-scale")),
    strength: Number(ui.value("ao-strength")),
    finalValuePower: Number(ui.value("ao-power")),
    mode: ui.value("ao-mode") as AmbientOcclusionSettings["mode"]
  });
}
for (const id of aoControlIds) {
  ui.onChange(id, () => {
    applyAmbientOcclusionControls();
    resetFrameSamples();
  });
}
const aoViewButtons = [
  ["ao-view-final", "none"],
  ["ao-view-spatial", "ambient-occlusion"],
  ["ao-view-temporal", "ambient-occlusion-temporal"]
] as const;
for (const [id, view] of aoViewButtons) {
  ui.onAction(id, () => {
    if (!renderer || (view === "ambient-occlusion-temporal" && !renderer.fsr3_enabled)) return;
    ui.set("debug-view", view);
    renderer.render_debug_view = view;
    sssrControls.refresh();
    resetFrameSamples();
  });
}
ui.onAction("ao-reset", () => {
  for (const [id, key] of [
    ["ao-mode", "mode"],
    ["ao-radius", "radiusMeters"],
    ["ao-world-scale", "metersPerWorldUnit"],
    ["ao-strength", "strength"],
    ["ao-power", "finalValuePower"]
  ] as const) {
    ui.set(id, String(DUNGEON_AO_DEFAULT_SETTINGS[key]));
  }
  ui.set("xegtao", true);

  renderer?.setAmbientOcclusionSettings(DUNGEON_AO_DEFAULT_SETTINGS);
  resetFrameSamples();
});

for (const [id, set] of effectSwitches) {
  ui.onChange(id, () => {
    if (!renderer) return;
    const enabled = ui.flag(id);
    if (id === "fsr3" && !enabled) {
      // The production bypass requires equal internal/output extents.
      renderer.internal_resolution_scale = 1;
      ui.set("render-scale", "1");
      ui.text("render-scale-value", "100%");
      ui.set("jitter", false);
      renderer.temporal_jitter_enabled = false;
    }
    set(renderer, enabled);
    sssrControls.refresh();
    if (id !== "xegtao" && id !== "ssr") renderer.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
ui.onChange("damping", () => {
  if (controls) controls.enableDamping = ui.flag("damping");
});
for (const [id, format, apply] of [
  [
    "render-scale",
    (v: number) => `${Math.round(v * 1000) / 10}%`,
    (v: number) => {
      if (renderer?.fsr3_enabled) {
        renderer.internal_resolution_scale = v;
        camera.aspect = renderer.aspect_ratio;
        camera.update();
      }
    }
  ],
  [
    "damping-factor",
    (v: number) => v.toFixed(2),
    (v: number) => {
      if (controls) controls.dampingFactor = v;
    }
  ],
  [
    "orbit-speed",
    (v: number) => v.toFixed(2),
    (v: number) => {
      if (controls) controls.rotateSpeed = v;
    }
  ],
  [
    "fov",
    (v: number) => `${v} deg`,
    (v: number) => {
      camera.fovDegrees = v;
      camera.update();
    }
  ]
] as const) {
  ui.onChange(id, () => {
    ui.text(`${id}-value`, format(Number(ui.value(id))));
  });
  ui.onChange(id, () => {
    if (!ui.validate(id)) return;
    apply(Number(ui.value(id)));
    renderer?.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
ui.onChange("sse", () => {
  if (!renderer || !ui.validate("sse")) return;
  renderer.packed_visibility_sse_threshold = Number(ui.value("sse"));
  renderer.invalidateTemporalHistory();
  resetFrameSamples();
});
function readSunCalendar() {
  return {
    dayOfYear: Number(ui.value("sun-day")),
    timeOfDay: Number(ui.value("sun-time")),
    latitude: Number(ui.value("sun-latitude")),
    longitude: Number(ui.value("sun-longitude"))
  };
}
function applySunControls(): void {
  const enabled = ui.flag("sun-calendar");
  if (enabled) {
    const invalid = ["sun-day", "sun-time", "sun-latitude", "sun-longitude"].find((id) => !ui.validate(id));
    if (invalid) {
      return;
    }
  }
  const parameters = readSunCalendar();
  ui.text("sun-day-value", formatSunDay(parameters.dayOfYear));
  ui.text("sun-time-value", formatSunTime(parameters.timeOfDay));
  const position = enabled ? calendarSunDirection(parameters) : null;
  ui.text("sun-altitude-value", position ? `${position.altitudeDegrees.toFixed(1)}°` : "--");
  const intensity = Number(ui.value("sun"));
  scene.physical_environment.setSun(
    position?.direction ?? sunDirection,
    sunIrradiance.map((value) => value * intensity) as [number, number, number]
  );
}
ui.onChange("sun-calendar", () => {
  applySunControls();
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
});
for (const id of ["sun-day", "sun-time", "sun-latitude", "sun-longitude"] as const) {
  ui.onChange(id, () => {
    if (!ui.validate(id)) {
      return;
    }
    if (id === "sun-day") {
      ui.text("sun-day-value", formatSunDay(Number(ui.value(id))));
    }
    if (id === "sun-time") {
      ui.text("sun-time-value", formatSunTime(Number(ui.value(id))));
    }
  });
  // Commit on release, like the intensity controls. Dragging does not repeatedly
  // regenerate the physical sky IBL or restart temporal history each frame.
  ui.onChange(id, () => {
    const valid = ["sun-day", "sun-time", "sun-latitude", "sun-longitude"].every((parameter) =>
      ui.validate(parameter)
    );
    if (!valid) {
      return;
    }
    applySunControls();
    renderer?.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
for (const id of ["sun", "sky"] as const) {
  ui.onChange(id, () => {
    ui.text(`${id}-value`, Number(ui.value(id)).toFixed(2));
  });
  ui.onChange(id, () => {
    const value = Number(ui.value(id));
    if (id === "sun") applySunControls();
    else scene.physical_environment.setSkyLuminanceScale(value);
    ui.text(`${id}-value`, value.toFixed(2));
    renderer?.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
ui.onChange("pause", () => {
  paused = ui.flag("pause");
  ui.disable("step", !paused);
  framePacing?.setPaused(paused);
  resetFrameSamples();
  renderer?.invalidateTemporalHistory();
});
const visibilityChanged = () => {
  framePacing?.setVisible(document.visibilityState === "visible");
  resetFrameSamples();
};
document.addEventListener("visibilitychange", visibilityChanged);
ui.onAction("step", () => {
  framePacing?.step();
});
ui.onAction("apply-exposure", () => {
  if (!ui.validate("fixed-exposure")) {
    ui.validate("fixed-exposure");
    return;
  }
  const url = new URL(location.href);
  url.searchParams.set("exposure", ui.value("exposure-mode"));
  if (!["exposure-low", "exposure-high", "exposure-headroom"].every((key) => ui.validate(key))) return;
  if (ui.number("exposure-low") >= ui.number("exposure-high"))
    throw new RangeError("Low percentile must be below high percentile");
  url.searchParams.set("fixedExposure", ui.value("fixed-exposure"));
  url.searchParams.set("exposureLow", String(Number(ui.value("exposure-low")) / 100));
  url.searchParams.set("exposureHigh", String(Number(ui.value("exposure-high")) / 100));
  url.searchParams.set("exposureHeadroom", ui.value("exposure-headroom"));
  void release()
    .then(() => location.assign(url.href))
    .catch(failCleanup);
});
ui.onAction("release", () => {
  void release().catch(failCleanup);
});
ui.onAction("reload", () => {
  void release()
    .then(() => location.reload())
    .catch(failCleanup);
});
function failCleanup(error: unknown): void {
  ui.text("error", ui.text("error") + `\nRelease: ${String(error)}`);
  console.error(error);
}
ui.onChange("profile", () => {
  profiled = ui.flag("profile");
  resetFrameSamples();
  if (renderer) {
    renderer.devtools.selectProfile(
      prepareRendererProfile(renderer.devtools, {
        mode: "live",
        timestampEveryAttempts: 1,
        commandSpan: true
      })
    );
    renderer.devtools.setMode(profiled ? "live" : "off");
  }
});
function report() {
  return closing ? { ...lastSnapshot, teardown, failure } : snapshot();
}
ui.onAction("export", () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "dungeon-warkarma-texture-compression.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
// Read-only browser inspection and the same lifecycle action as the Release button.
Object.assign(window, { dungeonDemo: { report, release } });

if (query.get("devtools") !== "0") {
  const host = createDevToolsHost({
    renderer: () => renderer,
    report,
    release,
    observations: () => ({
      cpu,
      intervals,
      callbacks,
      resetFrame: sampleResetFrame,
      cpuScope:
        "Synchronous render() calls including deferred ticks; excludes async resumes and preparation callbacks",
      submissionScope:
        "Renderer onFrameFinished notifications; intervals are host submit notification intervals"
    }),
    resetSamples: resetFrameSamples,
    setCamera(position, target, cut) {
      camera.position.set(...position);
      controls?.target.set(...target);
      controls?.reset();
      camera.lookAt({ x: target[0], y: target[1], z: target[2] });
      camera.update();
      if (cut) {
        renderer?.invalidateTemporalHistory();
      }
    },
    closeView() {
      if (!framing) {
        throw new Error("Scene framing is not ready");
      }
      const c = framing.center,
        r = framing.radius;
      camera.position.set(c[0] + r * 0.08, c[1] + r * 0.08, c[2] + r * 0.22);
      camera.lookAt({ x: c[0], y: c[1], z: c[2] });
      controls?.target.set(c[0], c[1], c[2]);
      camera.update();
      renderer?.invalidateTemporalHistory();
    }
  });
  devtoolsHost = host;
  Object.assign(window, { rendererDevTools: host });
}
window.addEventListener("pagehide", () => {
  void release().catch(failCleanup);
});
void start()
  .then(() => {
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "dungeon-warkarma-texture-compression",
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
      resetCamera: frameScene,
      release: release,
      report: report,
      framing: () => framing,
      applySunDirection: (direction) => {
        sunDirection = [...direction];
      }
    });
  })
  .catch(fail);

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
          : progress.phase === "bootstrap-ready"
            ? "等待首帧：准备管线与资源"
            : progress.phase === "failed"
              ? "场景准备失败"
              : progress.phase === "cancelled"
                ? "场景准备已取消"
                : "当前视角：补齐几何、纹理与阴影"
    );
  const timing = percentile(cpu[profiled ? "profiled" : "normal"]);
  ui.text("quick-cpu", timing ? timing.p50.toFixed(2) + " ms" : "--");
}
