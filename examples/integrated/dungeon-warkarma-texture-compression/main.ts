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
  resolveWebCookRuntimeProfile,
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
  Scene,
  SURFACE_CACHE_GI_PRESETS
} from "../../../engine/src/index.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { createTextureQualityReader } from "./texture-quality.ts";
import { dungeonResourceBudget } from "./resource-budget.ts";
import { TransparencyMode } from "../../../engine/src/material/enums.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import {
  createElement,
  createIcons,
  ChevronRight,
  Download,
  PanelRightClose,
  PanelRightOpen,
  RotateCw,
  Scan,
  Square,
  StepForward
} from "lucide";
import "./style.css";
import { loadCookedScene } from "./cooked-scene.ts";
import { VSM_DEMO_PRESET, setupVsmControls } from "../../shared/vsm-controls.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import { setupReflectionMaterials } from "./reflection-materials.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { AO_DEMO_PRESET as DUNGEON_AO_DEFAULT_SETTINGS } from "../../shared/ao-preset.ts";
import type { AmbientOcclusionSettings } from "../../../engine/src/render/ao/AmbientOcclusionSettings.ts";
import { calendarSunDirection, formatSunDay, formatSunTime, SUN_CALENDAR_YEAR } from "./sun-calendar.ts";

const MiB = 1024 ** 2;
const query = new URLSearchParams(location.search);
const giProfile = document.getElementById("gi-profile") as HTMLSelectElement;
giProfile.value = query.get("gi") === "quality" ? "quality" : query.get("gi") === "0" ? "off" : "1";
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
const sunDirection = [0.39036003, 0.8922514, 0.22306285] as const;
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
        "Synchronous render() calls including deferred ticks, not submitted-frame CPU; interaction sampled separately; async resumes and preparation callbacks excluded. Canonical View prepare scopes cover admitted synchronous segments; SCGI wait scopes are async wall, not CPU busy.",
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
      cone: renderer?.packed_visibility_cone_enabled ?? false,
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
        enabled: element<HTMLInputElement>("sun-calendar").checked,
        year: SUN_CALENDAR_YEAR,
        ...readSunCalendar()
      },
      authoredLights: 0,
      authoredHdr: false,
      ssr: renderer?.screenSpaceReflectionsSettings ?? null,
      surfaceCacheGi: renderer?.surfaceCacheGiSettings ?? null,
      surfaceCacheGiEvidence: renderer?.surfaceCacheGiEvidence() ?? null,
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
  element("metrics").append(dt);
  if (!key) {
    dt.className = "group";
    continue;
  }
  const dd = document.createElement("dd");
  dd.textContent = "UNKNOWN";
  cells.set(key, dd);
  element("metrics").append(dd);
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
  element("render-state").append(dt, dd);
}
for (const [label, value] of scope) {
  const dt = document.createElement("dt"),
    dd = document.createElement("dd");
  dt.textContent = label!;
  dd.textContent = value!;
  element("scope").append(dt, dd);
}
const bytes = (n?: number | null) =>
  n === undefined || n === null ? "UNKNOWN" : `${(n / MiB).toFixed(2)} MiB`;
const time = (n?: number | null) =>
  n === undefined || n === null ? "PENDING" : `${(n / 1000).toFixed(1)} s`;
const pair = (p: ReturnType<typeof percentile>) =>
  p ? `${p.p50.toFixed(2)} / ${p.p95.toFixed(2)} ms` : "UNKNOWN";

