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
  loadOprcScene,
  type OprcLoadedScene,
  FirstPersonControls,
  PerspectiveCamera,
  PointLight,
  Renderer,
  type RenderDebugViewName,
  type ExposureDiagnostics,
  type WeatherPresetId,
  Scene
} from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { materialTextureLeaves } from "../../../engine/src/assets/PcMaterialTextures.ts";
import { TransparencyMode } from "../../../engine/src/material/enums.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";

import { VSM_DEMO_PRESET, setupVsmControls } from "../../shared/vsm-controls.ts";
import { setupAoControls } from "../../shared/ao-controls.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { DEMO_AUTO_EXPOSURE, demoExposureFromQuery, setupExposureControls } from "../../shared/auto-exposure.ts";
import { SUN_CALENDAR_YEAR } from "../../shared/sun-calendar.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "procedural",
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
const oprcMaxNonVectorDim: 512 | 1024 = query.get("oprcRes") === "1024" ? 1024 : 512;
const rawEmissive = query.get("rawEmissive") === "1";
const requestedGeometryMiB = Number(query.get("geometryMiB") ?? 1536);
const geometryCapacityBytes =
  Number.isSafeInteger(requestedGeometryMiB) && requestedGeometryMiB >= 128 && requestedGeometryMiB <= 2048
    ? requestedGeometryMiB * MiB
    : 1536 * MiB;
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
const oprcUrl =
  query.get("oprcUrl") ?? "/assets/local-bistro-oprc/bistro_full_scene_10m_master.oprc.pak";
const scope = [
  ["Archive Format", "OEG-PROC (.oprc.pak · 8.48 MiB)"],
  ["Geometry Pipeline", "DIRECT-VG V5 SoA4 (ZERO QEM)"],
  ["Virtual Texture", "FUSED OPRC PROCEDURAL BC7/BC5"],
  ["Intermediate RGBA8", "0 B (IN-REGISTER TRANSCODE)"],
  ["Texture Page Table", "3-PLANE SHARED GROUP"],
  ["GPU Texture Feedback", "DELAYED / BOUNDED"],
  ["Mip/Page Eviction", "SYNCHRONIZED 3-PLANE LRU"],
  ["MASK Foliage Coverage", "EXACT-R R8 PYRAMID"],
  ["BC5 Normal", "GPU XY / IMPLICIT COTANGENT"],
  ["M3 GI Compatibility", "SCALAR-FACTORIZED SURFACE SUMMARY"],
  ["Neural Weights", "0 B (ZERO PYTORCH / ONNX)"],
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
let oprcLoaded: OprcLoadedScene | undefined;
let loaded = false;
let loading: Promise<unknown> | undefined;
let controls: FirstPersonControls | undefined;
let framing: { center: [number, number, number]; radius: number } | undefined;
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
    oprcMaxNonVectorDimension: oprcMaxNonVectorDim,
    oprcRawEmissive: rawEmissive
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
  const stats = oprcLoaded?.stats ?? null;
  return {
    schema: "bistro-oprc-extreme-demo-v1",
    mode: "OPRC-Extreme-8.48MiB",
    sourceUrl: oprcUrl,
    baseline: "RTX 2060 8GB / Windows / Chrome WebGPU",
    adapter: renderer?.adapter_info ?? null,
    browser: navigator.userAgent,
    driverActualVram: "UNKNOWN",
    phase,
    failure,
    elapsedMs: performance.now() - started,
    phases,
    asset: {
      bytes: sourceBytes,
      triangles: stats?.sourceTriangleCount ?? null,
      primitives: stats?.submeshCount ?? null,
      meshes: stats?.meshCount ?? null,
      instances: stats?.instanceCount ?? null,
      meshlets: stats?.meshletCount ?? null,
      geometryPages: stats?.pageCount ?? null,
      materials: oprcLoaded?.materials.length ?? null,
      materialPackets: stats?.containerMaterialPackets ?? null,
      uniqueMaterialSets: stats?.uniqueMaterialSets ?? null,
      oprtTiles: stats?.totalOprtTiles ?? null,
      oprtSlabBytes: stats?.totalOprtBytes ?? null,
      cpuPrepareMs: stats?.totalCpuPrepareMs ?? null,
      images: stats?.containerMaterialPackets ?? null
    },
    oprc: stats,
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
      rendererInitialization: renderer?.device ? renderer.initializationEvidence(scene) : null,
      fullGeometrySettled: renderer?.sceneRefinementEvidence(scene)?.phase === "view-settled",
      refinement: renderer?.sceneRefinementEvidence(scene) ?? null,
      note: "8.48 MiB OEG-PROC Direct-VG SoA4 + Single-Kernel Fused WebGPU VT (FusedOprcProceduralBc7Bc5CS); 0 B intermediate RGBA8",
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
      authoredLights: oprcLoaded?.lights.length ?? 0,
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
        renderer?.geometryStreamingError() ?? streaming?.lastError ?? streaming?.scheduler.lastError ?? null
    },
    diagnostics: renderer
      ? {
          deviceLost: renderer.deviceLost,
          rejectedCallbacks: renderer.devtools.rejectedCallbacks,
          observerErrors: renderer.devtools.observerErrors
        }
      : null,
    scope,
    teardown
  };
}

