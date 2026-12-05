/**
 * Emerald Metropolis 50x50 · Cities: Skylines-Style Open-World Metropolis WebGPU Showcase.
 *
 * Extreme instancing & lightweight rendering feasibility showcase:
 * - 50x50 nominal footprint (~3.9 km x 3.9 km) nestled inside a 12 km x 12 km coastal mountain
 *   basin with an S-shaped river, southern harbor bay, waterfront concrete quays, and 3 cable-stayed
 *   highway bridges.
 * - Twin-bank dual-angle street grids (West Bank 0 deg historic downtown & Central Park + East Bank
 *   +24 deg modern waterfront district) with 6 parcel-level Cities: Skylines urban zones.
 * - Pure instancing over 71 canonical meshes + 4 lightweight procedural geography meshes, packed with
 *   256m spatial cells for compact ~80-100 MiB total offline delivery.
 * - Defaults to ultra-clean lightweight base rendering (GI/AO/SSSR/Clouds/Bloom/VSM all OFF by
 *   default, toggleable live in panel) to benchmark raw Virtual Geometry throughput at 400M+ tris.
 */

import {
  type CookedModelImpostorBinding,
  FirstPersonControls,
  OrbitControls,
  PerspectiveCamera,
  type PrebakedOctahedralImpostorLayer,
  Renderer,
  Scene,
  type StandardMaterial,
  WEATHER_AUTO_EXPOSURE_SETTINGS
} from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { loadAssetRelease } from "../../../engine/src/loaders/loadAssetRelease.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { mountPostProcessControls } from "../../shared/post-process-controls.ts";

type ViewpointId =
  | "isometric-overview"
  | "cbd-skyline"
  | "harbor-landmarks"
  | "east-bank-angle"
  | "hillside-suburbs"
  | "mega-aerial";

type CityMoodId = "sunny-day" | "golden-dusk" | "twilight-blue";
type NavMode = "orbit" | "walk";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

interface MetropolisOfflineMeta {
  readonly schema: string;
  readonly releaseId: string;
  readonly imageQuality: string;
  readonly foliageMaterialIndices: readonly number[];
  readonly emissiveMaterialIndices: readonly number[];
  readonly impostorByModel: Readonly<Record<string, CookedModelImpostorBinding>>;
  readonly stats: {
    readonly gridNominal: string;
    readonly citySpanMeters: number;
    readonly terrainSpanMeters: number;
    readonly placedBlocks: number;
    readonly westBankBlocks: number;
    readonly eastBankBlocks: number;
    readonly zones: Readonly<Record<string, number>>;
    readonly buildings: number;
    readonly trees: number;
    readonly forestTrees: number;
    readonly quaySegments: number;
    readonly bridges: number;
    readonly buses: number;
    readonly uniqueMeshes: number;
    readonly totalNodes: number;
    readonly cookedModels: number;
    readonly cookedCells: number;
    readonly cookedPlacements: number;
    readonly cookedImages: number;
    readonly instancedTriangles: number;
    readonly cookSeconds: number;
    readonly diskTotalBytes: number;
    readonly startupIndexBytes: number;
    readonly instanceBytes: number;
    readonly geometryBytes: number;
    readonly imageBytes: number;
    readonly meshSdfBytes: number;
  };
}

interface PrebakedImpostorAtlasMeta {
  readonly gridSize: number;
  readonly cellSize: number;
  readonly atlasSize: number;
  readonly layers: readonly {
    readonly layerIndex: number;
    readonly name: string;
    readonly center: readonly [number, number, number];
    readonly radius: number;
    readonly alphaCutoff: number;
    readonly subsurfaceColor: readonly [number, number, number];
    readonly subsurfaceWeight: number;
    readonly subsurfacePower: number;
    readonly subsurfaceThickness: number;
    readonly depthScale: number;
    readonly albedoOffset: number;
    readonly normalDepthOffset: number;
    readonly ormSssOffset: number;
    readonly canopyVisOffset?: number;
    readonly canopyVolumeOffset?: number;
    readonly canopyVolumeBytes?: number;
    readonly planeBytes: number;
  }[];
}

