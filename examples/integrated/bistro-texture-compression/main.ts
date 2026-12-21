import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import type { PostProcessPanelController } from "../../shared/post-process-controls.ts";
import type { WeatherPanelController } from "../../shared/weather-controls.ts";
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
import {
  createDefaultWebCookWorker,
  webCookCatalogSceneFraming,
  type WebCookSceneCatalogSnapshot
} from "../../../engine/src/assets.ts";
import {
  loadModel,
  loadOprcScene,
  type OprcLoadedScene,
  type ModelAsset,
  type ModelInstance,
  FirstPersonControls,
  PerspectiveCamera,
  PointLight,
  Renderer,
  RenderDebugView,
  type RenderDebugViewName,
  type ExposureDiagnostics,
  type PhysicalLightingDiagnostic,
  type WeatherPresetId,
  Scene
} from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { materialTextureLeaves } from "../../../engine/src/assets/PcMaterialTextures.ts";
import { TransparencyMode } from "../../../engine/src/material/enums.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";

import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { loadAssetRelease } from "../../../engine/src/loaders/loadAssetRelease.ts";
import { resolveExampleRendererConfig } from "../../shared/example-app.ts";
import { setupVsmControls } from "../../shared/vsm-controls.ts";
import { setupAoControls } from "../../shared/ao-controls.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import { DEMO_AUTO_EXPOSURE, demoExposureFromQuery, setupExposureControls } from "../../shared/auto-exposure.ts";
import { SUN_CALENDAR_YEAR } from "../../shared/sun-calendar.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: new URLSearchParams(location.search).get("mode") === "raw" ? "raw" : "cooked",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

const MiB = 1024 ** 2;
const query = new URLSearchParams(location.search);
/** Scheme S GI (performance) on by default in daytime (saves ~3.6 ms vs quality with 99%+ identical bounce);
 * night presets disable GI (-7.0 ms) where local streetlamps + volumetric fog dominate;
 * `?gi=0` forces off, `?gi=quality` forces quality. */
const initialGi = globalIlluminationSettings(
  query.get("gi") === "0"
    ? { enabled: false }
    : {
        enabled: true,
        profile: query.get("gi") === "quality" ? "quality" : "performance",
        contactOcclusion: 0.5
      }
);
/** Default 0.67 internal scale (AMD FSR3 Quality: 1286×724 → 1920×1080) with FSR3 + jitter;
 * "ultra" tier uses 0.77 (FSR3 Ultra Quality: 1478×831 → 1920×1080); `?renderScale=1` starts native with TAA. */
const BISTRO_DEFAULT_RENDER_SCALE = 0.67;
const RENDER_SCALE = ((): number => {
  const value = query.get("renderScale");
  if (value === null) return BISTRO_DEFAULT_RENDER_SCALE;
  const scale = Number(value);
  if (!(scale > 0 && scale <= 1)) throw new RangeError("renderScale must be in (0, 1]");
  return scale;
})();
const fixture = query.get("fixture") === "1";
const rawModeParam = (query.get("mode") ?? "cooked").toLowerCase();
const oprcMode = rawModeParam === "oprc";
const cookedMode = rawModeParam !== "raw" && !oprcMode;
const oprcMaxNonVectorDim: 512 | 1024 = query.get("oprcRes") === "1024" ? 1024 : 512;
const oprcUrl =
  query.get("oprcUrl") ?? "/assets/local-bistro-oprc/bistro_full_scene_10m_master.oprc.pak";
let oprcLoaded: OprcLoadedScene | undefined;
const requestedGeometryMiB = Number(query.get("geometryMiB") ?? (fixture ? 128 : 1536));
const geometryCapacityBytes =
  Number.isSafeInteger(requestedGeometryMiB) && requestedGeometryMiB >= 128 && requestedGeometryMiB <= 2048
    ? requestedGeometryMiB * MiB
    : (fixture ? 128 : 1536) * MiB;
const BISTRO_DEFAULT_EXPOSURE = Object.freeze({
  ...DEMO_AUTO_EXPOSURE,
  settings: Object.freeze({
    ...DEMO_AUTO_EXPOSURE.settings,
    keyValue: 0.20,
    speedUp: 6.3,
    speedDown: 7.1
  })
});
// Eye adaptation by default tuned for Bistro;
// ?performanceCapture / ?fixedExposure keep the fixed exposure, ?exposure= overrides.
const exposureConfig = demoExposureFromQuery(query, BISTRO_DEFAULT_EXPOSURE);
const autoExposure = exposureConfig.autoExposure;
const fixedExposure = exposureConfig.fixedExposure;
const exposureSettings = exposureConfig.settings;
let exposureDiagnostic: ExposureDiagnostics | null = null;
let sunDirection: readonly [number, number, number] = [0.39036003, 0.8922514, 0.22306285];
const sunIrradiance = [1.474, 1.8504, 1.91198] as const;
const cookedBase = new URL(
  fixture ? "/assets/local-bistro/cooked-smoke/" : "/assets/local-bistro/cooked/",
  location.href
).href;
const sourceUrl = fixture
  ? "/assets/local-bistro/smoke.glb"
  : "/assets/local-bistro/BistroExterior_static_fixed_occlusion.glb";