const rows: Array<[string, string]> = [
  ["Hardware", ""],
  ["Adapter", "adapter"],
  ["Baseline", "baseline"],
  ["Driver actual VRAM", "driver"],
  ["OEG-PROC Archive", ""],
  ["Archive bytes", "archiveBytes"],
  ["Triangles / instances", "triangles"],
  ["Meshes / materials", "scene"],
  ["OPRC packets / OPRT slab", "images"],
  ["CPU unpack + mat build", "oprcPrepare"],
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
  if (p?.activeBatches) setPhase(`Synthesizing OPRC VT Pages (${p.cookedTasks} cooked)`);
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
            : "Refining Direct-VG / OPRC VT pages / valid shadows"
    );
  }
  const raf = s.stable.submittedIntervalMs;
  const oprcStats = s.oprc;
  const values: Record<string, string> = {
    adapter:
      [s.adapter?.description, s.adapter?.device, s.adapter?.vendor, s.adapter?.architecture]
        .filter(Boolean)
        .join(" ") || "UNKNOWN",
    baseline: "RTX 2060 8GB",
    driver: "UNKNOWN",
    archiveBytes: bytes(s.asset.bytes),
    triangles:
      oprcStats
        ? `${oprcStats.sourceTriangleCount.toLocaleString()} tris / ${oprcStats.instanceCount.toLocaleString()} inst`
        : "UNKNOWN",
    scene:
      oprcStats
        ? `${oprcStats.meshCount} meshes / ${s.asset.materials ?? "?"} mats (${oprcStats.meshletCount.toLocaleString()} meshlets)`
        : "UNKNOWN",
    images:
      oprcStats
        ? `${oprcStats.containerMaterialPackets} packets / ${oprcStats.totalOprtTiles} tiles (${bytes(oprcStats.totalOprtBytes)})`
        : "UNKNOWN",
    oprcPrepare:
      oprcStats
        ? `${oprcStats.totalCpuPrepareMs.toFixed(0)} ms (VG ${oprcStats.geometryUnpackMs.toFixed(0)} + Mat ${oprcStats.materialBuildMs.toFixed(0)})`
        : "PENDING",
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
  if (!navigator.gpu) throw new Error("WebGPU is unavailable");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas context is unavailable");
  ui.text("mode-name", `OPRC 8.48 MiB (non-vec ${oprcMaxNonVectorDim}px)`);
  const altRes = oprcMaxNonVectorDim === 1024 ? 512 : 1024;
  const altUrl = new URL(location.href);
  altUrl.searchParams.set("oprcRes", String(altRes));
  ui.link(`Switch Non-Vector VT to ${altRes}px`, altUrl.href);
  ui.text("mode-switch", `${altRes}px VT`);
  ui.text(
    "importer-note",
    `OEG-PROC Direct-VG V5 SoA4 + FusedOprcProceduralBc7Bc5CS (non-vector max ${oprcMaxNonVectorDim}px, vector decals 1024px).`
  );

  // Overlap fetching the 8.48 MiB .oprc.pak directly with WebGPU adapter/device initialization.
  const preloadedOprcBytes = fetch(oprcUrl, { signal: abort.signal }).then(async (resp) => {
    if (!resp.ok) throw new Error(`OPRC package unavailable (${resp.status}): ${oprcUrl}`);
    return new Uint8Array(await resp.arrayBuffer());
  });
  void preloadedOprcBytes.catch(() => undefined);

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
    screenSpaceReflections: {
      ...SSSR_KITCHEN_PRESET,
      enabled: moodUsesSssr(initialLightingMood)
    },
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
  setPhase("Fetching / unpacking 8.48 MiB OEG-PROC scene");
  ui.panel.onRefresh(refresh, { intervalMs: 500 });

  loading = (async () => {
    const pakBytes = await loader.task("assets", "读取 8.48 MiB OEG-PROC 全场景压缩包", () =>
      preloadedOprcBytes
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
    // Calibrate raw Lumberyard HDR emissive factors BEFORE `instantiate(scene)` / `loader.prepare()`
    // so both GPU material uniforms and M3 GI `surfaceSummary` / `GiSurfaceCache` start with exact
    // mood-appropriate radiance from Frame 0 (zero daytime neon string-light GI bleed).
    applyOprcEmissiveProfile(activeLightingMood, loadedScene.materials);
    framing = {
      center: [...loadedScene.framing.center] as [number, number, number],
      radius: loadedScene.framing.radius
    };
    camera.aspect = Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight);
    applyOfficialFrontView(framing);
    loadedScene.instantiate(scene);
  })();

  await loading;
  loaded = true;
  if (closing) return;
  applyOprcEmissiveProfile(activeLightingMood);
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
  frameOfficialFront();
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
      const stableView = renderer.sceneRefinementEvidence(scene)?.phase === "view-settled";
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
              setPhase("Current-view OPRC VT ready / geometry and shadows refining");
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
    id: "bistro-oprc-extreme",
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
        { value: "front", label: "1 · OPRC 官方默认转角主视角" },
        { value: "vespa-close", label: "2 · Vespa 近景特写（景深 / 漆面）" },
        { value: "puddle-low", label: "3 · 低机位湿滑石板（倒影 / SSSR）" },
        { value: "alley-depth", label: "4 · 主街纵深（体积光 / 街灯）" }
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
          applyBistroLightingMood(initialLightingMood);
        }
      }
    },
    resetCamera: frameOfficialFront,
    release: release,
    report: report,
    framing: () => framing,
    applySunDirection: (direction) => {
      sunDirection = [...direction];
    }
  });
  const directorFolder = ui.panel.group("场景", "导演台", true);
  ui.panel.open(directorFolder);
  await loader.task("geometry", "等待 Direct-VG 几何产品与程序化材质就绪", () =>
    oprcLoaded?.asset.whenContentReady()
  );
  if (closing || !renderer) return;
  await loader.prepare(renderer, scene);
  finishScenePreparation();
}