const COOKED_BASE = new URL("/__emerald-metropolis-cooked/", location.href).href;
const query = new URLSearchParams(location.search);
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.near = 0.5;
camera.far = 16000;

const abort = new AbortController();
const loader = new ExampleLoadingScreen({
  name: "Emerald Metropolis v4 · Pacific Harbor",
  mode: "cooked",
  scene: () => scene
});
const panel = new ExampleDebugPanel({
  title: "Pacific Harbor v4",
  subtitle: "105+ 全精模真实 3D 资产 · ~10 亿实例面 · 8K VT 侵蚀山海"
});

const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 4.0;
orbit.maxDistance = 5200;
orbit.maxPolarAngle = Math.PI * 0.492;

const walk = new FirstPersonControls(camera, canvas);
walk.enabled = false;
walk.movementSpeed = 72.0;
walk.lookSpeed = 0.14;
walk.dampingFactor = 0.25;
walk.enableSpeedWheel = true;

const DEFAULT_VIEWPOINTS: readonly ViewpointSpec[] = [
  {
    id: "isometric-overview",
    label: "1 · 经典 45° Pacific Harbor 全景（歌剧院/摩天轮/游艇港/体育场/三钢桥/山脉）",
    eye: [-1140, 470, 1480],
    target: [0, 35, 110],
    fov: 45
  },
  {
    id: "cbd-skyline",
    label: "2 · 贴街 18m CBD 摩天楼峡谷（真实精模 + 斑马线 + 公交亭 + 13 款实景车流）",
    eye: [-652.4, 18, 115.1],
    target: [-652.4, 48, -560],
    fov: 50
  },
  {
    id: "harbor-landmarks",
    label: "3 · 滨海地标黄昏（悉尼歌剧院 + 94m 巨型摩天轮 + 游艇港 + 邮轮 + 礁石灯塔）",
    eye: [-560, 82, 2060],
    target: [-170, 32, 1460],
    fov: 48
  },
  {
    id: "east-bank-angle",
    label: "4 · 中央公园大喷泉广场 · 玻璃温室 · 市政纪念碑与高层住宅群",
    eye: [-395, 44, 415],
    target: [-585, 14, 215],
    fov: 50
  },
  {
    id: "hillside-suburbs",
    label: "5 · 贴街 15m 滨海奢华别墅区与温哥华高层公寓近景（10 款精品别墅 + 远眺 CBD）",
    eye: [-1496, 15, 422.1],
    target: [-960, 24, 110],
    fov: 48
  },
  {
    id: "mega-aerial",
    label: "6 · 全城 3.8 km 九大分区 + 12 km 8K VT 针叶林山海盆地航拍",
    eye: [-1840, 1180, 2480],
    target: [40, 10, 120],
    fov: 48
  }
];

let renderer: Renderer | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
let frameId = 0;
let closed = false;
let settled = false;
let failedMessage: string | null = null;
let smoothedFps = 0;
let lastFrameAt = 0;

const bootStartedAt = performance.now();
let firstFrameMs: number | null = null;
let settledMs: number | null = null;

let cityMeta: MetropolisOfflineMeta | null = null;
const viewpoints: readonly ViewpointSpec[] = DEFAULT_VIEWPOINTS;
let selectedViewpoint: ViewpointId = "isometric-overview";
let selectedMood: CityMoodId = "sunny-day";
let navMode: NavMode = "orbit";
let shadowsEnabled = query.get("shadows") === "1";
let aoEnabled = query.get("ao") === "1";
let sssrEnabled = query.get("sssr") === "1";
let giEnabled = query.get("gi") === "1";
let currentNightFactor = 0.0;
let statusPre: HTMLPreElement | null = null;

const emissiveEntries: Array<{ mat: StandardMaterial; baseRgb: readonly [number, number, number] }> = [];