const scope = [
  ["Virtual Texture", "STREAMING VT"],
  ["Texture Page Table", "INTEGER MAPPING"],
  ["GPU Texture Feedback", "DELAYED / BOUNDED"],
  ["Physical Texture Page Cache", "FORMAT ATLASES"],
  ["Mip/Page Eviction", "BUDGETED LRU"],
  ["BC5 Normal", "GPU XY / RECONSTRUCT Z"],
  ["BC6H Environment", "NOT IMPLEMENTED"],
  ["MIT GPU BC Encoder", "DIRECTXTEX BC7 + BETSY BC4/5"],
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
const callbacks: Array<{ atMs: number; submitted: boolean; source: "raf" | "ready" }> = [];
let resumeFrame: (() => void) | undefined;
let lastSubmittedAt: number | null = null;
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
let controls: FirstPersonControls | undefined;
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
let fullMaterialMs: number | null = null;
let fullMaterialNavigationMs: number | null = null;
const startupSubmissions = {
  frames: 0,
  firstAtMs: null as number | null,
  lastAtMs: null as number | null,
  gapsOver33Ms: 0,
  gapsOver50Ms: 0,
  maxGapMs: 0
};
let fullFrame = Infinity;
let stableFrames = 0;
let completionPending = false;
let frameId = 0;
let refreshId = 0;
let teardown: unknown = null;
let progressTimings: Readonly<Record<string, number>> | null = null;
let lastSnapshot: ReturnType<typeof snapshot> | undefined;
let paused = false;
let stepFrames = 0;
let sampleResetFrame = 0;
let geometryActivity = "PENDING";
let geometryDelta = { uploadedBytes: 0, evicted: 0, reloads: 0 };
let lastGeometrySample: { uploaded: number; evicted: number; reloads: number } | undefined;

function resetFrameSamples(): void {
  cpu.normal.length = 0;
  cpu.profiled.length = 0;
  intervals.length = 0;
  callbacks.length = 0;
  lastSubmittedAt = null;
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
  const leaves = [...new Set(runtime?.materials.flatMap((m) => [...materialTextureLeaves(m)]) ?? [])];
  const products = new Map(leaves.map((t) => [t.image_source?.identity, t.image_source?.directory]));
  const masks = runtime?.materials.filter((m) => m.transparency_mode === TransparencyMode.AlphaTested) ?? [];
  const quality = {
    productCount: [...products.values()].filter(Boolean).length,
    textureLeafCount: leaves.length,
    allLeavesHaveSchema6: leaves.every((t) => t.image_source?.directory?.schemaVersion === 6),
    allFullMips: leaves.every((t) => {
      const m = t.image_source?.directory;
      return !!m && m.mipCount === Math.floor(Math.log2(Math.max(m.width, m.height))) + 1;
    }),
    transferFunctions: leaves.every((t) => {
      const m = t.image_source?.directory;
      return (
        !!m &&
        m.planes.every(
          (p) =>
            p.target ===
            (p.semantic === "exact-r"
              ? "r8"
              : p.semantic === "normal-xy"
                ? "bc5-rg"
                : p.semantic === "scalar-r"
                  ? "bc4-r"
                  : p.semantic === "color-rgba"
                    ? "bc7-rgba"
                    : "bc7-rgb")
        )
      );
    }),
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
    if (scopes.complete && scopes.scopeSumMs !== null) {
      gpu.push(scopes.scopeSumMs);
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
  const sampleElapsedMs = callbacks.length > 1 ? callbacks.at(-1)!.atMs - callbacks[0]!.atMs : 0;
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
    schema: "bistro-texture-compression-demo-v1",
    fixture,
    mode: cookedMode ? "Cooked" : "Raw",
    offlineCook: cooked?.manifest.evidence ?? null,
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
      fullMaterialMs,
      fullMaterialNavigationMs,
      startupSubmissions: { ...startupSubmissions },
      providerComplete: settled,
      initialization: cooked?.initialization ?? null,
      startupDemand: cooked?.startupEvidence() ?? null,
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
      normal: { cpuFrameMs: percentile(cpu.normal), gpuFrameMs: null, surfaceMs: null },
      profiled: {
        cpuFrameMs: percentile(cpu.profiled),
        nativeScopeSumMs: percentile(gpu),
        surfaceScopeSumMs: percentile(surface)
      },
      rafIntervalMs: percentile(
        rafCallbacks.slice(1).map((sample, index) => sample.atMs - rafCallbacks[index]!.atMs)
      ),
      submittedIntervalMs: percentile(intervals),
      submissions: {
        sampleElapsedMs,
        callbacks: sampledCallbacks.length,
        rafCallbacks: sampledCallbacks.filter((sample) => sample.source === "raf").length,
        readyCallbacks: sampledCallbacks.filter((sample) => sample.source === "ready").length,
        submitted: submittedCallbacks,
        deferred: sampledCallbacks.length - submittedCallbacks,
        framesPerSecond: sampleElapsedMs > 0 ? (submittedCallbacks * 1000) / sampleElapsedMs : null,
        callbacksPerSecond: sampleElapsedMs > 0 ? (sampledCallbacks.length * 1000) / sampleElapsedMs : null,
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
    geometryRequestedCapacityBytes: geometryCapacityBytes,
    streaming,
    geometryPages,
    renderState: {
      frame: renderer?.frame_count ?? 0,
      paused,
      view: renderer?.render_debug_view ?? "none",
      vsm: renderer?.shadowVisibilityEnabled ?? false,
      vsmSettings: renderer?.vsmSettings ?? null,
      localVsm: renderer
        ? {
            active: renderer.localVsmStats.active,
            lightCount: renderer.localVsmStats.lightCount,
            faceCount: renderer.localVsmStats.faceCount,
            allocatedBytes: renderer.localVsmStats.allocatedBytes
          }
        : null,
      gtao: renderer?.ambientOcclusionSettings.enabled ?? false,
      ambientOcclusionSettings: renderer?.ambientOcclusionSettings ?? null,
      fsr3: renderer?.fsr3_enabled ?? false,
      bloom: renderer?.bloom_enabled ?? false,
      postProcess: {
        toneMapping: scene.postProcess.colorGrading.toneMapping,
        bloomMode: scene.postProcess.bloom.mode,
        bloomIntensity: scene.postProcess.bloom.intensity,
        lensDirtIntensity: scene.postProcess.bloom.lensDirtIntensity,
        lensFlareEnabled: scene.postProcess.lensFlare.enabled,
        vignetteIntensity: scene.postProcess.filmFinish.vignetteIntensity,
        chromaticAberration: scene.postProcess.filmFinish.chromaticAberration,
        filmGrainIntensity: scene.postProcess.filmFinish.filmGrainIntensity,
        dithering: scene.postProcess.filmFinish.dithering
      },
      jitter: renderer?.temporalJitterActive ?? false,
      hzb: renderer?.packed_visibility_hzb_enabled ?? false,
      sse: renderer?.packed_visibility_sse_threshold ?? null,
      renderScale: renderer?.internal_resolution_scale ?? null,
      controls: controls
        ? {
            movementSpeed: controls.movementSpeed,
            dampingFactor: controls.dampingFactor,
            lookSpeed: controls.lookSpeed,
            autoForward: controls.autoForward
          }
        : null,
      temporal: renderer && renderer.frame_count > 0 ? renderer.temporalHistoryEvidence() : null,
      resolution: renderer?.resolutionEvidence() ?? null,
      exposure: {
        autoExposure: renderer?.autoExposureEnabled ?? autoExposure,
        fixedExposure: renderer?.fixedExposure ?? fixedExposure,
        settings: renderer?.exposureSettings ?? exposureSettings,
        lastRequestedGpuSample: exposureDiagnostic
      },
      environment: scene.physical_environment.snapshot(),
      sunCalendar: {
        enabled: scene.weather.snapshot().enabled,
        year: SUN_CALENDAR_YEAR,
        dayOfYear: 100,
        timeOfDay: Number(scene.weather.snapshot().astronomy.timeOfDay.toFixed(2)),
        latitude: 35,
        longitude: 0
      },
      authoredLights: 0,
      authoredHdr: false,
      ssr: renderer?.screenSpaceReflectionsSettings ?? null,
      globalIllumination: renderer?.globalIlluminationSettings ?? null,
      globalIlluminationEvidence: renderer?.globalIlluminationEvidence() ?? null,
      stages: renderer?.mainFrameGraphEvidence()?.program.stages ?? [],
      camera: {
        position: [camera.position.x, camera.position.y, camera.position.z],
        near: camera.near,
        far: camera.far,
        fov: camera.fovDegrees,
        forward: [camera.forward.x, camera.forward.y, camera.forward.z]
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
  ["RAF / ready / deferred", "callbacks"],
  ["Normal CPU P50/P95", "cpu"],
  ["Profiled CPU P50/P95", "profiledCpu"],
  ["Normal submit/completion P50/P95", "completion"],
  ["Profiled submit/completion P50/P95", "profiledCompletion"],
  ["In-flight / limit", "inFlight"],
  ["Completion / publication deferrals", "deferrals"],
  ["Profiled GPU P50/P95", "gpu"],
  ["Profiled Surface P50/P95", "surface"],
  ["Total software bytes", "total"]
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
  ["geometryBytes", "Resident geometry bytes"],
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
  ui.text("quick-fps", s.stable.submissions.framesPerSecond?.toFixed(1) ?? "--");
  const activeCpu = profiled ? s.stable.profiled.cpuFrameMs : s.stable.normal.cpuFrameMs;
  ui.text("quick-cpu", activeCpu ? `${activeCpu.p50.toFixed(1)} ms` : "--");
  ui.text(
    "quick-gpu",
    profiled && s.stable.profiled.nativeScopeSumMs
      ? `${s.stable.profiled.nativeScopeSumMs.p50.toFixed(1)} ms`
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
  aoControls.refresh();
  sssrControls.refresh();
  const jitterEvidence = state.temporal?.jitter;
  const committedJitter = jitterEvidence?.lastJitter;
  const renderValues: Record<string, string> = {
    effects: [
      state.vsm && "VSM",
      state.gtao && "XeGTAO",
      state.ssr?.enabled && "SSSR",
      state.fsr3 && "FSR3",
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
    geometryBytes: bytes(g?.residentBytes),
    geometryCapacity: `${bytes(s.geometry?.allocatedBytes)} / ${bytes(s.geometry?.metadataBytes)}`,
    geometryRequested: bytes(s.geometryRequestedCapacityBytes),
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
    callbacks: `${s.stable.submissions.rafCallbacks} / ${s.stable.submissions.readyCallbacks} / ${s.stable.submissions.deferred}`,
    cpu: pair(s.stable.normal.cpuFrameMs),
    profiledCpu: pair(s.stable.profiled.cpuFrameMs),
    completion: pair(s.stable.completionLatencyMs.normal),
    profiledCompletion: pair(s.stable.completionLatencyMs.profiled),
    inFlight: `${s.stable.submission?.inFlight ?? 0} / ${s.stable.submission?.inFlightLimit ?? 0}`,
    deferrals: `${s.stable.submission?.completionDeferredTicks ?? 0} / ${s.stable.submission?.publicationDeferredTicks ?? 0}`,
    gpu: pair(s.stable.profiled.nativeScopeSumMs),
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
  const modeLabel = oprcMode ? "OEG-PROC 8.48 MiB" : cookedMode ? "Cooked" : "Raw";
  ui.text("mode-name", modeLabel);
  const alternateMode = new URL(location.href);
  alternateMode.searchParams.set("mode", oprcMode ? "cooked" : cookedMode ? "oprc" : "cooked");
  ui.link(oprcMode ? "Switch to Cooked" : cookedMode ? "Switch to OEG-PROC" : "Switch to Cooked", alternateMode.href);
  ui.text("mode-switch", oprcMode ? "Cooked" : cookedMode ? "OEG-PROC" : "Cooked");
  ui.text(
    "importer-note",
    oprcMode
      ? "OEG-PROC 8.48 MiB Direct-VG + procedural VT stream (?mode=oprc)."
      : cookedMode
        ? "glTF material importer: KHR_materials_specular factors/maps supported."
        : "WebCook importer: KHR_materials_specular maps are not currently consumed."
  );
  if (!cookedMode && !oprcMode) {
    const head = await fetch(sourceUrl, { method: "HEAD", signal: abort.signal });
    if (!head.ok) throw new Error(`Local GLB unavailable: HTTP ${head.status}`);
    sourceBytes = Number(head.headers.get("content-length"));
  }
  const preloadedOprcBytes = oprcMode
    ? fetch(oprcUrl, { signal: abort.signal }).then(async (res) => {
        if (!res.ok) throw new Error(`Local OEG-PROC unavailable (${oprcUrl}): HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      })
    : undefined;
  void preloadedOprcBytes?.catch(() => undefined);
  // Overlap cooked release metadata + startup index + dependency prefetch directly
  // with WebGPU adapter/device initialization (~3.0 s) so zero IO/CPU time sits idle.
  const preloadedRelease = cookedMode
    ? loadAssetRelease(new URL("release.json", cookedBase).href, abort.signal, undefined, {
        rangeConcurrency: 8
      }).then((source) => {
        if (!closing && !abort.signal.aborted) {
          const manifest = source.product as typeof source.product & {
            framing?: { center: [number, number, number]; radius: number };
          };
          const bounds = source.product.bounds;
          const center = [0, 1, 2].map((axis) => (bounds[axis]! + bounds[axis + 3]!) / 2) as [number, number, number];
          const earlyFraming = manifest.framing ?? {
            center,
            radius: Math.hypot(...[0, 1, 2].map((axis) => (bounds[axis + 3]! - bounds[axis]!) / 2))
          };
          framing = earlyFraming;
          camera.aspect = Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight);
          applyTavernFrontView(earlyFraming);
          camera.update();
          void source.prewarmStartup(Array.from(camera.frustum), 2, abort.signal).catch(() => undefined);
        }
        return source;
      })
    : undefined;
  void preloadedRelease?.catch(() => undefined);
  renderer = new Renderer(
    resolveExampleRendererConfig(
      {
        preset: "standard",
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
            ? query.get("performanceCapture") === "1"
              ? {
                  ...DEMO_CAPTURE_BUDGET,
                  liveFrames: 32,
                  captureFrames: 128,
                  spansPerFrame: 512,
                  metricsPerFrame: 512,
                  maxJobs: 256,
                  maxObservations: 512
                }
              : DEMO_CAPTURE_BUDGET
            : undefined,
        diagnosticExperiment:
          query.get("devtools") === "1" || query.get("performanceCapture") === "1"
            ? demoDiagnosticExperiment(query)
            : undefined,
        imageTextureKernels: await loader.task("environment", "读取并校验本地图像处理内核", () =>
          exampleImageKernels()
        ),
        requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
        screenSpaceReflections: {
          enabled: moodUsesSssr(initialLightingMood)
        },
        autoExposure,
        fixedExposure,
        exposure: exposureSettings,
        globalIllumination: initialGi,
        renderScale: RENDER_SCALE
      },
      query
    )
  );
  await loader.initialize(renderer, { context });
  if (closing) {
    void preloadedRelease?.then((source) => source.close(), () => undefined);
    return;
  }
  vsmControls.sync();
  for (const [id, set] of effectSwitches) set(renderer, ui.flag(id));
  aoControls.apply();
  sssrControls.apply();
  renderer.devtools.setMode("off");
  if (query.get("devtools") === "1") await devtoolsHost?.ui(true);
  applyBistroQualityTier(initialQualityTier);
  applyBistroLocalVsmControls();
  applyBistroLightingMood(initialLightingMood);
  renderer.bloom_enabled = scene.postProcess.bloom.enabled;
  renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
  setPhase(oprcMode ? "Fetching / unpacking 8.48 MiB OEG-PROC scene" : "Reading / parsing GLB range catalog");
  ui.panel.onRefresh(refresh, { intervalMs: 500 });
  if (oprcMode) {
    loading = (async () => {
      const pakBytes = await loader.task("assets", "读取 8.48 MiB OEG-PROC 全场景压缩包", () =>
        preloadedOprcBytes!
      );
      sourceBytes = pakBytes.byteLength;
      const loadedScene = await loader.task("geometry", "Direct-VG 几何直通解包与程序化 VT 材质构建", () =>
        loadOprcScene(pakBytes, {
          signal: abort.signal,
          maxNonVectorDimension: oprcMaxNonVectorDim,
          onPhase: setPhase
        })
      );
      if (closing) {
        loadedScene.dispose();
        return;
      }
      oprcLoaded = loadedScene;
      framing = {
        center: [...loadedScene.framing.center] as [number, number, number],
        radius: loadedScene.framing.radius
      };
      camera.aspect = Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight);
      applyTavernFrontView(framing);
      loadedScene.instantiate(scene);
    })();
  } else if (cookedMode) {
    loading = loadCookedScene(
      renderer,
      scene,
      cookedBase,
      abort.signal,
      setPhase,
      geometryCapacityBytes,
      undefined,
      (value) => {
        framing = value;
        applyTavernFrontView(value);
      },
      camera,
      undefined,
      undefined,
      preloadedRelease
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
            setPhase("Mapping scene/materials / preparing Geometry Products");
          },

          onMaterials: (materials) => {
            coldMaterialBatches.add(materials);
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
  if (closing) return;
  applyBistroEmissiveProfile(activeLightingMood);
  controls = new FirstPersonControls(camera, canvas);
  controls.movementSpeed = Number(ui.value("move-speed") ?? 3.0);
  controls.lookSpeed = Number(ui.value("look-speed") ?? 0.15);
  controls.dampingFactor = Number(ui.value("damping-factor") ?? 0.35);
  controls.autoForward = ui.flag("auto-forward") ?? false;
  controls.enableSpeedWheel = true;
  controls.addEventListener("change", () => {
    if (controls) {
      const currentSpeed = Math.round(controls.movementSpeed * 10) / 10;
      if (ui.value("move-speed") !== String(currentSpeed)) {
        ui.set("move-speed", String(currentSpeed));
        ui.text("move-speed-value", `${currentSpeed} u/s`);
      }
    }
  });
  diagnosticControlsDisabled(false);
  aoControls.refresh();
  vsmControls.sync();
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas.parentElement!);
  resize();
  frameTavernFront();
  let previous = performance.now();
  const draw = (now: number, source: "raf" | "ready") => {
    if (closing || !renderer) return;
    try {
      const interval = now - previous;
      previous = now;
      if (paused && stepFrames === 0) {
        return;
      }
      const begin = performance.now();
      const dtSec = Math.min(0.1, interval / 1000);
      controls?.update(dtSec);
      camera.update();
      weatherPanelCtrl?.tick(dtSec);
      syncBistroLightningFlashLight();
      const beforeFrame = renderer.frame_count;
      if (allowPanelFrame(renderer)) renderer.render(scene, camera, dtSec);
      const submitted = renderer.frame_count > beforeFrame;
      if (submitted && !settled && firstUsefulMs !== null) {
        const at = performance.now();
        const prior = startupSubmissions.lastAtMs;
        startupSubmissions.frames++;
        startupSubmissions.firstAtMs ??= at;
        startupSubmissions.lastAtMs = at;
        if (prior !== null) {
          const gap = at - prior;
          startupSubmissions.gapsOver33Ms += Number(gap > 33.33);
          startupSubmissions.gapsOver50Ms += Number(gap >= 50);
          startupSubmissions.maxGapMs = Math.max(gap, startupSubmissions.maxGapMs);
        }
      }
      if (paused && submitted) stepFrames--;
      const duration = performance.now() - begin;
      const stableView = !cookedMode || renderer.sceneRefinementEvidence(scene)?.phase === "view-settled";
      if (!stableView) stableFrames = 0;
      if (submitted && fullQualityMs !== null && stableView) stableFrames++;
      if (
        !paused &&
        stableView &&
        fullQualityMs !== null &&
        stableFrames > 60 &&
        document.visibilityState === "visible"
      ) {
        callbacks.push({ atMs: now, submitted, source });
        if (callbacks.length > 600) callbacks.shift();
        if (submitted) {
          append(cpu[profiled ? "profiled" : "normal"], duration);
          if (lastSubmittedAt !== null) append(intervals, now - lastSubmittedAt);
          lastSubmittedAt = now;
        }
      } else {
        lastSubmittedAt = null;
      }
      if (
        submitted &&
        !completionPending &&
        (firstUsefulMs === null || fullQualityMs === null || fullMaterialMs === null)
      ) {
        const bootstrapShading = renderer.sceneUsesBootstrapShading(scene);
        completionPending = true;
        void renderer.device.queue
          .onSubmittedWorkDone()
          .then(() => {
            if (closing) return;
            if (firstUsefulMs === null) {
              firstUsefulMs = performance.now() - started;
              setPhase("First completed frame / refining");
            }
            const evidence = renderer!.graphics.texture_residency_if_created?.evidence();
            if (!bootstrapShading && fullMaterialMs === null) {
              fullMaterialNavigationMs = performance.now();
              fullMaterialMs = fullMaterialNavigationMs - started;
            }
            if (
              !bootstrapShading &&
              evidence &&
              (evidence.virtual?.sources
                ? evidence.virtual.complete && !evidence.virtual.limited
                : evidence.pendingTextureCount === 0) &&
              !evidence.pendingTextureCount
            ) {
              fullQualityMs = performance.now() - started;
              fullFrame = renderer!.frame_count;
              setPhase("Current-view texture demand ready / geometry and shadows refining");
            }
            completionPending = false;
          })
          .catch(fail);
      }
      if (renderer.deviceLost) throw new Error("WebGPU device lost");
    } catch (error) {
      fail(error);
    }
  };
  const frame = () => {
    draw(performance.now(), "raf");
    if (!closing) frameId = requestAnimationFrame(frame);
  };
  resumeFrame = () => {
    if (!closing && document.visibilityState === "visible") draw(performance.now(), "ready");
  };
  renderer.onFrameAvailable.add(resumeFrame);
  frameId = requestAnimationFrame(frame);
  observeRendererControls(ui, () => renderer);
  mountLibraryPanel({
    id: "bistro-texture-compression",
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
    cameraPresets: {
      label: "精选观景机位",
      choices: [
        { value: "front", label: "1 · 经典转角 Vespa 主视角" },
        { value: "vespa-close", label: "2 · Vespa 近景特写（景深 / 漆面）" },
        { value: "puddle-low", label: "3 · 低机位湿滑石板（倒影 / SSSR）" },
        { value: "alley-depth", label: "4 · 右侧街巷纵深（体积光 / 街灯）" }
      ],
      read: () => activeBistroViewpoint,
      write: (value) => applyBistroViewpoint(value as BistroViewpointId)
    },
    postProcess: {
      onPostProcessChange: () => {
        resetFrameSamples();
      },
      onControllerReady: (ctrl) => {
        postProcessPanelCtrl = ctrl;
        ctrl.setPresetId(activePostPresetId);
      }
    },
    weather: {
      onWeatherChange: () => {
        syncBistroStreetLightsWithWeather();
        resetFrameSamples();
      },
      onControllerReady: (ctrl) => {
        weatherPanelCtrl = ctrl;
        if (initialWeatherPreset) {
          ctrl.applyPreset(initialWeatherPreset, { syncTimeOfDay: false });
          syncBistroStreetLightsWithWeather();
        } else {
          // Re-apply initial mood through weatherPanelCtrl so WeatherPanel overrides stay synced
          applyBistroLightingMood(initialLightingMood);
        }
      }
    },
    resetCamera: frameTavernFront,
    release: release,
    report: report,
    framing: () => framing,
    applySunDirection: (direction) => {
      sunDirection = [...direction];
    }
  });
  // Start on "场景 -> 导演台" so the left smoked-glass panel opens cleanly on the director deck.
  const directorFolder = ui.panel.group("场景", "导演台", true);
  ui.panel.open(directorFolder);
  if (!cookedMode) {
    await loader.task("geometry", "生成模型几何产品并准备材质", () => asset?.whenContentReady());
    if (closing || !renderer) return;
    await loader.prepare(renderer, scene);
    finishScenePreparation();
  } else {
    if (cooked) await cooked.settled();
    finishScenePreparation();
  }
}

function finishScenePreparation(): void {
  if (closing) return;
  settled = true;
  applyBistroEmissiveProfile(activeLightingMood);
  setPhase(
    renderer?.sceneRefinementEvidence(scene)?.phase === "limited"
      ? "Capacity limited / valid coarse retained"
      : renderer?.sceneRefinementEvidence(scene)?.phase === "view-settled"
        ? "Current view settled"
        : "Source preparation complete / refinement active"
  );
  refresh();
}

function resize(): void {
  if (!renderer) return;
  const bounds = canvas.parentElement!.getBoundingClientRect();
  renderer.resize(Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)));
  camera.aspect = renderer.aspect_ratio;
  camera.update();
}

function configureSceneCamera(value = framing): number | null {
  if (!value) return null;
  const radius = value.radius;
  camera.fovDegrees = 45;
  ui.set("fov", "45");
  ui.text("fov-value", "45 deg");
  camera.near = Math.max(0.01, radius / 5000);
  camera.far = radius * 20;
  return radius;
}

function applyTavernFrontView(value = framing): void {
  if (configureSceneCamera(value) === null) return;
  // Iconic Bistro Hero Corner Angle: full corner storefront & turquoise dome, blue Vespa centered, foreground streetlamp & right archway depth
  camera.fovDegrees = 48;
  ui.set("fov", "48");
  ui.text("fov-value", "48 deg");
  camera.position.set(-22.0, 4.55, -0.6);
  camera.lookAt({ x: -12.0, y: 5.05, z: -0.35 });
  camera.update();
  controls?.stop();
  controls?.setOrientation();
  controls?.saveState();
  renderer?.invalidateTemporalHistory();
}

function frameTavernFront(): void {
  if (!controls || !renderer) return;
  applyTavernFrontView();
}

function frameScene(): void {
  const radius = configureSceneCamera();
  if (!framing || !controls || !renderer || radius === null) return;
  const c = framing.center;
  const halfFov = Math.atan(Math.tan(Math.PI / 6) * Math.min(1, camera.aspect));
  const distance = (radius / Math.sin(halfFov)) * 1.12;
  camera.position.set(c[0] + distance * 0.6, c[1] + distance * 0.5, c[2] + distance * Math.sqrt(0.39));
  camera.lookAt({ x: c[0], y: c[1], z: c[2] });
  camera.update();
  controls.stop();
  controls.setOrientation();
  controls.saveState();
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
  exposureDiagnostic = null;
  ui.text("exposure-diagnostic", "Renderer released; previous exposure sample is stale");
  if (resumeFrame) renderer?.onFrameAvailable.remove(resumeFrame);
  resumeFrame = undefined;
  diagnosticControlsDisabled(true);
  cancelAnimationFrame(frameId);
  clearInterval(refreshId);
  resizeObserver?.disconnect();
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
    controls?.dispose();
    controls = undefined;
    cooked?.dispose();
    cooked = undefined;
    oprcLoaded?.dispose();
    oprcLoaded = undefined;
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
  }
}

ui.onAction("frame-scene", frameScene);
ui.onAction("reset-camera", frameTavernFront);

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
const aoControls = setupAoControls(
  ui,
  () => renderer,
  resetFrameSamples,
  (view) => {
    ui.set("debug-view", view);
    sssrControls.refresh();
    resetFrameSamples();
  }
);
const sssrControls = setupSssrControls(ui, () => renderer, resetFrameSamples);
function diagnosticControlsDisabled(disabled: boolean): void {
  ui.panel.setEnabled(!disabled);
  ui.disable("step", disabled || !paused);
}
diagnosticControlsDisabled(true);
// FirstPersonControls listens globally; focused sidebar inputs own their keys.

setupExposureControls(ui, {
  config: exposureConfig,
  renderer: () => renderer,
  release: () => release(),
  onError: (error) => failCleanup(error)
});
ui.set("gi", initialGi.enabled);
ui.set("gi-profile", initialGi.profile);
ui.onChange("gi", () => {
  if (!renderer) return;
  renderer.setGlobalIlluminationSettings({ enabled: ui.flag("gi") });
  resetFrameSamples();
});
ui.onChange("gi-profile", () => {
  if (!renderer) return;
  renderer.setGlobalIlluminationSettings({ profile: ui.value("gi-profile") as typeof initialGi.profile });
  resetFrameSamples();
});
function compareGi(mode: "all" | "direct-only"): void {
  ui.set("gi", true);
  ui.set("debug-view", "none");
  if (renderer) {
    renderer.setGlobalIlluminationSettings({ enabled: true });
    renderer.render_debug_view = "none";
  }
  scene.physical_environment.setLightingDiagnostic(
    mode,
    scene.physical_environment.aerialPerspectiveEnabled
  );
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
}
ui.onAction("gi-compare-final", () => compareGi("all"));
ui.onAction("gi-compare-direct", () => compareGi("direct-only"));
if (RENDER_SCALE < 1) {
  ui.set("fsr3", true);
  ui.set("jitter", true);
  ui.set("render-scale", String(RENDER_SCALE));
  ui.text("render-scale-value", `${Math.round(RENDER_SCALE * 100)}%`);
}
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
  renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
  aoControls.refresh();
  sssrControls.refresh();
  resetFrameSamples();
});
const effectSwitches = [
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
      aoControls.refresh();
    }
  ],
  [
    "ssr",
    (r: Renderer, v: boolean) => {
      r.setScreenSpaceReflectionsSettings({ enabled: v });
      sssrControls.refresh();
    }
  ],
  [
    "fsr3",
    (r: Renderer, v: boolean) => {
      r.fsr3_enabled = v;
      if (v) ui.set("jitter", r.temporal_jitter_enabled);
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
    aoControls.refresh();
    sssrControls.refresh();
    if (id !== "xegtao" && id !== "ssr") renderer.invalidateTemporalHistory();
    resetFrameSamples();
  });
}
ui.onChange("auto-forward", () => {
  if (controls) controls.autoForward = ui.flag("auto-forward");
});
for (const [id, format, apply] of [
  [
    "render-scale",
    (v: number) => `${Math.round(v * 100)}%`,
    (v: number) => {
      if (renderer?.fsr3_enabled) {
        renderer.internal_resolution_scale = v;
        camera.aspect = renderer.aspect_ratio;
        camera.update();
      }
    }
  ],
  [
    "move-speed",
    (v: number) => `${v.toFixed(1)} u/s`,
    (v: number) => {
      if (controls) controls.movementSpeed = v;
    }
  ],
  [
    "look-speed",
    (v: number) => v.toFixed(2),
    (v: number) => {
      if (controls) controls.lookSpeed = v;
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
// Legacy Sun/Sky panel handlers removed — unified WeatherController owns Sun, Sky, Clouds, Fog & Day-Cycle.
ui.onChange("pause", () => {
  paused = ui.flag("pause");
  ui.disable("step", !paused);
  stepFrames = 0;
  resetFrameSamples();
  renderer?.invalidateTemporalHistory();
});
document.addEventListener("visibilitychange", resetFrameSamples);
ui.onAction("step", () => {
  if (paused) stepFrames++;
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
      prepareRendererProfile(renderer.devtools, { mode: "live", timestampEveryAttempts: 1 })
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
  link.download = "bistro-texture-compression.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
function setDemoCamera(
  position: readonly [number, number, number],
  target: readonly [number, number, number],
  cut = false
): void {
  controls?.stop();
  camera.position.set(...position);
  if (controls) {
    controls.lookAt(...target);
  } else {
    camera.lookAt({ x: target[0], y: target[1], z: target[2] });
  }
  camera.update();
  if (cut) {
    renderer?.invalidateTemporalHistory();
  }
}
// Read-only browser inspection and the same lifecycle action as the Release button.
Object.assign(window, {
  bistroDemo: {
    report,
    release,
    setCamera: setDemoCamera,
    cameraPosition: () => [camera.position.x, camera.position.y, camera.position.z]
  }
});

if (query.get("devtools") !== "0") {
  const host = createDevToolsHost({
    renderer: () => renderer,
    report,
    release,
    observations: () => ({ cpu, intervals, callbacks, resetFrame: sampleResetFrame }),
    resetSamples: resetFrameSamples,
    setCamera(position, target, cut) {
      controls?.stop();
      camera.position.set(...position);
      if (controls) {
        controls.lookAt(...target);
      } else {
        camera.lookAt({ x: target[0], y: target[1], z: target[2] });
      }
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
      controls?.stop();
      camera.position.set(c[0] + r * 0.08, c[1] + r * 0.08, c[2] + r * 0.22);
      if (controls) {
        controls.lookAt(c[0], c[1], c[2]);
      } else {
        camera.lookAt({ x: c[0], y: c[1], z: c[2] });
      }
      camera.update();
      renderer?.invalidateTemporalHistory();
    }
  });
  devtoolsHost = host;
  Object.assign(window, { rendererDevTools: host });
}
type BistroLightingMood = "day" | "night" | "rain-day" | "rain-night" | "snow-day" | "snow-night";

type BistroViewpointId = "front" | "vespa-close" | "puddle-low" | "alley-depth";
type BistroQualityTier = "ultra" | "balanced";
type BistroStreetLightMode = "auto" | "on" | "off";

function moodUsesSssr(mood: BistroLightingMood): boolean {
  return mood === "rain-day" || mood === "rain-night";
}

function moodUsesGi(mood: BistroLightingMood): boolean {
  // Direct-sun daytime scenes benefit strongly from sun-bounce GI; overcast rain-day and night scenes
  // are dominated by omnidirectional Sky IBL or local streetlamps, saving ~3.5-7 ms GPU with GI off.
  return mood === "day" || mood === "snow-day";
}

let postProcessPanelCtrl: PostProcessPanelController | undefined;
let weatherPanelCtrl: WeatherPanelController | undefined;
let bistroStreetLightBaseScale = 0;
let bistroStreetLightScale = -1;
let bistroStreetLightUserScale = 1.0;
let activeBistroViewpoint: BistroViewpointId = "front";
let activePostPresetId: "default" | "parisian-night" | "filmic-agx" | "golden-cinema" | "noir" = "default";

const initialLightingMood: BistroLightingMood = (() => {
  const raw = query.get("mood") ?? query.get("lighting");
  if (raw === "day" || raw === "golden-afternoon" || raw === "partly-cloudy") return "day";
  if (raw === "night" || raw === "twilight-magic" || raw === "dusk") return "night";
  if (raw === "rain-day" || raw === "rainy-day" || raw === "rain") return "rain-day";
  if (raw === "rain-night" || raw === "wet-night" || raw === "rainy-night" || raw === "storm-cinema") return "rain-night";
  if (raw === "snow-day" || raw === "snowy-day") return "snow-day";
  if (raw === "snow-night" || raw === "winter-snow" || raw === "snowy-night") return "snow-night";
  return "day";
})();
let activeLightingMood: BistroLightingMood = initialLightingMood;
let activeQualityTier: BistroQualityTier = "balanced";

const initialQualityTier: BistroQualityTier = (() => {
  const raw = query.get("quality");
  if (raw === "ultra") return "ultra";
  if (raw === "balanced") return "balanced";
  return query.get("renderScale") === "1" ? "ultra" : "balanced";
})();

const initialWeatherPreset: WeatherPresetId | null = (() => {
  const raw = query.get("weatherPreset");
  if (
    raw === "clear" ||
    raw === "partlyCloudy" ||
    raw === "fairCumulus" ||
    raw === "morningMist" ||
    raw === "goldenDusk" ||
    raw === "overcast" ||
    raw === "moonlitNight" ||
    raw === "lightRain" ||
    raw === "storm" ||
    raw === "snowfall" ||
    raw === "blizzard"
  ) {
    return raw;
  }
  return null;
})();

const initialLocalShadows = query.get("localShadows") !== "0";
const initialLocalFilter = (() => {
  const raw = query.get("localFilter");
  if (raw === "point" || raw === "stable-pcf" || raw === "soft-pcss") {
    return raw;
  }
  return initialQualityTier === "ultra" ? "soft-pcss" : "stable-pcf";
})();

const bistroLocalLights: { light: PointLight; baseIntensity: number; castsShadow: boolean }[] = [];
let bistroLightningFlashLight: PointLight | null = null;
let lastLightningFlashIntensity = 0;

function syncBistroLightningFlashLight(): void {
  // Only pulse the overhead local flash light once scene preparation is settled and night local lights
  // are already active (avoids flipping sceneHasDirectLights mid-load; daytime rain uses physical sky+fog flash).
  if (!settled || !bistroLightningFlashLight) return;
  const snap = scene.weather.snapshot();
  const isNight = snap.astronomy.sunElevationDeg < 2;
  const active =
    isNight &&
    bistroStreetLightScale > 0 &&
    snap.enabled &&
    snap.controls.lightningEnabled &&
    snap.lightning.active &&
    snap.lightning.envelope > 1e-4;
  // Overhead storm sky-flash fill (shadowless, 0 extra passes): lights wet roofs, facades & puddles in electric blue-white
  const target = active ? snap.lightning.envelope * 9500 : 0;
  if (Math.abs(target - lastLightningFlashIntensity) > 0.5 || (target === 0 && lastLightningFlashIntensity !== 0)) {
    lastLightningFlashIntensity = target;
    bistroLightningFlashLight.intensity = target;
    bistroLightningFlashLight.notifyChanged();
  }
}

/**
 * 8 real local lights placed at the EXACT cooked Bistro AABB centers of the Parisian
 * cast-iron streetlamp lanterns (y=6.80..6.81m, r=0.46m -> nearClip=0.56m) and hanging
 * cafe awning globes (y=3.85..4.28m, r=0.23m -> nearClip=0.34m).
 * The 5 tall streetlamps + hero Vespa awning globe cast full PCSS Local VSM shadows (36 faces),
 * while the 2 subtle wall-hugged fill globes stay shadowless for 25% faster night frames.
 *
 * Kept permanently in `scene` with `intensity=0, casts_shadow=false` during daytime so
 * Local VSM stays 0 B / idle in daylight while NativeSurface local-light PSOs stay warm
 * for instant zero-stall day->twilight->night preset switching!
 */
const BISTRO_LAMP_SPECS: readonly {
  pos: readonly [number, number, number];
  rgb: readonly [number, number, number];
  intensity: number;
  distance: number;
  radius: number;
  nearClip: number;
  castsShadow: boolean;
}[] = [
  // 1. Left foreground tall Parisian cast-iron streetlamp (model 1166 lantern center, larger 0.34m glass emitter softens iron rim)
  { pos: [-6.93, 6.66, -6.70], rgb: [1.0, 0.80, 0.52], intensity: 54, distance: 16.5, radius: 0.34, nearClip: 0.58, castsShadow: true },
  // 2. Middle archway-corner tall Parisian cast-iron streetlamp (model 1170 lantern center)
  { pos: [-3.34, 6.66, 7.44], rgb: [1.0, 0.80, 0.52], intensity: 58, distance: 17.0, radius: 0.34, nearClip: 0.58, castsShadow: true },
  // 3. Right boulevard tall Parisian cast-iron streetlamp (model 1171 lantern center)
  { pos: [-2.81, 6.66, 16.06], rgb: [1.0, 0.79, 0.50], intensity: 52, distance: 16.0, radius: 0.32, nearClip: 0.58, castsShadow: true },
  // 4. Foreground right streetlamp illuminating plaza & wet puddles (shadowless fill to avoid blowing out close iron bars)
  { pos: [-15.44, 6.64, 3.34], rgb: [1.0, 0.80, 0.52], intensity: 46, distance: 16.0, radius: 0.36, nearClip: 0.62, castsShadow: false },
  // 5. Deep inside-archway streetlamp (shadowless fill)
  { pos: [12.50, 6.68, 13.85], rgb: [1.0, 0.78, 0.48], intensity: 64, distance: 18.0, radius: 0.34, nearClip: 0.58, castsShadow: false },
  // 6. Left red-awning hanging warm tungsten globe (model 1269 near corner, soft fill)
  { pos: [-1.96, 3.85, -7.36], rgb: [1.0, 0.76, 0.46], intensity: 20, distance: 10.0, radius: 0.16, nearClip: 0.34, castsShadow: false },
  // 7. Right red-awning hanging warm tungsten globe above blue Vespa & tables (hero shadow caster)
  { pos: [-0.72, 4.28, 1.19], rgb: [1.0, 0.78, 0.48], intensity: 26, distance: 11.5, radius: 0.18, nearClip: 0.34, castsShadow: true },
  // 8. Corner cafe facade warm wall sconce globe (soft doorway fill)
  { pos: [-2.88, 4.27, -3.58], rgb: [1.0, 0.75, 0.44], intensity: 11, distance: 8.5, radius: 0.14, nearClip: 0.34, castsShadow: false },
  // 9. Mid-archway tunnel warm lantern fill (illuminates arch vault & volumetric mist inside archway, 0 shadow cost)
  { pos: [3.8, 5.9, 10.4], rgb: [1.0, 0.77, 0.46], intensity: 52, distance: 18.0, radius: 0.36, nearClip: 0.55, castsShadow: false }
];

type BistroMaterialRef = import("../../../engine/src/material/StandardMaterial.ts").StandardMaterial;
const bistroAuthoredEmissives = new WeakMap<BistroMaterialRef, readonly [number, number, number]>();

/**
 * Live HDR emissive material tuning (zero pipeline rebuild / zero re-cook):
 * Cooked Bistro glTF has SDR emissiveStrength=1.0 across 10 emissive materials and MaterialProduct
 * omits string names. We classify them structurally via their TextureProduct descriptors:
 *  - Streetlamps & cafe globes (2 mats sharing the same 64x64 warm lantern emissive identity):
 *      rich warm HDR glow so lanterns cast real golden Bloom halos.
 *  - Shop signs (2 mats with 2048x2048 emissive textures): moderate readable warm sign glow.
 *  - Colorful party string lights (6 mats with unique 64x64 primary-RGB emissive textures):
 *      restrained, warm-balanced incandescent glow so fairy bulbs stay tasteful Parisian cafe lights
 *      instead of radioactive neon magenta/blue/green Bloom orbs!
 */
function applyBistroEmissiveProfile(mood: BistroLightingMood): void {
  const materials = renderer?.graphics?.render_world.runtime(scene)?.materials;
  if (!materials || materials.length === 0) {
    return;
  }
  const isNight = mood === "night" || mood === "rain-night" || mood === "snow-night";
  const isRainDay = mood === "rain-day";

  // Count how many emissive materials share each emissive texture identity
  // (Spotlight_Glass_Emissive & Emissive_StreetLight share the exact same 64x64 warm lantern texture).
  const emissiveIdCounts = new Map<string, number>();
  for (const mat of materials) {
    const id = mat.texture_emissive?.image_source?.identity;
    if (id) {
      emissiveIdCounts.set(id, (emissiveIdCounts.get(id) ?? 0) + 1);
    }
  }

  for (const mat of materials) {
    let base = bistroAuthoredEmissives.get(mat);
    if (!base) {
      const r0 = mat.emissive_factor.r;
      const g0 = mat.emissive_factor.g;
      const b0 = mat.emissive_factor.b;
      if (r0 <= 0.01 && g0 <= 0.01 && b0 <= 0.01) {
        continue;
      }
      base = [r0, g0, b0];
      bistroAuthoredEmissives.set(mat, base);
    }

    const eDir = mat.texture_emissive?.image_source?.directory;
    const aDir = mat.texture_albedo?.image_source?.directory;
    const eId = mat.texture_emissive?.image_source?.identity ?? "";
    const eMaxDim = eDir ? Math.max(eDir.width, eDir.height) : 0;
    const aMaxDim = aDir ? Math.max(aDir.width, aDir.height) : 0;
    const isShopSign = eMaxDim >= 512;
    // Emissive_StreetLight (tall Parisian lanterns + hanging cafe globes) has cooked identity 27e94fd644c35dcd...
    const isStreetLight = eId.startsWith("27e94fd644c35dcd");
    // Spotlight_Glass_Emissive (wall sconces under awning) shares white 64x64 emissive with White string bulb,
    // but uniquely carries a 2048x2048 albedo texture (string bulbs are 16x16).
    const isWallSpotlight = !isShopSign && !isStreetLight && aMaxDim >= 512 && (emissiveIdCounts.get(eId) ?? 0) >= 2;

    let mulR = 1.0;
    let mulG = 1.0;
    let mulB = 1.0;
    if (isNight) {
      if (isStreetLight) {
        // Tall Parisian streetlamps & hanging cafe globes: warm incandescent HDR core with golden Bloom halo
        // (texture is already warm amber, so neutral-cream multiplier lets GT7 form a luminous warm-white core!)
        const boost = mood === "rain-night" ? 11.2 : 10.2;
        mulR = boost * 0.96;
        mulG = boost * 1.04;
        mulB = boost * 1.08;
      } else if (isWallSpotlight) {
        // Cafe wall sconces under red awnings: cozy warm tungsten glow
        mulR = 5.4;
        mulG = 4.4;
        mulB = 3.1;
      } else if (isShopSign) {
        // Book Store & Pharmacy illuminated signs
        mulR = 2.8;
        mulG = 2.6;
        mulB = 2.2;
      } else {
        // 6 Paris_StringLights_01_{Orange,Red,White,Pink,Blue,Green} fairy bulbs:
        // tasteful warm-vintage incandescent sparkle without radioactive primary neon Bloom orbs!
        mulR = 1.75;
        mulG = 1.38;
        mulB = 0.88;
      }
    } else if (isRainDay) {
      if (isStreetLight) {
        mulR = 2.1;
        mulG = 2.2;
        mulB = 2.1;
      } else if (isWallSpotlight) {
        mulR = 1.9;
        mulG = 1.7;
        mulB = 1.35;
      } else if (isShopSign) {
        mulR = 1.45;
        mulG = 1.4;
        mulB = 1.3;
      } else {
        mulR = 1.05;
        mulG = 0.95;
        mulB = 0.82;
      }
    }

    const r = base[0] * mulR;
    const g = base[1] * mulG;
    const b = base[2] * mulB;
    mat.emissive_factor.setRGB(r, g, b);
    mat.appearance_inputs.set("emissive 0", [r]);
    mat.appearance_inputs.set("emissive 1", [g]);
    mat.appearance_inputs.set("emissive 2", [b]);
  }
}

function ensureBistroLocalLightsMounted(): void {
  if (bistroLocalLights.length > 0) {
    return;
  }
  for (const spec of BISTRO_LAMP_SPECS) {
    const light = new PointLight();
    light.position.set(spec.pos[0], spec.pos[1], spec.pos[2]);
    light.color.setRGB(spec.rgb[0], spec.rgb[1], spec.rgb[2]);
    light.intensity = 0;
    light.distance = spec.distance;
    light.radius = spec.radius;
    light.near_clip_distance = spec.nearClip;
    light.casts_shadow = false;
    light.updateMatrices();
    light.notifyChanged();
    scene.add(light);
    bistroLocalLights.push({ light, baseIntensity: spec.intensity, castsShadow: spec.castsShadow });
  }
  if (!bistroLightningFlashLight) {
    const flash = new PointLight();
    flash.position.set(-8.0, 32.0, 6.0);
    flash.color.setRGB(0.68, 0.84, 1.0);
    flash.intensity = 0;
    flash.distance = 92.0;
    flash.radius = 2.0;
    flash.casts_shadow = false;
    flash.updateMatrices();
    flash.notifyChanged();
    scene.add(flash);
    bistroLightningFlashLight = flash;
    lastLightningFlashIntensity = 0;
  }
}

function clearBistroLocalLights(): void {
  ensureBistroLocalLightsMounted();
  bistroStreetLightBaseScale = 0;
  if (bistroStreetLightScale === 0) {
    return;
  }
  bistroStreetLightScale = 0;
  for (const entry of bistroLocalLights) {
    entry.light.intensity = 0;
    entry.light.casts_shadow = false;
    entry.light.notifyChanged();
  }
}

function populateBistroLocalLights(intensityScale: number): void {
  ensureBistroLocalLightsMounted();
  bistroStreetLightBaseScale = Math.max(0, intensityScale);
  const clamped = Math.max(0, bistroStreetLightBaseScale * bistroStreetLightUserScale);
  if (Math.abs(bistroStreetLightScale - clamped) < 1e-3) {
    return;
  }
  bistroStreetLightScale = clamped;
  const cast = clamped > 0.01;
  for (const entry of bistroLocalLights) {
    entry.light.intensity = entry.baseIntensity * clamped;
    entry.light.casts_shadow = cast && entry.castsShadow;
    entry.light.notifyChanged();
  }
}

function applyBistroLocalVsmControls(): void {
  if (!renderer) {
    return;
  }
  renderer.setVsmSettings({
    localShadowsEnabled: initialLocalShadows,
    localShadowFilterMode: initialLocalFilter,
    localShadowNormalBias: 1.35
  });
}

function applyBistroQualityTier(tier: BistroQualityTier): void {
  activeQualityTier = tier;
  ui.set("bistro-quality", tier);
  if (!renderer) {
    return;
  }
  const isUltra = tier === "ultra";
  const allowGi = query.get("gi") !== "0" && moodUsesGi(activeLightingMood);
  const giProfile =
    query.get("gi") === "quality" ? "quality" : isUltra ? "quality" : "performance";
  // Balanced uses 0.67× FSR3 Quality (1286×724 → 1920×1080); Ultra uses 0.77× FSR3 Ultra Quality (1478×831 → 1920×1080)
  const tierScale = isUltra ? 0.77 : BISTRO_DEFAULT_RENDER_SCALE;
  const scale = query.has("renderScale") ? RENDER_SCALE : tierScale;
  const sse = isUltra ? 1.5 : 2.0;
  const localFilter = isUltra ? "soft-pcss" : "stable-pcf";
  // Keep Native TAA / TSR active at 1.00x native scale as well as upscaled tiers.
  renderer.fsr3_enabled = true;
  renderer.temporal_jitter_enabled = true;
  renderer.setResolutionScale(scale);
  ui.set("fsr3", true);
  ui.set("jitter", true);
  ui.set("render-scale", String(scale));
  ui.text("render-scale-value", `${Math.round(scale * 100)}%`);
  renderer.packed_visibility_sse_threshold = sse;
  ui.set("sse", String(sse));
  renderer.setVsmSettings({
    filterMode: isUltra ? "soft-pcss" : "stable-pcf",
    localShadowFilterMode: localFilter,
    lightSize: 0.45,
    depthBiasTexels: 5.5,
    angularBiasTexels: 0.65,
    clipExtentScale: 0.25,
    shadowLodErrorTexels: isUltra ? 2.0 : 4.0,
    dirtyPageBudget: isUltra ? 32 : 16
  });
  renderer.setAmbientOcclusionSettings({
    enabled: true,
    mode: "fast",
    radiusMeters: 1.25,
    metersPerWorldUnit: 0.91,
    strength: 1.0,
    finalValuePower: 1.5
  });
  const sssrOn = moodUsesSssr(activeLightingMood);
  renderer.setScreenSpaceReflectionsSettings({
    enabled: sssrOn,
    reflectionResolution: isUltra ? "full-rate" : "low-rate",
    // Keep SSSR on wet puddles & glossy paint (never grazing sky glare on dry matte stone!)
    maxRoughness: sssrOn ? 0.56 : 0.40,
    roughnessFadeEnd: sssrOn ? 0.48 : 0.33,
    strength: 1.0,
    thicknessMeters: 0.22,
    temporalStability: 0.84
  });
  ui.set("ssr", sssrOn);
  sssrControls.refresh();
  renderer.setGlobalIlluminationSettings({
    enabled: allowGi,
    profile: giProfile,
    contactOcclusion: 0.5
  });
  ui.set("gi", allowGi);
  ui.set("gi-profile", giProfile);
  renderer.setPhysicalClearSkyProbeSpacingMeters(300, 55);
  scene.contactShadows.enabled = true;
  renderer.invalidateTemporalHistory();
  resetFrameSamples();
  ui.panel.invalidate();
}

function syncBistroStreetLightsWithWeather(): void {
  const mode = (ui.value("street-light-mode") || "auto") as BistroStreetLightMode;
  if (mode === "off") {
    clearBistroLocalLights();
    return;
  }
  if (mode === "on") {
    populateBistroLocalLights(0.75);
    return;
  }
  const snap = scene.weather.snapshot();
  if (!snap.enabled) {
    return;
  }
  const elev = snap.astronomy.sunElevationDeg;
  if (elev < 2) {
    populateBistroLocalLights(0.82);
  } else if (elev < 10) {
    populateBistroLocalLights(0.65);
  } else if (elev < 24) {
    populateBistroLocalLights(0.28);
  } else {
    clearBistroLocalLights();
  }
}

function applyBistroViewpoint(viewId: BistroViewpointId): void {
  activeBistroViewpoint = viewId;
  if (viewId === "front") {
    frameTavernFront();
    return;
  }
  const poses: Record<
    Exclude<BistroViewpointId, "front">,
    { pos: readonly [number, number, number]; target: readonly [number, number, number]; fov: number }
  > = {
    "vespa-close": { pos: [-14.8, 1.75, 2.0], target: [-8.2, 1.45, 0.4], fov: 42 },
    "puddle-low": { pos: [-18.2, 0.78, 4.8], target: [-6.5, 2.1, -0.5], fov: 46 },
    "alley-depth": { pos: [-12.5, 2.2, 8.2], target: [4.5, 2.8, 3.2], fov: 46 }
  };
  const p = poses[viewId];
  camera.fovDegrees = p.fov;
  ui.set("fov", String(p.fov));
  ui.text("fov-value", `${p.fov} deg`);
  camera.position.set(p.pos[0], p.pos[1], p.pos[2]);
  camera.lookAt({ x: p.target[0], y: p.target[1], z: p.target[2] });
  camera.update();
  controls?.stop();
  controls?.setOrientation();
  controls?.saveState();
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
}

function applyBistroLightingMood(mood: BistroLightingMood): void {
  clearPendingThunder();
  activeLightingMood = mood;
  ui.set("bistro-lighting", mood);
  const streetMode: BistroStreetLightMode =
    mood === "day" || mood === "rain-day" || mood === "snow-day" ? "off" : "auto";
  ui.set("street-light-mode", streetMode);
  const setStreet = (scale: number) => {
    if (streetMode === "off" || scale <= 0) clearBistroLocalLights();
    else populateBistroLocalLights(scale);
  };
  const setSssr = (enabled: boolean, maxRoughness = 0.40, roughnessFadeEnd = 0.33) => {
    ui.set("ssr", enabled);
    renderer?.setScreenSpaceReflectionsSettings({
      enabled,
      maxRoughness,
      roughnessFadeEnd
    });
    sssrControls.refresh();
  };
  const setDefaultExposureIfNotOverridden = (keyValue: number, speedUp: number, speedDown: number) => {
    if (!renderer) return;
    if (!query.has("exposureKey") && !query.has("exposureSpeedUp") && !query.has("exposureSpeedDown")) {
      renderer.setExposureSettings({ keyValue, speedUp, speedDown });
    }
  };
  const applyPost = (
    presetId: "default" | "parisian-night" | "filmic-agx" | "golden-cinema" | "noir",
    extra?: Parameters<typeof scene.postProcess.set>[0]
  ) => {
    activePostPresetId = presetId;
    scene.postProcess.applyPreset(presetId);
    if (extra) {
      scene.postProcess.set(extra);
    }
    postProcessPanelCtrl?.setPresetId(presetId);
    if (renderer) {
      renderer.bloom_enabled = scene.postProcess.bloom.enabled;
      renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
    }
  };
  const applyWeather = (
    preset: WeatherPresetId,
    opts: Parameters<WeatherPanelController["applyPreset"]>[1]
  ) => {
    if (weatherPanelCtrl) {
      weatherPanelCtrl.applyPreset(preset, opts);
    } else {
      scene.weather.enable(preset, { syncTimeOfDay: opts?.syncTimeOfDay ?? false });
      scene.weather.setAstronomy({ override: opts?.sunOverride ?? null });
      if (opts?.controls) scene.weather.configure(opts.controls);
      if (opts?.timeOfDay !== undefined) scene.weather.setTimeOfDay(opts.timeOfDay);
      if (opts?.surface) scene.weather.setInertiaState(opts.surface);
      if (opts?.overrides) scene.weather.setOverrides(opts.overrides);
    }
  };

  if (renderer) {
    const giEnabled = query.get("gi") !== "0" && moodUsesGi(mood);
    const giProfile =
      query.get("gi") === "quality"
        ? "quality"
        : activeQualityTier === "ultra"
          ? "quality"
          : "performance";
    renderer.setPhysicalClearSkyProbeSpacingMeters(300, 55);
    renderer.packed_visibility_sse_threshold = activeQualityTier === "ultra" ? 1.5 : 2.0;
    ui.set("sse", activeQualityTier === "ultra" ? "1.5" : "2");
    renderer.setAmbientOcclusionSettings({
      enabled: true,
      mode: "fast",
      radiusMeters: 1.25,
      metersPerWorldUnit: 0.91,
      strength: 1.0,
      finalValuePower: 1.5
    });
    renderer.setGlobalIlluminationSettings({
      enabled: giEnabled,
      profile: giProfile,
      contactOcclusion: 0.5
    });
    ui.set("gi", giEnabled);
    ui.set("gi-profile", giProfile);
  }
  applyBistroEmissiveProfile(mood);

  if (mood === "day") {
    // 1. 白天：高角度清澈日光（az=286°, el=77°）+ GT7 色调映射 + UE5 局部曝光 + 性能 GI，关闭体积云、雾、SSSR 与街灯
    applyWeather("partlyCloudy", {
      syncTimeOfDay: false,
      timeOfDay: 16.0,
      sunOverride: { sunAzimuthDeg: 286, sunElevationDeg: 77.0 },
      controls: {
        cloudsEnabled: false,
        cloudQuality: "performance",
        cloudCoverage: 0.24,
        cirrusCoverage: 0.28,
        fogEnabled: false,
        froxelEnabled: false,
        fogQuality: "performance",
        fogDensity: 0.35,
        lightShaftsEnabled: false,
        precipitationEnabled: false,
        surfaceWeatherEnabled: false,
        lightningEnabled: false,
        windSpeed: 5.0,
        windDirectionDeg: 48
      },
      surface: { wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0 },
      overrides: {
        sunStrength: 4.15,
        skyLuminanceScale: 2.2,
        fog: {
          startDistance: 12,
          secondDensity: 0.20,
          froxelMaxDistance: 240,
          shadows: true,
          localLighting: false,
          noiseStrength: 0.04
        }
      }
    });
    scene.physical_environment.setSkyIblScale(0.82);
    setSssr(false, 0.40, 0.33);
    setDefaultExposureIfNotOverridden(0.3, 6.3, 7.1);
    setStreet(0);
    applyPost("default", {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: 0.0,
        tint: 0.0,
        power: [1.0, 1.0, 1.0],
        contrast: 1.0,
        vibrance: 1.0,
        saturation: 1.0
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.3,
        threshold: 2.3,
        knee: 0.86,
        radius: 0.6,
        maxLuminanceCap: 6.0,
        lensDirtIntensity: 0.0
      },
      lensFlare: { enabled: false },
      filmFinish: {
        rcasSharpness: 0.55,
        vignetteIntensity: 0.0,
        chromaticAberration: 0.0,
        filmGrainIntensity: 0.0,
        dithering: true
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.8,
        shadowContrast: 0.78,
        detailStrength: 1.12,
        spatialSigma: 1.5,
        rangeSigma: 1.25,
        minGainEv: -2.0,
        maxGainEv: 2.0
      }
    });
  } else if (mood === "night") {
    // 2. 晚上：静谧巴黎夜街 + 顺滑无闪烁 3D Froxel 街灯体积光晕 + HDR 暖灯与柔和复古彩灯 + 拱门纵深补光
    applyWeather("moonlitNight", {
      syncTimeOfDay: false,
      timeOfDay: 22.0,
      sunOverride: { sunAzimuthDeg: 310, sunElevationDeg: -3.2 },
      controls: {
        cloudsEnabled: false,
        cloudQuality: "performance",
        cloudCoverage: 0.28,
        cirrusCoverage: 0.24,
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "performance",
        fogDensity: 2.6,
        lightShaftsEnabled: false,
        precipitationEnabled: false,
        surfaceWeatherEnabled: false,
        lightningEnabled: false,
        windSpeed: 4.0,
        windDirectionDeg: 55
      },
      surface: { wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0 },
      overrides: {
        sunStrength: 0.4,
        skyLuminanceScale: 0.78,
        fog: {
          startDistance: 4.5,
          secondBaseHeight: 5.5,
          secondHeightFalloff: 0.22,
          secondDensity: 2.2,
          froxelMaxDistance: 85,
          shadows: false,
          localLighting: true,
          noiseStrength: 0.14,
          noiseScale: 0.032,
          skyContribution: 0.05,
          g: 0.56
        }
      }
    });
    scene.physical_environment.setSkyIblScale(0.54);
    setSssr(false, 0.40, 0.33);
    setDefaultExposureIfNotOverridden(0.25, 5.5, 6.5);
    setStreet(1.72);
    applyPost("default", {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.04,
        tint: 0.0,
        power: [1.0, 1.0, 1.0],
        contrast: 1.04,
        vibrance: 1.04,
        saturation: 1.02
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.38,
        threshold: 1.35,
        knee: 0.78,
        radius: 0.76,
        maxLuminanceCap: 8.0,
        lensDirtIntensity: 0.0
      },
      lensFlare: { enabled: false },
      filmFinish: {
        rcasSharpness: 0.55,
        vignetteIntensity: 0.0,
        chromaticAberration: 0.0,
        filmGrainIntensity: 0.0,
        dithering: true
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.80,
        shadowContrast: 0.80,
        detailStrength: 1.12,
        spatialSigma: 1.5,
        rangeSigma: 1.25,
        minGainEv: -2.0,
        maxGainEv: 2.0
      }
    });
  } else if (mood === "rain-day") {
    // 3. 雨天白天：真实全阴雷雨漫射天光（无直射晴天硬阴影）+ 清晰半透明玻璃雨丝 + 雷暴闪电与雷声 + 湿滑水洼 SSSR 反射 + 解析雨雾
    applyWeather("storm", {
      syncTimeOfDay: false,
      timeOfDay: 14.5,
      sunOverride: { sunAzimuthDeg: 286, sunElevationDeg: 58.0 },
      controls: {
        cloudsEnabled: false,
        cloudQuality: "performance",
        cloudCoverage: 0.90,
        cirrusCoverage: 0.55,
        fogEnabled: true,
        froxelEnabled: false,
        fogQuality: "performance",
        fogDensity: 1.25,
        hazeTurbidity: 3.6,
        lightShaftsEnabled: false,
        precipitationEnabled: true,
        precipitationQuality: "balanced",
        precipitationType: "rain",
        precipitationIntensity: 0.78,
        dropletSize: 0.90,
        streakLength: 1.05,
        surfaceWeatherEnabled: true,
        lightningEnabled: true,
        lightningFrequency: 0.55,
        exposureHoldEnabled: true,
        windSpeed: 9.0,
        windDirectionDeg: 105
      },
      surface: { wetness: 0.94, puddleLevel: 0.80, snowAccumulation: 0 },
      overrides: {
        // 压低直射太阳至 6% 同时拉高天空亮度倍率至 15.5×：保持明亮阴雨天穹 IBL，彻底消除晴天直射硬影
        sunStrength: 0.06,
        skyLuminanceScale: 15.5,
        fog: {
          startDistance: 8,
          secondBaseHeight: 6.0,
          secondHeightFalloff: 0.12,
          secondDensity: 1.8,
          froxelMaxDistance: 135,
          shadows: false,
          localLighting: false,
          noiseStrength: 0.08,
          skyContribution: 0.90,
          g: 0.45
        },
        surface: { rippleIntensity: 0.88 }
      }
    });
    scene.physical_environment.setSkyIblScale(1.06);
    setSssr(true, 0.56, 0.48);
    setDefaultExposureIfNotOverridden(0.28, 6.0, 7.0);
    setStreet(0);
    applyPost("default", {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.06,
        tint: 0.0,
        power: [1.0, 1.0, 1.0],
        contrast: 1.06,
        vibrance: 0.98,
        saturation: 0.94
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.22,
        threshold: 1.75,
        knee: 0.80,
        radius: 0.62,
        maxLuminanceCap: 6.0,
        lensDirtIntensity: 0.0
      },
      lensFlare: { enabled: false },
      filmFinish: {
        rcasSharpness: 0.55,
        vignetteIntensity: 0.0,
        chromaticAberration: 0.0,
        filmGrainIntensity: 0.0,
        dithering: true
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.82,
        shadowContrast: 0.80,
        detailStrength: 1.12,
        spatialSigma: 1.5,
        rangeSigma: 1.25,
        minGainEv: -2.0,
        maxGainEv: 2.0
      }
    });
  } else if (mood === "rain-night") {
    // 4. 雨天晚上：巴黎电影级雷雨夜——顺滑无闪烁街灯体积光晕 + 清晰半透明暖金雨丝 + 雷暴闪电闪光与雷声 + 水洼 SSSR 倒影 + 温润复古彩灯
    applyWeather("storm", {
      syncTimeOfDay: false,
      timeOfDay: 21.8,
      sunOverride: { sunAzimuthDeg: 312, sunElevationDeg: -3.2 },
      controls: {
        cloudsEnabled: false,
        cloudQuality: "performance",
        cloudCoverage: 0.90,
        cirrusCoverage: 0.48,
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "performance",
        fogDensity: 1.72,
        lightShaftsEnabled: false,
        precipitationEnabled: true,
        precipitationQuality: "balanced",
        precipitationType: "rain",
        precipitationIntensity: 0.76,
        dropletSize: 0.88,
        streakLength: 1.02,
        surfaceWeatherEnabled: true,
        lightningEnabled: true,
        lightningFrequency: 0.85,
        exposureHoldEnabled: true,
        windSpeed: 9.5,
        windDirectionDeg: 108
      },
      surface: { wetness: 0.96, puddleLevel: 0.84, snowAccumulation: 0 },
      overrides: {
        sunStrength: 0.38,
        skyLuminanceScale: 0.68,
        fog: {
          startDistance: 4.5,
          secondBaseHeight: 5.5,
          secondHeightFalloff: 0.22,
          secondDensity: 2.5,
          froxelMaxDistance: 85,
          shadows: false,
          localLighting: true,
          noiseStrength: 0.15,
          noiseScale: 0.034,
          skyContribution: 0.05,
          g: 0.58
        },
        surface: { rippleIntensity: 0.90 }
      }
    });
    scene.physical_environment.setSkyIblScale(0.46);
    setSssr(true, 0.58, 0.50);
    setDefaultExposureIfNotOverridden(0.25, 5.5, 6.5);
    setStreet(1.85);
    applyPost("default", {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.05,
        tint: 0.0,
        power: [1.0, 1.0, 1.0],
        contrast: 1.06,
        vibrance: 1.04,
        saturation: 1.02
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.40,
        threshold: 1.35,
        knee: 0.80,
        radius: 0.78,
        maxLuminanceCap: 8.5,
        lensDirtIntensity: 0.0
      },
      lensFlare: { enabled: false },
      filmFinish: {
        rcasSharpness: 0.55,
        vignetteIntensity: 0.0,
        chromaticAberration: 0.0,
        filmGrainIntensity: 0.0,
        dithering: true
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.80,
        shadowContrast: 0.82,
        detailStrength: 1.12,
        spatialSigma: 1.5,
        rangeSigma: 1.25,
        minGainEv: -2.0,
        maxGainEv: 2.0
      }
    });
  } else if (mood === "snow-day") {
    // 5. 下雪白天：高角清冽冬日晴雪天光 + 52m 细腻 3D 飘雪 + 自然积雪与冰晶闪点 + 轻盈解析雪雾，关闭云与 SSSR
    applyWeather("snowfall", {
      syncTimeOfDay: false,
      timeOfDay: 11.5,
      sunOverride: { sunAzimuthDeg: 288, sunElevationDeg: 68.0 },
      controls: {
        cloudsEnabled: false,
        cloudQuality: "performance",
        cloudCoverage: 0.62,
        cirrusCoverage: 0.42,
        fogEnabled: true,
        froxelEnabled: false,
        fogQuality: "performance",
        fogDensity: 1.2,
        hazeTurbidity: 1.35,
        lightShaftsEnabled: false,
        precipitationEnabled: true,
        precipitationQuality: "balanced",
        precipitationType: "snow",
        precipitationIntensity: 0.68,
        dropletSize: 0.60,
        streakLength: 0.62,
        surfaceWeatherEnabled: true,
        lightningEnabled: false,
        windSpeed: 4.5,
        windDirectionDeg: 78
      },
      surface: { wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.56 },
      overrides: {
        sunStrength: 2.35,
        skyLuminanceScale: 1.95,
        fog: {
          startDistance: 8,
          secondBaseHeight: 5.5,
          secondHeightFalloff: 0.14,
          secondDensity: 1.1,
          froxelMaxDistance: 150,
          shadows: false,
          localLighting: false,
          noiseStrength: 0.08,
          skyContribution: 0.88,
          g: 0.52
        },
        surface: { snowSlopeThreshold: 0.58, sparkleIntensity: 0.92 }
      }
    });
    scene.physical_environment.setSkyIblScale(0.88);
    setSssr(false, 0.40, 0.33);
    setDefaultExposureIfNotOverridden(0.29, 6.3, 7.1);
    setStreet(0);
    applyPost("default", {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.03,
        tint: 0.0,
        power: [1.0, 1.0, 1.0],
        contrast: 1.02,
        vibrance: 1.0,
        saturation: 0.98
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.24,
        threshold: 2.2,
        knee: 0.84,
        radius: 0.6,
        maxLuminanceCap: 6.0,
        lensDirtIntensity: 0.0
      },
      lensFlare: { enabled: false },
      filmFinish: {
        rcasSharpness: 0.55,
        vignetteIntensity: 0.0,
        chromaticAberration: 0.0,
        filmGrainIntensity: 0.0,
        dithering: true
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.78,
        shadowContrast: 0.78,
        detailStrength: 1.12,
        spatialSigma: 1.5,
        rangeSigma: 1.25,
        minGainEv: -2.0,
        maxGainEv: 2.0
      }
    });
  } else {
    // 6. 下雪晚上：静谧冷蓝冬夜 + 顺滑无闪烁暖色街灯体积雪雾光晕 + 52m 飘雪与积雪 + 温润复古彩灯
    applyWeather("snowfall", {
      syncTimeOfDay: false,
      timeOfDay: 21.0,
      sunOverride: { sunAzimuthDeg: 300, sunElevationDeg: -2.9 },
      controls: {
        cloudsEnabled: false,
        cloudQuality: "performance",
        cloudCoverage: 0.52,
        cirrusCoverage: 0.36,
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "performance",
        fogDensity: 2.6,
        lightShaftsEnabled: false,
        precipitationEnabled: true,
        precipitationQuality: "balanced",
        precipitationType: "snow",
        precipitationIntensity: 0.66,
        dropletSize: 0.60,
        streakLength: 0.64,
        surfaceWeatherEnabled: true,
        lightningEnabled: false,
        windSpeed: 5.0,
        windDirectionDeg: 85
      },
      surface: { wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.58 },
      overrides: {
        sunStrength: 0.45,
        skyLuminanceScale: 0.85,
        fog: {
          startDistance: 4.5,
          secondBaseHeight: 5.5,
          secondHeightFalloff: 0.22,
          secondDensity: 2.2,
          froxelMaxDistance: 85,
          shadows: false,
          localLighting: true,
          noiseStrength: 0.14,
          noiseScale: 0.030,
          skyContribution: 0.07,
          g: 0.56
        },
        surface: { snowSlopeThreshold: 0.58, sparkleIntensity: 0.95 }
      }
    });
    scene.physical_environment.setSkyIblScale(0.58);
    setSssr(false, 0.40, 0.33);
    setDefaultExposureIfNotOverridden(0.26, 5.5, 6.5);
    setStreet(1.72);
    applyPost("default", {
      colorGrading: {
        toneMapping: "engine",
        exposureOffsetEv: 0.0,
        temperature: -0.05,
        tint: 0.0,
        power: [1.0, 1.0, 1.0],
        contrast: 1.04,
        vibrance: 1.03,
        saturation: 1.0
      },
      bloom: {
        enabled: true,
        mode: "scatter",
        intensity: 0.38,
        threshold: 1.35,
        knee: 0.78,
        radius: 0.76,
        maxLuminanceCap: 8.0,
        lensDirtIntensity: 0.0
      },
      lensFlare: { enabled: false },
      filmFinish: {
        rcasSharpness: 0.55,
        vignetteIntensity: 0.0,
        chromaticAberration: 0.0,
        filmGrainIntensity: 0.0,
        dithering: true
      },
      localExposure: {
        enabled: true,
        highlightContrast: 0.80,
        shadowContrast: 0.80,
        detailStrength: 1.12,
        spatialSigma: 1.5,
        rangeSigma: 1.25,
        minGainEv: -2.0,
        maxGainEv: 2.0
      }
    });
  }
  scene.contactShadows.enabled = true;
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
  ui.panel.invalidate();
}

ui.set("bistro-lighting", initialLightingMood);
ui.set("bistro-quality", initialQualityTier);
ui.set("street-light-mode", initialLightingMood === "day" || initialLightingMood === "rain-day" || initialLightingMood === "snow-day" ? "off" : "auto");
ui.set("street-light-intensity", 1.0);
ui.set("ssr", moodUsesSssr(initialLightingMood));

ui.onChange("bistro-lighting", () => {
  applyBistroLightingMood(ui.value("bistro-lighting") as BistroLightingMood);
});
ui.onChange("bistro-quality", () => {
  applyBistroQualityTier(ui.value("bistro-quality") as BistroQualityTier);
});
ui.onChange("street-light-mode", () => {
  const mode = ui.value("street-light-mode") as BistroStreetLightMode;
  if (mode === "on") {
    populateBistroLocalLights(0.75);
  } else if (mode === "off") {
    clearBistroLocalLights();
  } else if (scene.weather.snapshot().enabled) {
    syncBistroStreetLightsWithWeather();
  } else {
    populateBistroLocalLights(0.32);
  }
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
});
ui.onChange("street-light-intensity", () => {
  const scale = Number(ui.value("street-light-intensity"));
  bistroStreetLightUserScale = Number.isFinite(scale) ? Math.max(0, scale) : 1.0;
  const mode = (ui.value("street-light-mode") || "auto") as BistroStreetLightMode;
  if (mode === "off") {
    clearBistroLocalLights();
  } else if (bistroStreetLightBaseScale > 0) {
    populateBistroLocalLights(bistroStreetLightBaseScale);
  } else if (mode === "on") {
    populateBistroLocalLights(0.75);
  }
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
});

const initialPpPreset = query.get("ppPreset") as
  | "default"
  | "parisian-night"
  | "filmic-agx"
  | "golden-cinema"
  | "noir"
  | null;
if (
  initialPpPreset === "parisian-night" ||
  initialPpPreset === "filmic-agx" ||
  initialPpPreset === "golden-cinema" ||
  initialPpPreset === "noir"
) {
  activePostPresetId = initialPpPreset;
  scene.postProcess.applyPreset(initialPpPreset);
}
const queryToneMap = query.get("toneMapping");
if (
  queryToneMap === "engine" ||
  queryToneMap === "agx" ||
  queryToneMap === "agx-punchy" ||
  queryToneMap === "aces" ||
  queryToneMap === "neutral" ||
  queryToneMap === "reinhard"
) {
  scene.postProcess.set({ colorGrading: { toneMapping: queryToneMap } });
}
if (query.has("bloom")) {
  scene.postProcess.set({ bloom: { enabled: query.get("bloom") !== "0" } });
}
if (query.has("lensFlare")) {
  scene.postProcess.set({
    lensFlare: { enabled: query.get("lensFlare") === "1", glareIntensity: 0 }
  });
}
if (query.has("lensDirt")) {
  const dirt = Number(query.get("lensDirt"));
  if (Number.isFinite(dirt)) {
    scene.postProcess.set({ bloom: { lensDirtIntensity: dirt } });
  }
}
if (query.has("vignette")) {
  const vig = Number(query.get("vignette"));
  if (Number.isFinite(vig)) {
    scene.postProcess.set({ filmFinish: { vignetteIntensity: vig } });
  }
}
if (query.has("ca")) {
  const ca = Number(query.get("ca"));
  if (Number.isFinite(ca)) {
    scene.postProcess.set({ filmFinish: { chromaticAberration: ca } });
  }
}
if (query.has("grain")) {
  const grain = Number(query.get("grain"));
  if (Number.isFinite(grain)) {
    scene.postProcess.set({ filmFinish: { filmGrainIntensity: grain } });
  }
}
if (query.has("dither")) {
  scene.postProcess.set({ filmFinish: { dithering: query.get("dither") !== "0" } });
}
if (query.has("contactShadows")) {
  scene.contactShadows.enabled = query.get("contactShadows") === "1";
}
if (query.has("localExposure")) {
  scene.postProcess.set({
    localExposure: { enabled: query.get("localExposure") === "1" }
  });
}
if (query.has("leHighlight")) {
  const v = Number(query.get("leHighlight"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ localExposure: { highlightContrast: v } });
  }
}
if (query.has("leShadow")) {
  const v = Number(query.get("leShadow"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ localExposure: { shadowContrast: v } });
  }
}
if (query.has("leClarity")) {
  const v = Number(query.get("leClarity"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ localExposure: { detailStrength: v } });
  }
}
if (query.has("dof")) {
  scene.postProcess.set({
    depthOfField: { enabled: query.get("dof") === "1" }
  });
}
if (query.has("dofFocus")) {
  const v = Number(query.get("dofFocus"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ depthOfField: { focusDistanceM: v } });
  }
}
if (query.has("dofFStop")) {
  const v = Number(query.get("dofFStop"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ depthOfField: { apertureFStop: v } });
  }
}
if (query.has("dofFocal")) {
  const v = Number(query.get("dofFocal"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ depthOfField: { focalLengthMm: v } });
  }
}
if (query.has("dofBlades")) {
  const v = Number(query.get("dofBlades"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ depthOfField: { bladeCount: v } });
  }
}
if (query.has("dofRadius")) {
  const v = Number(query.get("dofRadius"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ depthOfField: { maxBokehRadiusPx: v } });
  }
}
if (query.has("motionBlur")) {
  scene.postProcess.set({
    motionBlur: { enabled: query.get("motionBlur") === "1" }
  });
}
if (query.has("shutter")) {
  const v = Number(query.get("shutter"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ motionBlur: { shutterAngleRatio: v } });
  }
}
if (query.has("mbRadius")) {
  const v = Number(query.get("mbRadius"));
  if (Number.isFinite(v)) {
    scene.postProcess.set({ motionBlur: { maxBlurRadiusPx: v } });
  }
}

let thunderAudioCtx: AudioContext | null = null;
const pendingThunderTimers = new Set<number>();

function clearPendingThunder(): void {
  for (const id of pendingThunderTimers) {
    window.clearTimeout(id);
  }
  pendingThunderTimers.clear();
}

function playProceduralThunder(isGroundBolt: boolean, distanceMeters: number, peakIntensity: number): void {
  const ctx = thunderAudioCtx;
  if (!ctx || ctx.state !== "running") return;
  try {
    const duration = isGroundBolt ? 3.8 : 2.9;
    const sampleRate = ctx.sampleRate;
    const frames = Math.max(1, Math.floor(sampleRate * duration));
    const buffer = ctx.createBuffer(1, frames, sampleRate);
    const data = buffer.getChannelData(0);
    // Synthesize low-frequency rolling thunder rumble (filtered brown noise + secondary rolling surges)
    let brown = 0;
    for (let i = 0; i < frames; i++) {
      const t = i / sampleRate;
      const white = Math.random() * 2 - 1;
      brown = (brown + 0.04 * white) / 1.04;
      const attack = Math.min(1, t / (isGroundBolt ? 0.045 : 0.22));
      const decay = Math.exp(-t / (isGroundBolt ? 1.35 : 1.05));
      const roll = 0.72 + 0.28 * Math.sin(t * 7.5) * Math.cos(t * 3.1);
      const crack = isGroundBolt && t < 0.22 ? white * 0.35 * Math.exp(-t * 18) : 0;
      data[i] = (brown * 3.4 * roll + crack) * attack * decay;
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    const startFreq = isGroundBolt ? 520 : 240;
    filter.frequency.setValueAtTime(startFreq, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(54, ctx.currentTime + duration * 0.92);
    const gain = ctx.createGain();
    const distGain = 1 / (1 + distanceMeters / 2200);
    const level = Math.min(0.42, (isGroundBolt ? 0.34 : 0.22) * distGain * Math.min(1.4, peakIntensity));
    gain.gain.setValueAtTime(level, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0005, ctx.currentTime + duration);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start();
  } catch {
    // Ignore blocked/unsupported WebAudio environments
  }
}

function initBistroThunderAudio(): void {
  const unlock = () => {
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      if (!thunderAudioCtx) {
        thunderAudioCtx = new Ctor();
      }
      if (thunderAudioCtx.state === "suspended") {
        void thunderAudioCtx.resume().catch(() => {});
      }
    } catch {
      // Ignore if AudioContext cannot be created
    }
  };
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock, { passive: true });
  scene.weather.onLightning((ev) => {
    const snap = scene.weather.snapshot();
    if (!snap.enabled || !snap.controls.lightningEnabled || closing) return;
    const delayMs = Math.round(Math.max(120, Math.min(ev.thunderDelaySeconds * 420, 1800)));
    const timer = window.setTimeout(() => {
      pendingThunderTimers.delete(timer);
      const cur = scene.weather.snapshot();
      if (!cur.enabled || !cur.controls.lightningEnabled || closing) return;
      playProceduralThunder(ev.type === "cloud-to-ground", ev.distanceMeters, ev.peakIntensity);
    }, delayMs);
    pendingThunderTimers.add(timer);
  });
}

initBistroThunderAudio();

window.addEventListener("pagehide", () => {
  clearPendingThunder();
  void thunderAudioCtx?.close().catch(() => {});
  void release().catch(failCleanup);
});
void start().catch(fail);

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
  const timing = percentile(cpu[profiled ? "profiled" : "normal"]);
  ui.text("quick-cpu", timing ? timing.p50.toFixed(2) + " ms" : "--");
}