function refresh(): void {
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
  element("quick-fps").textContent = s.stable.submissions.framesPerSecond?.toFixed(1) ?? "--";
  const activeCpu = profiled ? s.stable.profiled.renderCallMs : s.stable.normal.renderCallMs;
  element("quick-cpu").textContent = activeCpu ? `${activeCpu.p50.toFixed(1)} ms` : "--";
  element("quick-gpu").textContent =
    profiled && s.stable.profiled.completeCommandGpuMs
      ? `${s.stable.profiled.completeCommandGpuMs.p50.toFixed(1)} ms`
      : "--";
  element("fsr3-generation").textContent = String(state.temporal?.fsr3Generation ?? 0);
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
  element("ao-state").textContent =
    ao.enabled && ao.strength > 0
      ? `XeGTAO directional ${ao.quality} · ${ao.radiusMeters} m · strength ${ao.strength}.${materialAoNote}`
      : `Screen XeGTAO off · visibility 1.${materialAoNote}`;
  const temporalAo = renderer.fsr3_enabled;
  element("ao-runtime").textContent =
    `World radius ${(ao.radiusMeters / ao.metersPerWorldUnit).toPrecision(4)} · ` +
    `power ${ao.finalValuePower} · denoise ${ao.denoisePasses} · ` +
    (temporalAo ? "FSR3 temporal reconstruction on." : "FSR3 off: spatial AO only.");
  element<HTMLButtonElement>("ao-view-temporal").disabled = !temporalAo;
  for (const [id, view] of aoViewButtons) {
    element(id).setAttribute("aria-pressed", String(renderer.render_debug_view === view));
  }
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
    jitter: `${state.temporal?.jitter?.committed.map((value) => value.toFixed(3)).join(", ")}\nphase ${state.temporal?.phaseIndex} / ${state.temporal?.jitter?.phaseCount}`,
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
  element("mode-name").textContent = cookedMode ? "Cooked" : "Raw";
  const alternateMode = new URL(location.href);
  alternateMode.searchParams.set("mode", cookedMode ? "raw" : "cooked");
  element<HTMLAnchorElement>("mode-switch").href = alternateMode.href;
  element("mode-switch").textContent = cookedMode ? "Raw" : "Cooked";
  element("importer-note").textContent = cookedMode
    ? "glTF material importer: KHR_materials_specular factors/maps supported."
    : "Raw mode loads the original Dungeon model without the playground.";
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
    imageTextureKernels: await exampleImageKernels(),
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: true,
    enablePhysicalEnvironment: true,
    screenSpaceReflections: SSSR_KITCHEN_PRESET,
    autoExposure,
    fixedExposure,
    exposure: exposureSettings,
    surfaceCacheGi:
      giProfile.value === "quality"
        ? SURFACE_CACHE_GI_PRESETS.quality
        : giProfile.value === "1"
          ? SURFACE_CACHE_GI_PRESETS.balanced
          : { enabled: false },
    renderScale: 1
  });
  for (const [id, set] of effectSwitches) set(renderer, element<HTMLInputElement>(id).checked);
  applyAmbientOcclusionControls();
  sssrControls.apply();
  await renderer.initialize({ context });
  if (closing) return;
  renderer.setVsmSettings(VSM_DEMO_PRESET);
  vsmControls.sync();
  renderer.devtools.setMode("off");
  if (query.get("devtools") === "1") await devtoolsHost?.ui(true);
  applySunControls();
  scene.physical_environment.setSkyLuminanceScale(Number(element<HTMLInputElement>("sky").value));
  setPhase("Reading / parsing GLB range catalog");
  refreshId = window.setInterval(refresh, 500);
  if (cookedMode) {
    loading = loadCookedScene(
      renderer,
      scene,
      cookedBase,
      abort.signal,
      setPhase,
      geometryCapacityBytes,
      reflectionMaterials.register
    ).then((value) => {
      cooked = value;
      sourceBytes = value.manifest.source.bytes;
      framing = value.framing;
      return value;
    });
  } else {
    const profile = resolveWebCookRuntimeProfile("auto");
    const workers = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 1));
    loading = (async () => {
      asset = await loadModel(sourceUrl, {
        cook: {
          worker: createDefaultWebCookWorker({
            runtimeProfile: profile.selected,
            maxWorkers: workers,
            maxSourceWindowBytes: 64 * MiB,
            maxCanonicalInputBytes: 32 * MiB,
            maxDecodedProductBytes: 128 * MiB,
            maxSessionSpillBytes: 2048 * MiB,
            maxTrianglesPerProduct: 128 * 1024,
            maxVerticesPerProduct: 512 * 1024,
            maxDomainsPerProduct: 64
          }),
          runtimeProfile: profile.selected,
          budgets: {
            maxConcurrentWorkers: workers,
            maxSourceBytes: 128 * MiB,
            maxWasmBytes: 512 * MiB,
            maxOutputBytes: 256 * MiB,
            maxQueuedEvents: 2048
          },
          initialOutputPageCredits: 512,
          maxBufferedPages: 512,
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
          setPhase("Mapping scene/materials / preparing Geometry Products");
        },

        onMaterials: (materials) => {
          coldMaterialBatches.add(materials);
          reflectionMaterials.register(materials);
          setPhase("Preparing image products / GPU encoding");
        }
      });
      if (closing) {
        asset.release();
        return;
      }
      rawInstance = asset.instantiate();
      scene.add(rawInstance);
      await renderer!.prepare(scene);
    })();
  }
  await loading;
  loaded = true;
  if (closing) return;
  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  if (performanceCapture) {
    // Keep the fixed benchmark camera isolated from user input.
    controls.dispose();
  }
  diagnosticControlsDisabled(false);
  reflectionMaterials.setReady(true);
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas.parentElement!);
  resize();
  frameScene();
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
  // SCGI can submit after render() returns. Observe the real submit signal,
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
      renderer.render(scene, camera, submittedFrameDelta);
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
  await asset?.whenContentReady();
  await renderer.prepare(scene);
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
  camera.fovDegrees = 60;
  element<HTMLInputElement>("fov").value = "60";
  element("fov-value").textContent = "60 deg";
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
  if (closing) return;
  failure = {
    phase,
    atMs: performance.now() - started,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined
  };
  element("error").textContent = `${failure.phase}: ${failure.message}`;
  console.error(error);
  refresh();
  void release().catch((cleanupError) => {
    element("error").textContent += `\nRelease: ${String(cleanupError)}`;
  });
}

