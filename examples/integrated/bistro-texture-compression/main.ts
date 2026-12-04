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
  type ModelAsset,
  type ModelInstance,
  FirstPersonControls,
  PerspectiveCamera,
  PointLight,
  SpotLight,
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
import { VSM_DEMO_PRESET, setupVsmControls } from "../../shared/vsm-controls.ts";
import { setupAoControls } from "../../shared/ao-controls.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { demoExposureFromQuery, setupExposureControls } from "../../shared/auto-exposure.ts";
import { SUN_CALENDAR_YEAR } from "../../shared/sun-calendar.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: new URLSearchParams(location.search).get("mode") === "raw" ? "raw" : "cooked",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

const MiB = 1024 ** 2;
const query = new URLSearchParams(location.search);
/** Scheme S GI (performance) on by default, as in Sponza; `?gi=0` turns it off
 * (the validation labs pass it so their GI-off baselines stay comparable),
 * `?gi=quality` selects the comparison profile. */
const initialGi = globalIlluminationSettings(
  query.get("gi") === "0"
    ? { enabled: false }
    : { enabled: true, profile: query.get("gi") === "quality" ? "quality" : "performance" }
);
/** Default 0.75 internal scale with FSR3 + jitter, as in Sponza; `?renderScale=1`
 * starts native with TAA. */
const BISTRO_DEFAULT_RENDER_SCALE = 0.75;
const RENDER_SCALE = ((): number => {
  const value = query.get("renderScale");
  if (value === null) return BISTRO_DEFAULT_RENDER_SCALE;
  const scale = Number(value);
  if (!(scale > 0 && scale <= 1)) throw new RangeError("renderScale must be in (0, 1]");
  return scale;
})();
const fixture = query.get("fixture") === "1";
const cookedMode = query.get("mode") !== "raw";
const requestedGeometryMiB = Number(query.get("geometryMiB") ?? (fixture ? 128 : 1536));
const geometryCapacityBytes =
  Number.isSafeInteger(requestedGeometryMiB) && requestedGeometryMiB >= 128 && requestedGeometryMiB <= 2048
    ? requestedGeometryMiB * MiB
    : (fixture ? 128 : 1536) * MiB;
// Eye adaptation by default (shared Sponza tuning, not re-measured for Bistro);
// ?performanceCapture / ?fixedExposure keep the fixed exposure, ?exposure= overrides.
const exposureConfig = demoExposureFromQuery(query);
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
        autoExposure,
        fixedExposure,
        settings: exposureSettings,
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
  const committedJitter =
    jitterEvidence && "committed" in jitterEvidence ? jitterEvidence.committed : jitterEvidence?.lastJitter;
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
  ui.text("mode-name", cookedMode ? "Cooked" : "Raw");
  const alternateMode = new URL(location.href);
  alternateMode.searchParams.set("mode", cookedMode ? "raw" : "cooked");
  ui.link(cookedMode ? "Switch to Raw" : "Switch to Cooked", alternateMode.href);
  ui.text("mode-switch", cookedMode ? "Raw" : "Cooked");
  ui.text(
    "importer-note",
    cookedMode
      ? "glTF material importer: KHR_materials_specular factors/maps supported."
      : "WebCook importer: KHR_materials_specular maps are not currently consumed."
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
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: AO_DEMO_PRESET,
    screenSpaceReflections: SSSR_KITCHEN_PRESET,
    autoExposure,
    fixedExposure,
    exposure: exposureSettings,
    globalIllumination: initialGi,
    renderScale: RENDER_SCALE
  });
  await loader.initialize(renderer, { context });
  if (closing) return;
  renderer.setVsmSettings(VSM_DEMO_PRESET);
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
      undefined,
      (value) => {
        framing = value;
        applyTavernFrontView(value);
      },
      camera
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
    singleDirectorPreset: true,
    postProcess: {
      onPostProcessChange: () => {
        syncQuickDirectorUi();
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
        syncQuickDirectorUi();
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
        syncQuickDirectorUi();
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
  // Keep ONLY the top "场景 -> 导演台" open on startup so the entire panel stays crisp & clean
  for (const dir of ["光照与环境", "渲染效果", "后处理与摄影机", "画面输出", "相机", "几何与可见性", "诊断与资源"] as const) {
    ui.panel.directory(dir).expanded = false;
  }
  ui.panel.directory("场景").expanded = true;
  const directorFolder = ui.panel.group("场景", "导演台", true);
  directorFolder.expanded = true;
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
  // Iconic Bistro Hero Corner Angle: full left streetlamp & bakery, blue Vespa clear of bollards, Le Petit Coin corner & receding right alley
  camera.fovDegrees = 50;
  ui.set("fov", "50");
  ui.text("fov-value", "50 deg");
  camera.position.set(-20.4, 2.75, -4.6);
  camera.lookAt({ x: -5.5, y: 3.65, z: 2.2 });
  controls?.setOrientation();
  controls?.saveState();
  camera.update();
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
  controls.setOrientation();
  controls.saveState();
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
  },
  AO_DEMO_PRESET
);
const sssrControls = setupSssrControls(ui, () => renderer, resetFrameSamples, SSSR_KITCHEN_PRESET);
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
type BistroLightingMood =
  | "golden-afternoon"
  | "twilight-magic"
  | "wet-night"
  | "storm-cinema"
  | "winter-snow";