async function fetchGzipArrayBuffer(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  const ds = new DecompressionStream("gzip");
  const decompressed = res.body!.pipeThrough(ds);
  return new Response(decompressed).arrayBuffer();
}

function fail(error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  failedMessage = msg;
  console.error("[emerald-metropolis]", error);
  loader.fail(msg);
  if (statusPre) statusPre.textContent = `错误: ${msg}`;
}

function setCameraPose(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov?: number,
  cut = true
): void {
  if (fov !== undefined) camera.fovDegrees = fov;
  camera.position.set(eye[0], eye[1], eye[2]);
  orbit.target.set(target[0], target[1], target[2]);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  walk.lookAt(orbit.target);
  walk.stop();
  if (cut) renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function setViewpoint(id: ViewpointId): void {
  const spec = viewpoints.find((v) => v.id === id) ?? viewpoints[0]!;
  selectedViewpoint = spec.id;
  setCameraPose(spec.eye, spec.target, spec.fov);
}

function setNavMode(mode: NavMode): void {
  navMode = mode;
  walk.enabled = mode === "walk";
  orbit.enabled = !walk.enabled;
  if (walk.enabled) {
    walk.lookAt(orbit.target);
  } else {
    const fwd = camera.forward;
    orbit.target.set(
      camera.position.x + fwd.x * 160,
      camera.position.y + fwd.y * 160,
      camera.position.z + fwd.z * 160
    );
    orbit.reset();
  }
  const hint = document.getElementById("hint");
  if (hint) {
    hint.textContent = walk.enabled
      ? "点击画面捕获鼠标 · WASD 高速飞行 · Q/E 升降 · Shift 加速 · 1–6 切机位 · F 切环绕"
      : "拖动环绕 · 滚轮缩放 · 1–6 切机位 · F 切自由飞行/环绕 · H 隐藏 HUD";
  }
  panel.invalidate();
}

function syncEmissive(): void {
  const mult = 0.25 + currentNightFactor * 7.5;
  for (const e of emissiveEntries) {
    e.mat.emissive_factor.set(e.baseRgb[0] * mult, e.baseRgb[1] * mult, e.baseRgb[2] * mult);
  }
}

function resolveMoodId(raw: string | null): CityMoodId {
  if (raw === "golden-dusk" || raw === "twilight-blue") return raw;
  return "sunny-day";
}

function applyCityMood(mood: CityMoodId): void {
  selectedMood = mood;
  scene.weather.setAstronomy({ latitudeDeg: 40.7, dayOfYear: 265, northAzimuthDeg: 22 });
  scene.weather.clearSliderOverrides();
  // All atmospheric heavy effects (clouds, fog, froxel, rain, wet surfaces) stay OFF in base benchmark mode
  scene.weather.configure({
    timeSpeed: 0,
    cloudsEnabled: query.get("clouds") === "1",
    fogEnabled: false,
    froxelEnabled: false,
    lightShaftsEnabled: false,
    precipitationEnabled: false,
    surfaceWeatherEnabled: false,
    syncFoliageWind: false,
    windSpeed: 1.5
  });
  if (mood === "sunny-day") {
    scene.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(14.8);
    currentNightFactor = 0.0;
  } else if (mood === "golden-dusk") {
    scene.weather.setPreset("goldenDusk", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(17.45);
    currentNightFactor = 0.55;
  } else {
    scene.weather.setPreset("moonlitNight", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(19.6);
    currentNightFactor = 1.0;
  }
  syncEmissive();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function updateViewportSize(): void {
  if (!renderer) return;
  const w = Math.max(1, Math.round(window.innerWidth));
  const h = Math.max(1, Math.round(window.innerHeight));
  renderer.resize(w, h);
  camera.aspect = renderer.aspect_ratio;
  camera.update();
}

function report() {
  const res = renderer?.resolutionEvidence() ?? null;
  const refinement = renderer?.sceneRefinementEvidence(scene) ?? null;
  const initEv = renderer?.device ? renderer.initializationEvidence(scene) : null;
  const texRes = renderer?.graphics.texture_residency_if_created?.evidence() ?? null;
  const s = cityMeta?.stats;
  return {
    scene: "emerald-metropolis-50x50",
    viewpoint: selectedViewpoint,
    mood: selectedMood,
    settled,
    firstFrameMs: firstFrameMs === null ? null : Math.round(firstFrameMs),
    settledMs: settledMs === null ? null : Math.round(settledMs),
    fps: Number(smoothedFps.toFixed(1)),
    frameCount: renderer?.frame_count ?? 0,
    resolution: res
      ? {
          render: `${res.internal[0]}x${res.internal[1]}`,
          output: `${res.output[0]}x${res.output[1]}`,
          scale: res.renderScale
        }
      : null,
    effects: {
      shadows: renderer?.shadowVisibilityEnabled ?? shadowsEnabled,
      ao: aoEnabled,
      sssr: sssrEnabled,
      gi: giEnabled,
      fsr3: renderer?.fsr3_enabled ?? true,
      bloom: renderer?.bloom_enabled ?? false
    },
    refinementPhase: refinement?.phase ?? null,
    initEvidence: initEv
      ? {
          bootstrapShading: initEv.bootstrapShading,
          streaming: initEv.streaming
        }
      : null,
    textureResidency: texRes
      ? {
          residentTextureCount: texRes.residentTextureCount,
          pendingTextureCount: texRes.pendingTextureCount
        }
      : null,
    metropolisBudget: s
      ? {
          gridNominal: s.gridNominal,
          citySpanMeters: s.citySpanMeters,
          terrainSpanMeters: s.terrainSpanMeters,
          placedBlocks: s.placedBlocks,
          westBankBlocks: s.westBankBlocks,
          eastBankBlocks: s.eastBankBlocks,
          buildings: s.buildings,
          trees: s.trees,
          instancedTriangles: s.instancedTriangles,
          cookedCells: s.cookedCells,
          cookedPlacements: s.cookedPlacements,
          diskTotalMiB: Number((s.diskTotalBytes / 1048576).toFixed(2)),
          instanceMiB: Number((s.instanceBytes / 1048576).toFixed(2)),
          startupIndexMiB: Number((s.startupIndexBytes / 1048576).toFixed(2))
        }
      : null,
    failed: failedMessage
  };
}

function setupPanel(): void {
  const dirFolder = panel.group("场景", "50×50 双岸大都会导览 · 机位与光照", true);
  panel.bind(dirFolder, {
    label: "精选机位 (1–6)",
    read: () => selectedViewpoint,
    write: (v) => setViewpoint(v as ViewpointId),
    options: {
      options: Object.fromEntries(viewpoints.map((vp) => [vp.label, vp.id]))
    }
  });
  panel.bind(dirFolder, {
    label: "光照时段",
    read: () => selectedMood,
    write: (v) => applyCityMood(v as CityMoodId),
    options: {
      options: {
        "晴朗白昼（默认）": "sunny-day",
        "黄金黄昏": "golden-dusk",
        "暮蓝华灯": "twilight-blue"
      }
    }
  });
  panel.bind(dirFolder, {
    label: "操控模式 (F)",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "环绕鸟瞰 (Orbit)": "orbit", "自由飞行 (WASD)": "walk" } }
  });

  const fxFolder = panel.group("光照", "极简压测 · 默认全关高级效果，可逐项开启对比", true);
  panel.bind(fxFolder, {
    label: "太阳阴影 (Sun VSM)",
    read: () => renderer?.shadowVisibilityEnabled ?? shadowsEnabled,
    write: (v) => {
      shadowsEnabled = v;
      if (renderer) {
        renderer.shadowVisibilityEnabled = v;
        renderer.invalidateTemporalHistory();
      }
    }
  });
  panel.bind(fxFolder, {
    label: "环境光遮蔽 (XeGTAO)",
    read: () => aoEnabled,
    write: (v) => {
      aoEnabled = v;
      renderer?.setAmbientOcclusionSettings({ ...AO_DEMO_PRESET, enabled: v });
      renderer?.invalidateTemporalHistory();
    }
  });
  panel.bind(fxFolder, {
    label: "屏幕空间反射 (SSSR)",
    read: () => sssrEnabled,
    write: (v) => {
      sssrEnabled = v;
      renderer?.setScreenSpaceReflectionsSettings({ enabled: v, strength: 0.75, maxRoughness: 0.45 });
      renderer?.invalidateTemporalHistory();
    }
  });
  panel.bind(fxFolder, {
    label: "全局光照 (GI · 按需流式 SDF)",
    read: () => giEnabled,
    write: (v) => {
      giEnabled = v;
      renderer?.setGlobalIlluminationSettings(
        globalIlluminationSettings(v ? { enabled: true, profile: "performance" } : { enabled: false })
      );
    }
  });
  panel.bind(fxFolder, {
    label: "FSR3 / TAA 超分抗锯齿",
    read: () => renderer?.fsr3_enabled ?? true,
    write: (v) => {
      if (!renderer) return;
      renderer.fsr3_enabled = v;
      renderer.temporal_jitter_enabled = v;
      renderer.invalidateTemporalHistory();
    }
  });
  panel.bind(fxFolder, {
    label: "渲染缩放",
    read: () => String(renderer?.resolutionEvidence().renderScale ?? 0.75),
    write: (v) => {
      const s = Number(v);
      if (renderer && Number.isFinite(s) && s > 0 && s <= 1) renderer.setResolutionScale(s);
    },
    options: { options: { "原生 1.00×": "1", "质量 0.75×": "0.75", "平衡 0.67×": "0.67" } }
  });
  panel.bind(fxFolder, {
    label: "最小实例像素剔除 (px)",
    read: () => scene.minInstancePixels,
    write: (v) => { scene.minInstancePixels = v; },
    options: { min: 1.0, max: 12.0, step: 0.5 }
  });
  panel.bind(fxFolder, {
    label: "行道树 Impostor 阈值 (px)",
    read: () => scene.impostorSwitchPixels,
    write: (v) => { scene.impostorSwitchPixels = v; },
    options: { min: 0, max: 480, step: 20 }
  });

  mountPostProcessControls({ panel, renderer: () => renderer, scene: () => scene });

  const diagFolder = panel.group("诊断", "50×50 流式与渲染账本", false);
  statusPre = document.createElement("pre");
  statusPre.className = "em-status-pre";
  statusPre.textContent = "等待 Emerald Metropolis 50×50 资产就绪…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => { if (statusPre) statusPre.textContent = JSON.stringify(report(), null, 2); },
    { folder: diagFolder, intervalMs: 1000 }
  );

  panel.open(panel.directory("场景"));
}

async function close(): Promise<void> {
  if (closed) return;
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  pacing?.setVisible(false);
  orbit.dispose();
  walk.dispose();
  disposeDevTools?.();
  disposeDevTools = undefined;
  panel.dispose();
  loader.cancel();
  try { await cooked?.dispose(); } catch {}
  cooked = undefined;
  if (renderer) {
    try { renderer.destroy(); } catch {}
    renderer = undefined;
  }
}

async function start(): Promise<void> {
  setupPanel();
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("浏览器不支持 WebGPU，请使用新版 Chrome / Edge");

  const rawScale = Number(query.get("scale") ?? "0.75");
  const initialRenderScale = Number.isFinite(rawScale) && rawScale > 0.4 && rawScale <= 1 ? rawScale : 0.75;
  const initialFsr3 = query.get("fsr3") !== "0";
  const enableVsmAlloc = query.get("enableVsm") !== "0";

  // Position initial 45-deg Cities: Skylines camera BEFORE preload so startup index prioritizes initial frustum
  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "isometric-overview";
  camera.aspect = Math.max(1, Math.round(window.innerWidth)) / Math.max(1, Math.round(window.innerHeight));
  setViewpoint(viewpoints.some((v) => v.id === initialCamera) ? initialCamera : "isometric-overview");

  // Overlap metadata/impostor fetches AND immutable release startup prewarm with GPU initialization
  const fetchJson = async <T>(file: string): Promise<T> => {
    const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
    if (!res.ok) {
      throw new Error(
        `未找到离线资产 ${file} (HTTP ${res.status})，请先执行 npm --prefix examples run prepare:emerald-metropolis`
      );
    }
    return (await res.json()) as T;
  };
  const offlineAssetsPromise = Promise.all([
    fetchJson<MetropolisOfflineMeta>("emerald-metropolis-meta.json"),
    fetchJson<PrebakedImpostorAtlasMeta>("impostors-meta.json"),
    fetchGzipArrayBuffer(new URL("impostors-atlas.bin.gz", COOKED_BASE).href, abort.signal)
  ]).then(([meta, impostorMeta, impostorBuf]) => ({ meta, impostorMeta, impostorBuf }));
  void offlineAssetsPromise.catch(() => undefined);

  const preloadedRelease = loadAssetRelease(new URL("release.json", COOKED_BASE).href, abort.signal, undefined, {
    rangeConcurrency: 8
  }).then((source) => {
    if (!closed && !abort.signal.aborted) {
      void source.prewarmStartup(Array.from(camera.frustum), 2, abort.signal).catch(() => undefined);
    }
    return source;
  });
  void preloadedRelease.catch(() => undefined);
  const closePreloaded = () => {
    void preloadedRelease.then((s) => s.close(), () => undefined);
  };

  renderer = new Renderer({
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    renderScale: initialRenderScale,
    enableVsm: enableVsmAlloc,
    imageTextureKernels: await exampleImageKernels(),
    enablePhysicalEnvironment: true,
    geometryResidency: {
      maxResidentBytes: 384 * 1024 * 1024,
      maxUploadBytes: 64 * 1024 * 1024
    },
    geometryProducts: {
      residency: {
        configuredCapacityBytes: 384 * 1024 * 1024,
        configuredBankBytes: 96 * 1024 * 1024
      }
    },
    ambientOcclusion: {
      ...AO_DEMO_PRESET,
      enabled: aoEnabled,
      strength: 0.85,
      radiusMeters: 1.5
    },
    screenSpaceReflections: { enabled: sssrEnabled, strength: 0.75, maxRoughness: 0.45 },
    globalIllumination: globalIlluminationSettings(
      giEnabled ? { enabled: true, profile: "performance" } : { enabled: false }
    ),
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  await loader.initialize(renderer, { context });
  if (closed) {
    closePreloaded();
    return;
  }
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  void renderer.device.lost.then((info) => {
    if (!closed) fail(new Error(`WebGPU 设备丢失：${info.message}`));
  });

  updateViewportSize();
  scene.postProcess.set({
    colorGrading: { toneMapping: "agx", contrast: 1.04, saturation: 1.08, vibrance: 0.08, temperature: 0.02 },
    filmFinish: { vignetteIntensity: 0.0, dithering: true },
    localExposure: { enabled: query.get("localExposure") === "1" },
    bloom: {
      enabled: query.get("bloom") === "1",
      mode: "scatter",
      intensity: 0.04,
      threshold: 1.4
    }
  });
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = scene.postProcess.bloom.enabled;
  renderer.lens_flare_enabled = false;
  renderer.shadowVisibilityEnabled = enableVsmAlloc && shadowsEnabled;
  if (enableVsmAlloc) {
    renderer.setVsmSettings({
      dirtyPageBudget: 16,
      shadowLodErrorTexels: 6.0,
      clipSelectionBias: 2.0,
      separateStaticDynamicCache: true,
      alphaTestedShadowMaxDistance: 80,
      alphaTestedLodErrorScale: 5.0,
      localShadowsEnabled: false
    });
  }
  renderer.packed_visibility_sse_threshold = 6.0;
  renderer.packed_visibility_motion_sse_scale = 1.6;

  disposeDevTools = await mountDemoDevTools(renderer);
  if (closed) {
    closePreloaded();
    return;
  }

  const offlineAssets = await loader.task(
    "assets",
    "拉取 50×50 都市元数据与 8×8 行道树 Impostor",
    () => offlineAssetsPromise
  );
  if (closed) {
    closePreloaded();
    return;
  }

  cityMeta = offlineAssets.meta;
  applyCityMood(resolveMoodId(query.get("mood")));

  await loader.task("materials", "上传行道树 8×8 Octahedral Impostor 图集", () => {
    const layers: PrebakedOctahedralImpostorLayer[] = offlineAssets.impostorMeta.layers.map((l) => ({
      center: l.center,
      radius: l.radius,
      alphaCutoff: l.alphaCutoff,
      subsurfaceColor: l.subsurfaceColor,
      subsurfaceWeight: l.subsurfaceWeight,
      subsurfacePower: l.subsurfacePower,
      subsurfaceThickness: l.subsurfaceThickness,
      depthScale: l.depthScale,
      albedoAlphaMip0: new Uint8Array(offlineAssets.impostorBuf, l.albedoOffset, l.planeBytes),
      normalDepthMip0: new Uint8Array(offlineAssets.impostorBuf, l.normalDepthOffset, l.planeBytes),
      ormSssMip0: new Uint8Array(offlineAssets.impostorBuf, l.ormSssOffset, l.planeBytes),
      ...(l.canopyVisOffset !== undefined
        ? { canopyVisMip0: new Uint8Array(offlineAssets.impostorBuf, l.canopyVisOffset, l.planeBytes) }
        : {}),
      ...(l.canopyVolumeOffset !== undefined && l.canopyVolumeBytes !== undefined
        ? { canopyVolumeWords: new Uint32Array(offlineAssets.impostorBuf, l.canopyVolumeOffset, l.canopyVolumeBytes / 4) }
        : {})
    }));
    renderer!.uploadPrebakedOctahedralImpostors({
      gridSize: offlineAssets.impostorMeta.gridSize,
      cellSize: offlineAssets.impostorMeta.cellSize,
      layers
    });

    scene.impostorSwitchPixels = 360;
    scene.impostorHysteresis = 0.16;
    scene.minInstancePixels = 5.5;
    scene.contactShadows.enabled = false;
    scene.contactShadows.maxLocalLights = 0;
  });
  if (closed) {
    closePreloaded();
    return;
  }

  const foliageSet = new Set<number>(cityMeta.foliageMaterialIndices);
  const emissiveSet = new Set<number>(cityMeta.emissiveMaterialIndices);
  const impostorByModel = new Map<number, CookedModelImpostorBinding>(
    Object.entries(cityMeta.impostorByModel).map(([k, v]) => [Number(k), v])
  );

  cooked = await loadCookedScene(
    renderer,
    scene,
    COOKED_BASE,
    abort.signal,
    () => {},
    512 * 1024 * 1024,
    (materials, materialIndex) => {
      for (const mat of materials) {
        if (materialIndex !== undefined && foliageSet.has(materialIndex)) {
          mat.translucency_color.set(0.42, 0.58, 0.16, 1);
          mat.translucency_weight = 0.35;
          mat.subsurface_power = 7.0;
          mat.subsurface_thickness = 0.28;
        }
        if (materialIndex !== undefined && emissiveSet.has(materialIndex)) {
          const baseRgb: readonly [number, number, number] = [
            mat.emissive_factor.r,
            mat.emissive_factor.g,
            mat.emissive_factor.b
          ];
          const mult = 0.25 + currentNightFactor * 7.5;
          mat.emissive_factor.set(baseRgb[0] * mult, baseRgb[1] * mult, baseRgb[2] * mult);
          emissiveEntries.push({ mat, baseRgb });
        }
      }
    },
    undefined,
    camera,
    impostorByModel,
    undefined,
    preloadedRelease
  );
  if (closed) return;

  const perfCapture = createPerformanceCapture({
    getRenderer: () => renderer,
    isReady: () => Boolean(renderer && renderer.frame_count > 5 && !renderer.sceneUsesBootstrapShading(scene)),
    isDisposed: () => closed,
    hasFailed: () => failedMessage !== null,
    report,
    isPlaying: () => false,
    timeSeconds: () => (performance.now() - bootStartedAt) / 1000,
    cloudsEnabled: () => false
  });

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (navMode === "walk") walk.update(delta);
      else orbit.update();
      camera.update();
    },
    (now, delta) => {
      if (!renderer || closed || failedMessage) return false;
      const before = renderer.frame_count;
      const at = performance.now();
      renderer.render(scene, camera, delta);
      perfCapture.record(now, at, performance.now() - at, before, renderer.frame_count);
      return renderer.frame_count > before;
    }
  );

  renderer.onFrameAvailable.add(() => {
    try { pacing?.ready(performance.now()); } catch (e) { fail(e); }
  });
  renderer.onFrameFinished.add(() => {
    const now = performance.now();
    pacing?.submitted(now);
    if (firstFrameMs === null) firstFrameMs = now - bootStartedAt;
    if (lastFrameAt > 0) {
      const dt = Math.max(0.5, now - lastFrameAt);
      const instant = 1000 / dt;
      smoothedFps = smoothedFps > 0 ? smoothedFps * 0.9 + instant * 0.1 : instant;
    }
    lastFrameAt = now;
  });

  const animate = (now: number) => {
    if (closed) return;
    try { pacing?.raf(now); } catch (e) { fail(e); }
    frameId = requestAnimationFrame(animate);
  };
  frameId = requestAnimationFrame(animate);

  Object.assign(window, {
    __emeraldMetropolis: {
      report,
      setViewpoint: (id: ViewpointId) => setViewpoint(id),
      setMood: (m: CityMoodId) => applyCityMood(m),
      setCamera: (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
        fov?: number,
        cut = true
      ) => setCameraPose(eye, target, fov, cut),
      setShadows: (enabled: boolean) => {
        shadowsEnabled = enabled;
        if (renderer) {
          renderer.shadowVisibilityEnabled = enabled;
          renderer.invalidateTemporalHistory();
        }
      },
      setHudHidden: (hidden: boolean) => document.body.classList.toggle("em-hud-hidden", hidden),
      setPanelCollapsed: (collapsed: boolean) => {
        const btn = document.querySelector(".example-rail-toggle") as HTMLButtonElement | null;
        const el = document.querySelector(".example-debug-panel");
        const isCollapsed = el?.classList.contains("is-collapsed") ?? false;
        if (btn && isCollapsed !== collapsed) btn.click();
      },
      waitFrames: (count = 20) =>
        new Promise<void>((res) => {
          const startCount = renderer?.frame_count ?? 0;
          const target = startCount + Math.max(1, count);
          const deadline = performance.now() + 45000;
          const step = () => {
            if (!renderer || renderer.frame_count >= target || performance.now() > deadline) res();
            else requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
      waitSettled: () => (cooked ? cooked.settled() : Promise.resolve()),
      capturePerformance: (frames = 60, mode: "full" | "work" | "span" | "off" = "work") =>
        perfCapture.capture(frames, mode),
      performanceSummary: () => perfCapture.summary()
    }
  });

  await cooked.settled();
  if (closed) return;
  settled = true;
  settledMs = performance.now() - bootStartedAt;
  panel.captureBaseline();
  panel.invalidate();

  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.key >= "1" && e.key <= "6") {
      const vp = viewpoints[Number(e.key) - 1];
      if (vp) setViewpoint(vp.id);
    } else if (e.key === "f" || e.key === "F") {
      setNavMode(navMode === "orbit" ? "walk" : "orbit");
    } else if (e.key === "h" || e.key === "H") {
      document.body.classList.toggle("em-hud-hidden");
    }
  });
  window.addEventListener("resize", updateViewportSize);
  window.addEventListener("beforeunload", () => { void close(); });
}

void start().catch(fail);