async function release(): Promise<void> {
  if (closing) return;
  devtoolsHost?.disposeUi();
  lastSnapshot = renderer ? snapshot() : undefined;
  closing = true;
  framePacing?.dispose();
  textureQuality.clear();
  exposureDiagnostic = null;
  element("exposure-diagnostic").textContent = "Renderer released; previous exposure sample is stale";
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
  element<HTMLButtonElement>("release").disabled = true;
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

element("frame-scene").addEventListener("click", frameScene);
createIcons({ icons: { Download, PanelRightClose, RotateCw, Scan, Square, StepForward } });
for (const summary of document.querySelectorAll("summary")) {
  summary.append(createElement(ChevronRight, { "aria-hidden": "true" }));
}
const panel = element("debug-panel");
const panelBody = element("panel-body");
const panelToggle = element<HTMLButtonElement>("panel-toggle");
panelToggle.addEventListener("click", () => {
  const collapsed = panel.classList.toggle("collapsed");
  panelBody.hidden = collapsed;
  panelToggle.setAttribute("aria-expanded", String(!collapsed));
  panelToggle.title = collapsed ? "Expand panel" : "Collapse panel";
  panelToggle.setAttribute("aria-label", panelToggle.title);
  panelToggle.replaceChildren(
    createElement(collapsed ? PanelRightOpen : PanelRightClose, { "aria-hidden": "true" })
  );
});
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
  element("vsm-state").append(dt, dd);
}
const vsmControls = setupVsmControls(() => renderer, resetFrameSamples);
const sssrControls = setupSssrControls(() => renderer, resetFrameSamples);
const reflectionMaterials = setupReflectionMaterials(() => {
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
});
function diagnosticControlsDisabled(disabled: boolean): void {
  for (const control of document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
    ".diagnostic-controls input, .diagnostic-controls select, .diagnostic-controls button"
  )) {
    control.disabled = disabled || (control.id === "step" && !paused);
  }
}
diagnosticControlsDisabled(true);
// OrbitControls listens above the canvas; focused sidebar inputs own their keys.
document.querySelector("aside")!.addEventListener("keydown", (event) => event.stopPropagation());
element<HTMLSelectElement>("exposure-mode").value = autoExposure ? "auto" : "fixed";
element<HTMLInputElement>("fixed-exposure").value = String(fixedExposure);
element<HTMLInputElement>("exposure-low").value = String(exposureSettings.lowPercentile * 100);
element<HTMLInputElement>("exposure-high").value = String(exposureSettings.highPercentile * 100);
element<HTMLInputElement>("exposure-headroom").value = String(exposureSettings.highlightHeadroom);
function applyLightingDiagnostic(): void {
  scene.physical_environment.setLightingDiagnostic(
    element<HTMLSelectElement>("lighting-contribution").value as PhysicalLightingDiagnostic,
    element<HTMLInputElement>("aerial-perspective").checked
  );
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
}
if (query.get("aoLightingValidation") === "1") {
  Object.assign(window, { __aoLightingValidation: { renderer: () => renderer, scene } });
}
element("lighting-contribution").addEventListener("change", applyLightingDiagnostic);
element("aerial-perspective").addEventListener("change", applyLightingDiagnostic);
element("read-exposure").addEventListener("click", async () => {
  const active = renderer;
  if (!active) return;
  const button = element<HTMLButtonElement>("read-exposure");
  button.disabled = true;
  try {
    const sample = await active.readExposureDiagnostics();
    if (renderer !== active) return;
    exposureDiagnostic = sample;
    element("exposure-diagnostic").textContent = sample.autoExposure
      ? `Exposure ${sample.exposure.toPrecision(5)} · Metered L ${sample.meteredLuminance.toPrecision(5)} · Adapted L ${sample.adaptedLuminance.toPrecision(5)} · Log L ${sample.adaptedLogLuminance.toFixed(3)} stops · Highlight L ${sample.highlightLuminance.toPrecision(5)} (one-shot)`
      : `Fixed exposure ${sample.exposure.toPrecision(5)} · Meter disabled (one-shot)`;
  } catch (error) {
    element("exposure-diagnostic").textContent = `Diagnostic unavailable: ${String(error)}`;
  } finally {
    button.disabled = renderer === null || closing;
  }
});
element("reset-exposure").addEventListener("click", () => {
  renderer?.resetExposure();
  exposureDiagnostic = null;
  element("exposure-diagnostic").textContent = "Exposure reset; read again after the next frame";
});
function syncExposureControls(): void {
  element("fixed-exposure-control").hidden = element<HTMLSelectElement>("exposure-mode").value !== "fixed";
}
element("exposure-mode").addEventListener("change", syncExposureControls);
syncExposureControls();
element("debug-view").addEventListener("change", (event) => {
  if (!renderer) return;
  renderer.render_debug_view = (event.target as HTMLSelectElement).value as RenderDebugViewName;
  sssrControls.refresh();
  resetFrameSamples();
});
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
        element<HTMLInputElement>("jitter").checked = r.temporal_jitter_enabled;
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
  ],
  [
    "cone",
    (r: Renderer, v: boolean) => {
      r.packed_visibility_cone_enabled = v;
    }
  ]
] as const;
const aoControlIds = [
  "ao-radius",
  "ao-world-scale",
  "ao-strength",
  "ao-power",
  "ao-quality",
  "ao-denoise",
  "ao-radius-multiplier",
  "ao-falloff",
  "ao-distribution",
  "ao-thin-occluder",
  "ao-mip-offset"
] as const;
function applyAmbientOcclusionControls(): void {
  if (!renderer) return;
  for (const id of aoControlIds) {
    if (!element<HTMLInputElement | HTMLSelectElement>(id).reportValidity()) return;
  }
  renderer.setAmbientOcclusionSettings({
    radiusMeters: Number(element<HTMLInputElement>("ao-radius").value),
    metersPerWorldUnit: Number(element<HTMLInputElement>("ao-world-scale").value),
    strength: Number(element<HTMLInputElement>("ao-strength").value),
    finalValuePower: Number(element<HTMLInputElement>("ao-power").value),
    quality: element<HTMLSelectElement>("ao-quality").value as AmbientOcclusionSettings["quality"],
    denoisePasses: Number(element<HTMLSelectElement>("ao-denoise").value) as 0 | 1 | 2 | 3,
    radiusMultiplier: Number(element<HTMLInputElement>("ao-radius-multiplier").value),
    falloffRange: Number(element<HTMLInputElement>("ao-falloff").value),
    sampleDistributionPower: Number(element<HTMLInputElement>("ao-distribution").value),
    thinOccluderCompensation: Number(element<HTMLInputElement>("ao-thin-occluder").value),
    depthMipSamplingOffset: Number(element<HTMLInputElement>("ao-mip-offset").value)
  });
}
for (const id of aoControlIds) {
  element(id).addEventListener("change", () => {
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
  element(id).addEventListener("click", () => {
    if (!renderer || (view === "ambient-occlusion-temporal" && !renderer.fsr3_enabled)) return;
    element<HTMLSelectElement>("debug-view").value = view;
    renderer.render_debug_view = view;
    sssrControls.refresh();
    resetFrameSamples();
  });
}
element("ao-reset").addEventListener("click", () => {
  for (const [id, key] of [
    ["ao-quality", "quality"],
    ["ao-radius", "radiusMeters"],
    ["ao-world-scale", "metersPerWorldUnit"],
    ["ao-strength", "strength"],
    ["ao-power", "finalValuePower"],
    ["ao-denoise", "denoisePasses"],
    ["ao-radius-multiplier", "radiusMultiplier"],
    ["ao-falloff", "falloffRange"],
    ["ao-distribution", "sampleDistributionPower"],
    ["ao-thin-occluder", "thinOccluderCompensation"],
    ["ao-mip-offset", "depthMipSamplingOffset"]
  ] as const) {
    element<HTMLInputElement | HTMLSelectElement>(id).value = String(DUNGEON_AO_DEFAULT_SETTINGS[key]);
  }
  element<HTMLInputElement>("xegtao").checked = true;
  syncEffectParameters("xegtao");
  renderer?.setAmbientOcclusionSettings(DUNGEON_AO_DEFAULT_SETTINGS);
  resetFrameSamples();
});
function syncEffectParameters(id: string): void {
  const input = element<HTMLInputElement>(id);
  const parameters = input.getAttribute("aria-controls");
  if (parameters) element(parameters).hidden = !input.checked;
}
for (const [id, set] of effectSwitches) {
  syncEffectParameters(id);
  element<HTMLInputElement>(id).addEventListener("change", (event) => {
    syncEffectParameters(id);
    if (!renderer) return;
    const enabled = (event.target as HTMLInputElement).checked;
    if (id === "fsr3" && !enabled) {
      // The production bypass requires equal internal/output extents.
      renderer.internal_resolution_scale = 1;
      element<HTMLInputElement>("render-scale").value = "1";
      element("render-scale-value").textContent = "100%";
      element<HTMLInputElement>("jitter").checked = false;
      renderer.temporal_jitter_enabled = false;
    }
    set(renderer, enabled);
    sssrControls.refresh();
    if (id !== "xegtao" && id !== "ssr") renderer.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
element<HTMLInputElement>("damping").addEventListener("change", (event) => {
  syncEffectParameters("damping");
  if (controls) controls.enableDamping = (event.target as HTMLInputElement).checked;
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
  const input = element<HTMLInputElement>(id);
  input.addEventListener("input", () => {
    element(`${id}-value`).textContent = format(Number(input.value));
  });
  input.addEventListener("change", () => {
    if (!input.checkValidity()) return;
    apply(Number(input.value));
    renderer?.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
element<HTMLInputElement>("sse").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  if (!renderer || !input.checkValidity()) return;
  renderer.packed_visibility_sse_threshold = Number(input.value);
  renderer.invalidateTemporalHistory();
  resetFrameSamples();
});
function readSunCalendar() {
  return {
    dayOfYear: Number(element<HTMLInputElement>("sun-day").value),
    timeOfDay: Number(element<HTMLInputElement>("sun-time").value),
    latitude: Number(element<HTMLInputElement>("sun-latitude").value),
    longitude: Number(element<HTMLInputElement>("sun-longitude").value)
  };
}
function applySunControls(): void {
  const enabled = element<HTMLInputElement>("sun-calendar").checked;
  element("sun-calendar-parameters").hidden = !enabled;
  if (enabled) {
    const invalid = ["sun-day", "sun-time", "sun-latitude", "sun-longitude"]
      .map((id) => element<HTMLInputElement>(id))
      .find((input) => !input.checkValidity());
    if (invalid) {
      invalid.reportValidity();
      return;
    }
  }
  const parameters = readSunCalendar();
  element("sun-day-value").textContent = formatSunDay(parameters.dayOfYear);
  element("sun-time-value").textContent = formatSunTime(parameters.timeOfDay);
  const position = enabled ? calendarSunDirection(parameters) : null;
  element("sun-altitude-value").textContent = position ? `${position.altitudeDegrees.toFixed(1)}°` : "--";
  const intensity = Number(element<HTMLInputElement>("sun").value);
  scene.physical_environment.setSun(
    position?.direction ?? sunDirection,
    sunIrradiance.map((value) => value * intensity) as [number, number, number]
  );
}
element("sun-calendar").addEventListener("change", () => {
  applySunControls();
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
});
for (const id of ["sun-day", "sun-time", "sun-latitude", "sun-longitude"] as const) {
  element<HTMLInputElement>(id).addEventListener("input", () => {
    const input = element<HTMLInputElement>(id);
    if (!input.checkValidity()) {
      return;
    }
    if (id === "sun-day") {
      element("sun-day-value").textContent = formatSunDay(Number(input.value));
    }
    if (id === "sun-time") {
      element("sun-time-value").textContent = formatSunTime(Number(input.value));
    }
  });
  // Commit on release, like the intensity controls. Dragging does not repeatedly
  // regenerate the physical sky IBL or restart temporal history each frame.
  element<HTMLInputElement>(id).addEventListener("change", () => {
    const valid = ["sun-day", "sun-time", "sun-latitude", "sun-longitude"].every((parameter) =>
      element<HTMLInputElement>(parameter).checkValidity()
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
  element<HTMLInputElement>(id).addEventListener("input", () => {
    element(`${id}-value`).textContent = Number(element<HTMLInputElement>(id).value).toFixed(2);
  });
  element<HTMLInputElement>(id).addEventListener("change", () => {
    const value = Number(element<HTMLInputElement>(id).value);
    if (id === "sun") applySunControls();
    else scene.physical_environment.setSkyLuminanceScale(value);
    element(`${id}-value`).textContent = value.toFixed(2);
    renderer?.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
element<HTMLInputElement>("pause").addEventListener("change", (event) => {
  paused = (event.target as HTMLInputElement).checked;
  element<HTMLButtonElement>("step").disabled = !paused;
  framePacing?.setPaused(paused);
  resetFrameSamples();
  renderer?.invalidateTemporalHistory();
});
const visibilityChanged = () => {
  framePacing?.setVisible(document.visibilityState === "visible");
  resetFrameSamples();
};
document.addEventListener("visibilitychange", visibilityChanged);
element("step").addEventListener("click", () => {
  framePacing?.step();
});
element("apply-exposure").addEventListener("click", () => {
  const input = element<HTMLInputElement>("fixed-exposure");
  if (!input.checkValidity()) {
    input.reportValidity();
    return;
  }
  const url = new URL(location.href);
  url.searchParams.set("exposure", element<HTMLSelectElement>("exposure-mode").value);
  const low = element<HTMLInputElement>("exposure-low");
  const high = element<HTMLInputElement>("exposure-high");
  const headroom = element<HTMLInputElement>("exposure-headroom");
  low.setCustomValidity("");
  for (const control of [low, high, headroom]) {
    if (!control.checkValidity()) {
      control.reportValidity();
      return;
    }
  }
  low.setCustomValidity(
    Number(low.value) < Number(high.value) ? "" : "Low percentile must be below high percentile"
  );
  if (!low.reportValidity()) return;
  url.searchParams.set("fixedExposure", input.value);
  url.searchParams.set("exposureLow", String(Number(low.value) / 100));
  url.searchParams.set("exposureHigh", String(Number(high.value) / 100));
  url.searchParams.set("exposureHeadroom", headroom.value);
  void release()
    .then(() => location.assign(url.href))
    .catch(failCleanup);
});
element("release").addEventListener("click", () => {
  void release().catch(failCleanup);
});
element("reload").addEventListener("click", () => {
  void release()
    .then(() => location.reload())
    .catch(failCleanup);
});
function failCleanup(error: unknown): void {
  element("error").textContent += `\nRelease: ${String(error)}`;
  console.error(error);
}
element<HTMLInputElement>("profile").addEventListener("change", (event) => {
  profiled = (event.target as HTMLInputElement).checked;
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
element("export").addEventListener("click", () => {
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
giProfile.addEventListener("change", () => {
  renderer?.setSurfaceCacheGiSettings(
    giProfile.value === "quality"
      ? SURFACE_CACHE_GI_PRESETS.quality
      : giProfile.value === "1"
        ? SURFACE_CACHE_GI_PRESETS.balanced
        : { enabled: false }
  );
  const url = new URL(location.href);
  if (giProfile.value === "off") url.searchParams.set("gi", "0");
  else url.searchParams.set("gi", giProfile.value);
  history.replaceState(null, "", url);
  resetFrameSamples();
});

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
void start().catch(fail);