type BistroViewpointId = "front" | "vespa-close" | "puddle-low" | "alley-depth";
type BistroQualityTier = "ultra" | "balanced";
type BistroStreetLightMode = "auto" | "on" | "off";

let postProcessPanelCtrl: PostProcessPanelController | undefined;
let weatherPanelCtrl: WeatherPanelController | undefined;
let bistroStreetLightScale = 0;
let activePostPresetId: "default" | "parisian-night" | "filmic-agx" | "golden-cinema" | "noir" = "filmic-agx";
let syncingQuickUi = false;

const initialLightingMood: BistroLightingMood = (() => {
  const raw = query.get("mood") ?? query.get("lighting");
  if (raw === "golden-afternoon" || raw === "day" || raw === "partly-cloudy") return "golden-afternoon";
  if (raw === "twilight-magic" || raw === "dusk") return "twilight-magic";
  if (raw === "wet-night" || raw === "night" || raw === "rainy-night") return "wet-night";
  if (raw === "storm-cinema" || raw === "storm-night") return "storm-cinema";
  if (raw === "winter-snow" || raw === "snowy-night") return "winter-snow";
  return "golden-afternoon";
})();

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
  return "soft-pcss";
})();

const bistroLocalLights: (PointLight | SpotLight)[] = [];

function clearBistroLocalLights(): void {
  for (const light of bistroLocalLights) {
    scene.remove(light);
  }
  bistroLocalLights.length = 0;
  bistroStreetLightScale = 0;
}

/**
 * 8 real shadow-casting PCSS local lights aligned directly to the glowing Parisian streetlamps,
 * awning globes & blue Vespa corner visible in the Bistro Hero Corner View!
 */