function finishScenePreparation(): void {
  if (closing) return;
  settled = true;
  applyOprcEmissiveProfile(activeLightingMood);
  setPhase(
    renderer?.sceneRefinementEvidence(scene)?.phase === "limited"
      ? "Capacity limited / valid coarse retained"
      : renderer?.sceneRefinementEvidence(scene)?.phase === "view-settled"
        ? "Current view settled"
        : "OPRC preparation complete / refinement active"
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

/** Uses the native default camera embedded in `bistro_full_scene_10m_master.oprc.pak` (`OP5N`). */
function applyOfficialFrontView(value = framing): void {
  if (configureSceneCamera(value) === null) return;
  const cam = oprcLoaded?.cameras[0];
  let pos: readonly [number, number, number] = [-26.43, 3.16, 11.17];
  let target: readonly [number, number, number] = [-16.85, 2.84, 14.03];
  let fovDeg = 46;
  if (cam) {
    const m = cam.worldMatrix;
    const px = m[12]!;
    const py = m[13]!;
    const pz = m[14]!;
    // glTF cameras look down local -Z (column 2 negated).
    const fx = -m[8]!;
    const fy = -m[9]!;
    const fz = -m[10]!;
    const fl = Math.hypot(fx, fy, fz);
    if (fl > 1e-5) {
      pos = [px, py, pz];
      target = [px + (fx / fl) * 10, py + (fy / fl) * 10, pz + (fz / fl) * 10];
    }
    const yfov = cam.meta.perspective?.yfov;
    if (yfov !== undefined && Number.isFinite(yfov) && yfov > 0.1 && yfov < 2.5) {
      fovDeg = Math.round((yfov * 180) / Math.PI);
    }
  }
  const queryFov = query.get("fov");
  if (queryFov !== null) {
    const parsed = Number(queryFov);
    if (Number.isFinite(parsed) && parsed >= 20 && parsed <= 110) {
      fovDeg = parsed;
    }
  }
  camera.fovDegrees = fovDeg;
  ui.set("fov", String(fovDeg));
  ui.text("fov-value", `${fovDeg} deg`);
  camera.position.set(pos[0], pos[1], pos[2]);
  camera.lookAt({ x: target[0], y: target[1], z: target[2] });
  camera.update();
  controls?.stop();
  controls?.setOrientation();
  controls?.saveState();
  renderer?.invalidateTemporalHistory();
}

function frameOfficialFront(): void {
  if (!controls || !renderer) return;
  applyOfficialFrontView();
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
      oprcLoaded?.dispose();
      oprcLoaded = undefined;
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
    oprcLoaded?.dispose();
    oprcLoaded = undefined;
    loaded = false;
    loading = undefined;
    renderer?.destroy();
  }
}

ui.onAction("frame-scene", frameScene);
ui.onAction("reset-camera", frameOfficialFront);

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
  link.download = "bistro-oprc-extreme.json";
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
const demoHandle = {
  report,
  release,
  setCamera: setDemoCamera,
  cameraPosition: () => [camera.position.x, camera.position.y, camera.position.z],
  setMood: (mood: BistroLightingMood) => applyBistroLightingMood(mood),
  setViewpoint: (vp: BistroViewpointId) => applyBistroViewpoint(vp),
  setQuality: (tier: BistroQualityTier) => applyBistroQualityTier(tier),
  setDebugView: (view: RenderDebugViewName) => {
    if (!renderer) return;
    renderer.render_debug_view = view;
    ui.set("debug-view", view);
    resetFrameSamples();
  },
  setGi: (enabled: boolean) => {
    if (!renderer) return;
    renderer.setGlobalIlluminationSettings({ enabled });
    ui.set("gi", enabled);
    renderer.invalidateTemporalHistory();
    resetFrameSamples();
  },
  inspectMaterials: (pattern?: string) => {
    const mats = renderer?.graphics?.render_world.runtime(scene)?.materials ?? oprcLoaded?.materials ?? [];
    const re = pattern ? new RegExp(pattern, "i") : null;
    const out: Array<{
      index: number;
      name: string;
      diff: [number, number, number];
      rough: number;
      metal: number;
      emi: [number, number, number];
      hasEmiTex: boolean;
    }> = [];
    for (let i = 0; i < mats.length; i++) {
      const m = mats[i]!;
      if (re && !re.test(m.name ?? "")) continue;
      out.push({
        index: i,
        name: m.name ?? "",
        diff: [+m.diffuse_color.r.toFixed(3), +m.diffuse_color.g.toFixed(3), +m.diffuse_color.b.toFixed(3)],
        rough: +m.roughness_factor.toFixed(3),
        metal: +m.metallic_factor.toFixed(3),
        emi: [+m.emissive_factor.r.toFixed(3), +m.emissive_factor.g.toFixed(3), +m.emissive_factor.b.toFixed(3)],
        hasEmiTex: m.texture_emissive !== undefined
      });
    }
    return out;
  }
};
Object.assign(window, {
  bistroOprcDemo: demoHandle,
  bistroDemo: demoHandle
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
  const target = active ? snap.lightning.envelope * 9500 : 0;
  if (Math.abs(target - lastLightningFlashIntensity) > 0.5 || (target === 0 && lastLightningFlashIntensity !== 0)) {
    lastLightningFlashIntensity = target;
    bistroLightningFlashLight.intensity = target;
    bistroLightningFlashLight.notifyChanged();
  }
}

/**
 * 9 outdoor Parisian streetlamps & awning globes placed at the native `OP5N` light coordinates
 * embedded inside `bistro_full_scene_10m_master.oprc.pak`.
 * Same 4 shadow-casting + 5 fill budget and zero-cost daytime idle pattern as `bistro-texture-compression`.
 */
const OPRC_BISTRO_LAMP_SPECS: readonly {
  pos: readonly [number, number, number];
  rgb: readonly [number, number, number];
  intensity: number;
  distance: number;
  radius: number;
  nearClip: number;
  castsShadow: boolean;
}[] = [
  // 1. Foreground mid-left boulevard streetlamp (PointLight_016)
  { pos: [-20.60, 4.35, 14.14], rgb: [1.0, 0.80, 0.52], intensity: 54, distance: 16.5, radius: 0.34, nearClip: 0.58, castsShadow: true },
  // 2. Corner cafe frontage streetlamp (PointLight_027)
  { pos: [-15.30, 4.35, 7.87], rgb: [1.0, 0.80, 0.52], intensity: 58, distance: 17.0, radius: 0.34, nearClip: 0.58, castsShadow: true },
  // 3. Hero Vespa / right cafe streetlamp (PointLight_039)
  { pos: [-13.07, 4.35, 16.69], rgb: [1.0, 0.79, 0.50], intensity: 52, distance: 16.0, radius: 0.32, nearClip: 0.58, castsShadow: true },
  // 4. Left cross-street lantern (PointLight_013)
  { pos: [-22.90, 4.00, 2.41], rgb: [1.0, 0.80, 0.52], intensity: 48, distance: 16.0, radius: 0.34, nearClip: 0.58, castsShadow: true },
  // 5. Foreground right plaza streetlamp (PointLight_011, shadowless fill)
  { pos: [-24.37, 4.00, 13.27], rgb: [1.0, 0.80, 0.52], intensity: 44, distance: 16.0, radius: 0.36, nearClip: 0.62, castsShadow: false },
  // 6. Right avenue depth streetlamp (PointLight_042, shadowless fill)
  { pos: [-12.71, 4.35, 22.10], rgb: [1.0, 0.78, 0.48], intensity: 56, distance: 18.0, radius: 0.34, nearClip: 0.58, castsShadow: false },
  // 7. Left corner facade streetlamp (PointLight_018, shadowless fill)
  { pos: [-19.41, 4.02, 0.64], rgb: [1.0, 0.76, 0.46], intensity: 28, distance: 12.0, radius: 0.24, nearClip: 0.42, castsShadow: false },
  // 8. Left street depth lamp (PointLight_038, shadowless fill)
  { pos: [-13.12, 4.19, -6.25], rgb: [1.0, 0.77, 0.46], intensity: 46, distance: 16.5, radius: 0.34, nearClip: 0.55, castsShadow: false },
  // 9. Hero Vespa / menu-stand warm tungsten awning light (Bike_MenuStand_Funk_Light)
  { pos: [-15.57, 3.00, 8.85], rgb: [1.0, 0.78, 0.48], intensity: 26, distance: 11.5, radius: 0.18, nearClip: 0.34, castsShadow: false }
];

type BistroMaterialRef = import("../../../engine/src/material/StandardMaterial.ts").StandardMaterial;
const oprcAuthoredEmissives = new WeakMap<BistroMaterialRef, readonly [number, number, number]>();

/**
 * Live day/night emissive calibration for native `OP5N` Lumberyard Bistro HDR materials.
 * `bistro_full_scene_10m_master.oprc.pak` preserves raw Lumberyard HDR emissive strengths
 * (e.g. streetlamp bulbs = 100, wall sconces = 40, string bulbs = 20) and keeps real material names.
 * By default we calm outdoor lamps during daytime (preventing noon Bloom blowout) and normalize
 * nighttime HDR levels to match `bistro-texture-compression`'s warm Parisian aesthetic.
 * Pass `?rawEmissive=1` to inspect unmodified archive emissive factors.
 */
function applyOprcEmissiveProfile(
  mood: BistroLightingMood,
  explicitMaterials?: readonly BistroMaterialRef[]
): void {
  const materials =
    explicitMaterials ??
    renderer?.graphics?.render_world.runtime(scene)?.materials ??
    oprcLoaded?.materials;
  if (!materials || materials.length === 0) {
    return;
  }
  const isNight = mood === "night" || mood === "rain-night" || mood === "snow-night";
  const isRainDay = mood === "rain-day";

  for (const mat of materials) {
    const name = mat.name ?? "";
    // Streetlamp frosted lantern glass (`paris_streetlight_glass_01`) is opaque in OP5N and encloses
    // `LMBR_000018b_bulb`; illuminate the frosted glass warmly whenever streetlamps turn on at night.
    const isStreetLanternGlass = /LMBR_0000189_glass/i.test(name);
    let base = oprcAuthoredEmissives.get(mat);
    if (!base) {
      const r0 = mat.emissive_factor.r;
      const g0 = mat.emissive_factor.g;
      const b0 = mat.emissive_factor.b;
      if (!isStreetLanternGlass && r0 <= 0.01 && g0 <= 0.01 && b0 <= 0.01) {
        continue;
      }
      base = isStreetLanternGlass ? [1.0, 0.8, 0.46] : [r0, g0, b0];
      oprcAuthoredEmissives.set(mat, base);
    }

    if (rawEmissive) {
      continue;
    }

    const peak = Math.max(base[0], base[1], base[2], 1e-4);
    const hueR = base[0] / peak;
    const hueG = base[1] / peak;
    const hueB = base[2] / peak;

    const isStringLight = /StringLights/i.test(name);
    const isShopSign = /bakery|book_store|pharmacy|letters/i.test(name);
    const isInteriorLamp = /Interior|Ceiling|LMBR_00001a2/i.test(name);
    const isStreetBulb =
      !isInteriorLamp && /_bulb$|_bulb_light|_emissive$|Light_Bulb|Wall_Bulb_Light/i.test(name);
    const isLantern = /Lantern|LMBR_000019f|LMBR_0000157/i.test(name);

    let r: number;
    let g: number;
    let b: number;

    if (isNight) {
      if (isStreetLanternGlass) {
        const boost = mood === "rain-night" ? 8.6 : 7.8;
        r = boost * 1.0;
        g = boost * 0.80;
        b = boost * 0.46;
      } else if (isStreetBulb) {
        const boost = mood === "rain-night" ? 11.2 : 10.2;
        r = boost * 0.98;
        g = boost * 0.88;
        b = boost * 0.68;
      } else if (isLantern) {
        const boost = mood === "rain-night" ? 7.0 : 6.2;
        r = boost * 1.0;
        g = boost * 0.78;
        b = boost * 0.44;
      } else if (isShopSign) {
        const boost = 2.6;
        r = hueR * boost;
        g = hueG * boost;
        b = hueB * boost;
      } else if (isStringLight) {
        const boost = 1.65;
        r = hueR * boost * 1.04;
        g = hueG * boost * 0.88;
        b = hueB * boost * 0.68;
      } else if (isInteriorLamp) {
        const boost = 4.5;
        r = hueR * boost;
        g = hueG * boost;
        b = hueB * boost;
      } else {
        const boost = Math.min(peak, 2.8);
        r = hueR * boost;
        g = hueG * boost;
        b = hueB * boost;
      }
    } else if (isRainDay) {
      const boost = isStreetLanternGlass
        ? 1.45
        : isStreetBulb
        ? 1.8
        : isLantern
          ? 1.6
          : isShopSign
            ? 1.2
            : isStringLight
              ? 0.55
              : isInteriorLamp
                ? 1.4
                : Math.min(peak, 1.0);
      r = hueR * boost;
      g = hueG * boost;
      b = hueB * boost;
    } else {
      // Daytime / Snow-day: outdoor lamps & party string lights stay unlit in noon sun so
      // direct sunlight & natural sky bounce dominate with zero colored bulb GI bleed.
      const boost = isStreetLanternGlass
        ? 0.0
        : isStreetBulb
        ? 0.04
        : isLantern
          ? 0.06
          : isShopSign
            ? 0.22
            : isStringLight
              ? 0.02
              : isInteriorLamp
                ? 0.35
                : Math.min(peak, 0.25);
      r = hueR * boost;
      g = hueG * boost;
      b = hueB * boost;
    }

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
  for (const spec of OPRC_BISTRO_LAMP_SPECS) {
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
    flash.position.set(-18.0, 32.0, 12.0);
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
  const tierScale = isUltra ? 0.77 : BISTRO_DEFAULT_RENDER_SCALE;
  const scale = query.has("renderScale") ? RENDER_SCALE : tierScale;
  const sse = isUltra ? 1.5 : 2.0;
  const localFilter = isUltra ? "soft-pcss" : "stable-pcf";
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
    frameOfficialFront();
    return;
  }
  const poses: Record<
    Exclude<BistroViewpointId, "front">,
    { pos: readonly [number, number, number]; target: readonly [number, number, number]; fov: number }
  > = {
    "vespa-close": { pos: [-21.2, 1.85, 11.2], target: [-16.0, 1.25, 12.55], fov: 42 },
    "puddle-low": { pos: [-24.2, 0.85, 11.6], target: [-14.5, 2.2, 14.3], fov: 46 },
    "alley-depth": { pos: [-19.5, 2.5, 16.5], target: [-5.0, 3.1, 20.8], fov: 46 }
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
  applyOprcEmissiveProfile(mood);

  if (mood === "day") {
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
  // Sun contact shadows are only meaningful when the sun is above the horizon; at -3.2 deg night
  // VSM is inactive and leaving sun contact shadows enabled triggers full-screen CWBVH-8 grazing rays.
  scene.contactShadows.enabled = mood === "day" || mood === "rain-day" || mood === "snow-day";
  renderer?.invalidateTemporalHistory();
  resetFrameSamples();
  ui.panel.invalidate();
}

ui.set("bistro-lighting", initialLightingMood);
ui.set("bistro-quality", initialQualityTier);
ui.set(
  "street-light-mode",
  initialLightingMood === "day" || initialLightingMood === "rain-day" || initialLightingMood === "snow-day"
    ? "off"
    : "auto"
);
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
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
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