function populateBistroLocalLights(intensityScale: number): void {
  if (Math.abs(bistroStreetLightScale - intensityScale) < 1e-3 && (intensityScale <= 0 || bistroLocalLights.length > 0)) {
    return;
  }
  clearBistroLocalLights();
  if (intensityScale <= 0) {
    return;
  }
  bistroStreetLightScale = intensityScale;
  const pointSpecs: readonly {
    pos: readonly [number, number, number];
    rgb: readonly [number, number, number];
    intensity: number;
    distance: number;
    radius: number;
  }[] = [
    // 1. Left tall Parisian cast-iron streetlamp lantern glass
    { pos: [-12.3, 5.25, -5.5], rgb: [1.0, 0.74, 0.36], intensity: 46, distance: 25, radius: 0.14 },
    // 2. Right archway corner Parisian cast-iron streetlamp lantern glass
    { pos: [-8.2, 4.95, 5.1], rgb: [1.0, 0.72, 0.34], intensity: 46, distance: 25, radius: 0.14 },
    // 3. Left awning warm globe #1
    { pos: [-8.9, 2.85, -3.8], rgb: [1.0, 0.65, 0.28], intensity: 18, distance: 15, radius: 0.11 },
    // 4. Left awning warm globe #2
    { pos: [-10.0, 2.85, -6.8], rgb: [1.0, 0.65, 0.28], intensity: 16, distance: 14, radius: 0.11 },
    // 5. Right awning warm globe #1
    { pos: [-6.6, 2.85, 2.6], rgb: [1.0, 0.65, 0.28], intensity: 18, distance: 15, radius: 0.11 },
    // 6. Right awning warm globe #2
    { pos: [-4.9, 2.85, 5.1], rgb: [1.0, 0.66, 0.30], intensity: 18, distance: 15, radius: 0.11 },
    // 7. Right boulevard streetlamp lantern glass framing the receding Parisian lane
    { pos: [-10.6, 5.05, 8.2], rgb: [1.0, 0.70, 0.34], intensity: 40, distance: 24, radius: 0.13 }
  ];
  for (const spec of pointSpecs) {
    const light = new PointLight();
    light.position.set(spec.pos[0], spec.pos[1], spec.pos[2]);
    light.color.setRGB(spec.rgb[0], spec.rgb[1], spec.rgb[2]);
    light.intensity = spec.intensity * intensityScale;
    light.distance = spec.distance;
    light.radius = spec.radius;
    light.near_clip_distance = 0.08;
    light.casts_shadow = true;
    light.updateMatrices();
    light.notifyChanged();
    scene.add(light);
    bistroLocalLights.push(light);
  }
  // 8. Corner doorway canopy warm wash casting crisp PCSS shadow from the iconic blue Vespa
  const vespaSpot = new SpotLight();
  vespaSpot.position.set(-8.6, 3.15, 0.65);
  vespaSpot.lookAt({ x: -10.3, y: 0.45, z: 1.05 });
  vespaSpot.color.setRGB(1.0, 0.78, 0.48);
  vespaSpot.intensity = 40 * intensityScale;
  vespaSpot.distance = 15;
  vespaSpot.angle = 0.85;
  vespaSpot.penumbra = 0.45;
  vespaSpot.radius = 0.12;
  vespaSpot.near_clip_distance = 0.08;
  vespaSpot.casts_shadow = true;
  vespaSpot.updateMatrices();
  vespaSpot.notifyChanged();
  scene.add(vespaSpot);
  bistroLocalLights.push(vespaSpot);
}

function applyBistroLocalVsmControls(): void {
  if (!renderer) {
    return;
  }
  const enabled = ui.flag("local-shadows");
  const filterMode = ui.value("local-shadow-filter") as "point" | "stable-pcf" | "soft-pcss";
  const normalBias = Number(ui.value("local-shadow-bias"));
  renderer.setVsmSettings({
    localShadowsEnabled: enabled,
    localShadowFilterMode: filterMode,
    localShadowNormalBias: Number.isFinite(normalBias) ? normalBias : 1.35
  });
}

function applyBistroQualityTier(tier: BistroQualityTier): void {
  ui.set("bistro-quality", tier);
  if (!renderer) {
    return;
  }
  const isUltra = tier === "ultra";
  const allowGi = query.get("gi") !== "0";
  const scale = query.has("renderScale") ? RENDER_SCALE : isUltra ? 1.0 : 0.75;
  renderer.fsr3_enabled = scale < 1;
  renderer.temporal_jitter_enabled = scale < 1;
  renderer.setResolutionScale(scale);
  renderer.setVsmSettings({
    filterMode: "soft-pcss",
    lightSize: 2.2,
    depthBiasTexels: 2.2,
    angularBiasTexels: 0.45,
    dirtyPageBudget: isUltra ? 128 : 64
  });
  renderer.setAmbientOcclusionSettings({
    enabled: true,
    mode: "directional",
    radiusMeters: 0.75,
    strength: 1.0,
    finalValuePower: 1.45
  });
  renderer.setScreenSpaceReflectionsSettings({
    enabled: true,
    reflectionResolution: isUltra ? "full-rate" : "low-rate",
    maxRoughness: 0.65,
    roughnessFadeEnd: 0.58,
    strength: 1.0,
    thicknessMeters: 0.25,
    temporalStability: 0.78
  });
  renderer.setGlobalIlluminationSettings({
    enabled: allowGi,
    profile: isUltra ? "quality" : "performance",
    contactOcclusion: 0.65
  });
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

function syncQuickDirectorUi(): void {
  if (syncingQuickUi) return;
  syncingQuickUi = true;
  try {
    const wSnap = scene.weather.snapshot();
    const pp = scene.postProcess.snapshot;
    ui.edit("quick-time", Number(wSnap.astronomy.timeOfDay.toFixed(2)));
    ui.edit("quick-daycycle", weatherPanelCtrl?.isDayCycle() ?? false);
    ui.edit("quick-clouds", wSnap.enabled && wSnap.controls.cloudsEnabled);
    ui.edit("quick-volumetric-fog", wSnap.enabled && wSnap.controls.fogEnabled && wSnap.controls.froxelEnabled);
    ui.edit("quick-wetness", wSnap.enabled && wSnap.controls.surfaceWeatherEnabled && wSnap.surface.wetness > 0.08);
    ui.edit("quick-dof", pp.depthOfField.enabled);
  } finally {
    syncingQuickUi = false;
  }
}

function applyBistroViewpoint(viewId: BistroViewpointId): void {
  ui.set("bistro-viewpoint", viewId);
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
  camera.position.set(p.pos[0], p.pos[1], p.pos[2]);
  camera.lookAt({ x: p.target[0], y: p.target[1], z: p.target[2] });
  camera.update();
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
}

function applyBistroLightingMood(mood: BistroLightingMood): void {
  ui.set("bistro-lighting", mood);
  const streetMode = (ui.value("street-light-mode") || "auto") as BistroStreetLightMode;
  const setStreet = (scale: number) => {
    if (streetMode === "off") clearBistroLocalLights();
    else if (streetMode === "on") populateBistroLocalLights(Math.max(scale, 0.65));
    else populateBistroLocalLights(scale);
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

  if (mood === "golden-afternoon") {
    // 1. ✨ 黄金斜阳 · 巴黎午后：从开阔路口斜切入 Vespa、拐角红遮阳篷与石板路的暖金阳光 + 6:1 电影光比 + 动态体积云与空气光束
    applyWeather("partlyCloudy", {
      syncTimeOfDay: false,
      timeOfDay: 16.5,
      sunOverride: { sunAzimuthDeg: 312, sunElevationDeg: 28.0 },
      controls: {
        cloudsEnabled: true,
        cloudQuality: "balanced",
        cloudCoverage: 0.44,
        cirrusCoverage: 0.34,
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "balanced",
        lightShaftsEnabled: true,
        precipitationEnabled: false,
        surfaceWeatherEnabled: true,
        lightningEnabled: false,
        windSpeed: 6.5,
        windDirectionDeg: 48
      },
      surface: { wetness: 0.28, puddleLevel: 0.14, snowAccumulation: 0 },
      overrides: {
        sunStrength: 3.8,
        skyLuminanceScale: 1.0,
        fog: {
          froxelMaxDistance: 140,
          shadows: true,
          localLighting: true,
          noiseStrength: 0.14
        }
      }
    });
    scene.physical_environment.setSkyIblScale(0.55);
    setStreet(0.32);
    applyPost("filmic-agx", {
      colorGrading: { toneMapping: "agx-punchy", temperature: 0.09, contrast: 1.09, vibrance: 1.14, saturation: 1.05 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.09, threshold: 1.1, lensDirtIntensity: 0.18 },
      lensFlare: { enabled: false },
      filmFinish: { vignetteIntensity: 0.20, chromaticAberration: 0.035, filmGrainIntensity: 0.022, dithering: true },
      localExposure: { enabled: true, highlightContrast: 0.82, shadowContrast: 0.90, detailStrength: 1.24 }
    });
  } else if (mood === "twilight-magic") {
    // 2. 🌆 蓝调时刻 · 华灯初上：低角度琥珀余晖 + 深蓝冷调天空 + 8 盏街灯/吊灯 PCSS 全亮 + 微潮路面 SSSR 暖灯倒影
    applyWeather("goldenDusk", {
      syncTimeOfDay: false,
      timeOfDay: 17.85,
      sunOverride: { sunAzimuthDeg: 316, sunElevationDeg: 11.5 },
      controls: {
        cloudsEnabled: true,
        cloudQuality: "balanced",
        cloudCoverage: 0.50,
        cirrusCoverage: 0.42,
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "balanced",
        lightShaftsEnabled: true,
        precipitationEnabled: false,
        surfaceWeatherEnabled: true,
        lightningEnabled: false,
        windSpeed: 5.2,
        windDirectionDeg: 55
      },
      surface: { wetness: 0.50, puddleLevel: 0.30, snowAccumulation: 0 },
      overrides: {
        sunStrength: 2.8,
        skyLuminanceScale: 0.65,
        fog: {
          froxelMaxDistance: 120,
          shadows: true,
          localLighting: true,
          noiseStrength: 0.18
        }
      }
    });
    scene.physical_environment.setSkyIblScale(0.48);
    setStreet(1.08);
    applyPost("golden-cinema", {
      colorGrading: { toneMapping: "agx-punchy", temperature: 0.05, contrast: 1.10, vibrance: 1.12 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.14, threshold: 0.9, lensDirtIntensity: 0.26 },
      lensFlare: { enabled: true, ghostIntensity: 0.24, haloIntensity: 0.18, glareIntensity: 0 },
      filmFinish: { vignetteIntensity: 0.25, chromaticAberration: 0.055, filmGrainIntensity: 0.032, dithering: true },
      localExposure: { enabled: true, highlightContrast: 0.78, shadowContrast: 0.88, detailStrength: 1.22 }
    });
  } else if (mood === "wet-night") {
    // 3. 🌧️ 雨夜巴黎 · 光追级镜面街景：深蓝墨夜 + 3D 细雨 + 镜面水洼动态涟漪 + SSSR 实时倒映 Vespa 与暖琥珀街灯
    applyWeather("lightRain", {
      syncTimeOfDay: false,
      timeOfDay: 20.5,
      sunOverride: null,
      controls: {
        cloudsEnabled: true,
        cloudQuality: "balanced",
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "balanced",
        lightShaftsEnabled: false,
        precipitationEnabled: true,
        precipitationQuality: "balanced",
        precipitationType: "rain",
        precipitationIntensity: 0.45,
        surfaceWeatherEnabled: true,
        lightningEnabled: false,
        windSpeed: 7.5,
        windDirectionDeg: 40
      },
      surface: { wetness: 0.94, puddleLevel: 0.76, snowAccumulation: 0 },
      overrides: {
        skyLuminanceScale: 0.38,
        fog: {
          froxelMaxDistance: 105,
          shadows: true,
          localLighting: true,
          noiseStrength: 0.22
        },
        surface: { rippleIntensity: 0.82 }
      }
    });
    scene.physical_environment.setSkyIblScale(0.36);
    setStreet(1.45);
    applyPost("parisian-night", {
      colorGrading: { toneMapping: "agx-punchy", contrast: 1.10, vibrance: 1.12 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.16, threshold: 0.85, lensDirtIntensity: 0.30 },
      lensFlare: { enabled: true, ghostIntensity: 0.22, haloIntensity: 0.18, glareIntensity: 0 },
      filmFinish: { vignetteIntensity: 0.28, chromaticAberration: 0.075, filmGrainIntensity: 0.038, dithering: true },
      localExposure: { enabled: true, highlightContrast: 0.76, shadowContrast: 0.86, detailStrength: 1.25 }
    });
  } else if (mood === "storm-cinema") {
    // 4. ⛈️ 雷暴夜街 · 电影大片：强风倾盆 3D 暴雨 + 雷暴闪电（A7 防黑屏）+ 满街镜面水洼强涟漪
    applyWeather("storm", {
      syncTimeOfDay: false,
      timeOfDay: 21.0,
      sunOverride: null,
      controls: {
        cloudsEnabled: true,
        cloudQuality: "balanced",
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "balanced",
        lightShaftsEnabled: false,
        precipitationEnabled: true,
        precipitationQuality: "quality",
        precipitationType: "rain",
        precipitationIntensity: 0.90,
        surfaceWeatherEnabled: true,
        lightningEnabled: true,
        exposureHoldEnabled: true,
        windSpeed: 15.0,
        windDirectionDeg: 35
      },
      surface: { wetness: 1.0, puddleLevel: 0.90, snowAccumulation: 0 },
      overrides: {
        skyLuminanceScale: 0.28,
        fog: {
          froxelMaxDistance: 95,
          shadows: true,
          localLighting: true,
          noiseStrength: 0.30
        },
        surface: { rippleIntensity: 0.96 }
      }
    });
    scene.physical_environment.setSkyIblScale(0.28);
    setStreet(1.55);
    applyPost("parisian-night", {
      colorGrading: { toneMapping: "agx-punchy", temperature: -0.04, contrast: 1.14, vibrance: 1.08 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.17, threshold: 0.85, lensDirtIntensity: 0.35 },
      lensFlare: { enabled: true, ghostIntensity: 0.20, haloIntensity: 0.16, glareIntensity: 0 },
      filmFinish: { vignetteIntensity: 0.32, chromaticAberration: 0.085, filmGrainIntensity: 0.045, dithering: true },
      localExposure: { enabled: true, highlightContrast: 0.74, shadowContrast: 0.85, detailStrength: 1.26 }
    });
  } else {
    // 5. ❄️ 冬夜初雪 · 温暖酒馆：静谧 3D 飘雪 + 坡度积雪冰晶闪点 + 冰蓝雪夜与暖橘酒馆灯火极致对比
    applyWeather("snowfall", {
      syncTimeOfDay: false,
      timeOfDay: 20.2,
      sunOverride: null,
      controls: {
        cloudsEnabled: true,
        cloudQuality: "balanced",
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "balanced",
        lightShaftsEnabled: false,
        precipitationEnabled: true,
        precipitationQuality: "balanced",
        precipitationType: "snow",
        precipitationIntensity: 0.68,
        surfaceWeatherEnabled: true,
        lightningEnabled: false,
        windSpeed: 4.5,
        windDirectionDeg: 62
      },
      surface: { wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.72 },
      overrides: {
        skyLuminanceScale: 0.52,
        fog: {
          froxelMaxDistance: 115,
          shadows: true,
          localLighting: true,
          noiseStrength: 0.20
        },
        surface: { snowSlopeThreshold: 0.58, sparkleIntensity: 0.90 }
      }
    });
    scene.physical_environment.setSkyIblScale(0.45);
    setStreet(1.38);
    applyPost("filmic-agx", {
      colorGrading: { toneMapping: "agx-punchy", temperature: -0.07, contrast: 1.08, vibrance: 1.12 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.15, threshold: 0.88, lensDirtIntensity: 0.24 },
      lensFlare: { enabled: true, ghostIntensity: 0.16, haloIntensity: 0.15, glareIntensity: 0 },
      filmFinish: { vignetteIntensity: 0.24, chromaticAberration: 0.05, filmGrainIntensity: 0.028, dithering: true },
      localExposure: { enabled: true, highlightContrast: 0.78, shadowContrast: 0.88, detailStrength: 1.20 }
    });
  }
  scene.contactShadows.enabled = true;
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
  syncQuickDirectorUi();
  ui.panel.invalidate();
}

ui.set("bistro-lighting", initialLightingMood);
ui.set("bistro-viewpoint", "front");
ui.set("bistro-quality", initialQualityTier);
ui.set("street-light-mode", "auto");
ui.set("local-shadows", initialLocalShadows);
ui.set("local-shadow-filter", initialLocalFilter);
ui.set("local-shadow-bias", "1.35");

ui.onChange("bistro-lighting", () => {
  applyBistroLightingMood(ui.value("bistro-lighting") as BistroLightingMood);
});
ui.onChange("bistro-viewpoint", () => {
  applyBistroViewpoint(ui.value("bistro-viewpoint") as BistroViewpointId);
});
ui.onChange("bistro-quality", () => {
  applyBistroQualityTier(ui.value("bistro-quality") as BistroQualityTier);
});
ui.onChange("quick-time", () => {
  if (syncingQuickUi) return;
  const h = Number(ui.value("quick-time"));
  if (Number.isFinite(h)) {
    weatherPanelCtrl?.setTimeOfDay(h);
  }
});
ui.onChange("quick-daycycle", () => {
  if (syncingQuickUi) return;
  weatherPanelCtrl?.setDayCycle(ui.flag("quick-daycycle"));
});
ui.onChange("quick-clouds", () => {
  if (syncingQuickUi) return;
  if (!scene.weather.snapshot().enabled) {
    scene.weather.enable(scene.weather.snapshot().preset, { syncTimeOfDay: false });
  }
  scene.weather.configure({ cloudsEnabled: ui.flag("quick-clouds") });
  renderer?.invalidateTemporalHistory();
});
ui.onChange("quick-volumetric-fog", () => {
  if (syncingQuickUi) return;
  const on = ui.flag("quick-volumetric-fog");
  if (!scene.weather.snapshot().enabled && on) {
    scene.weather.enable(scene.weather.snapshot().preset, { syncTimeOfDay: false });
  }
  scene.weather.configure({ fogEnabled: on, froxelEnabled: on });
  renderer?.invalidateTemporalHistory();
});
ui.onChange("quick-wetness", () => {
  if (syncingQuickUi) return;
  const on = ui.flag("quick-wetness");
  if (!scene.weather.snapshot().enabled && on) {
    scene.weather.enable(scene.weather.snapshot().preset, { syncTimeOfDay: false });
  }
  scene.weather.configure({ surfaceWeatherEnabled: on });
  scene.weather.setInertiaState(on ? { wetness: 0.72, puddleLevel: 0.45 } : { wetness: 0, puddleLevel: 0 });
  renderer?.invalidateTemporalHistory();
});
ui.onChange("quick-dof", () => {
  if (syncingQuickUi) return;
  const on = ui.flag("quick-dof");
  scene.postProcess.set({
    depthOfField: {
      enabled: on,
      focusDistanceM: 10.2,
      apertureFStop: 2.0,
      focalLengthMm: 50,
      maxBokehRadiusPx: 18,
      bladeCount: 7
    }
  });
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
ui.onChange("local-shadows", () => {
  applyBistroLocalVsmControls();
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
});
ui.onChange("local-shadow-filter", () => {
  applyBistroLocalVsmControls();
  resetFrameSamples();
});
ui.onChange("local-shadow-bias", () => {
  applyBistroLocalVsmControls();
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

window.addEventListener("pagehide", () => {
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
