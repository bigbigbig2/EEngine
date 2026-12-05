/**
 * Emerald Square 6x6 · NVIDIA ORCA Open-World Modern City Online WebGPU Showcase.
 *
 * Extreme web-delivery & real-time rendering architecture:
 * - 6x6 modular city (2 Central Park blocks + 34 rotated architectural blocks + 24 EndCap +
 *   4 EndCapCorner = 537.25 m x 537.25 m, 30.17M instanced triangles from only 71 deduplicated
 *   meshes / 746K unique triangles).
 * - Frustum-first online streaming via `ReleaseStartupIndex` + locality-repacked HTTP Range shards:
 *   downloads only initial frustum coarse LODs + visible AVIF textures for fast first paint while
 *   streaming out-of-frustum blocks & high-LOD geometry pages silently in the background.
 * - 10-bit AVIF high (q=80) wire compression transcoded on the GPU by MIT DirectXTex/Betsy Compute into hardware
 *   BC7/BC5/BC4 VRAM textures (~220-270 MiB total texture VRAM for the entire 6x6 city).
 * - Lazy Scheme S GI Mesh SDF: 0 bytes downloaded at startup; toggle GI on to stream SDF on demand.
 * - Dynamic camera-nearest 12-light Local Light VSM pool over 1,549 city lamp fixtures, Central Park
 *   GPU GroundCover lawn replacing 1.62M static grass tris, and 672-tree Japanese_Maple Octahedral
 *   Impostors.
 */

import {
  type CloudQuality,
  type CookedModelImpostorBinding,
  FirstPersonControls,
  GroundCoverLayer,
  GroundCoverSurface,
  OrbitControls,
  PerspectiveCamera,
  PointLight,
  type PrebakedOctahedralImpostorLayer,
  Renderer,
  Scene,
  type StandardMaterial,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  WEATHER_PRESETS,
  type WeatherPresetId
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
  | "park-skyline-hero"
  | "downtown-avenue"
  | "park-walkway"
  | "sheleg-canyon"
  | "skyline-aerial"
  | "intersection-night";

type CityMoodId = "golden-dusk" | "sunny-day" | "neon-night" | "rainy-night";
type NavMode = "orbit" | "walk";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

interface LampAnchor {
  readonly kind: "lamppost" | "sconce" | "tube" | "spot" | "signal";
  readonly pos: readonly [number, number, number];
}

interface EmeraldOfflineMeta {
  readonly schema: string;
  readonly releaseId: string;
  readonly imageQuality: string;
  readonly foliageMaterialIndices: readonly number[];
  readonly emissiveMaterialIndices: readonly number[];
  readonly roadMaterialIndices: readonly number[];
  readonly glassMaterialIndices: readonly number[];
  readonly parkGrassMaterialIndices: readonly number[];
  readonly impostorByModel: Readonly<Record<string, CookedModelImpostorBinding>>;
  readonly lampAnchors: readonly LampAnchor[];
  readonly viewpoints: readonly ViewpointSpec[];
  readonly stats: {
    readonly worldSizeMeters: number;
    readonly uniqueMeshes: number;
    readonly totalInstances: number;
    readonly uniqueTriangles: number;
    readonly instancedTriangles: number;
    readonly activeMaterials: number;
    readonly cookedModels: number;
    readonly cookedPlacements: number;
    readonly cookedImages: number;
    readonly shards: number;
    readonly startupIndexBytes: number;
    readonly geoPagesBytes: number;
    readonly bootstrapGeoBytes: number;
    readonly meshSdfBytes: number;
    readonly queryBytes: number;
    readonly imageBytes: number;
    readonly metadataBytes: number;
    readonly totalReleasePhysicalBytes: number;
    readonly playableNoSdfBytes: number;
    readonly impostorGzipBytes: number;
    readonly groundCoverGzipBytes: number;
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

interface BakedGroundCoverMeta {
  readonly surface: {
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
    readonly gridWidth: number;
    readonly gridHeight: number;
    readonly heightOffset: number;
    readonly heightBytes: number;
    readonly densityWidth: number;
    readonly densityHeight: number;
    readonly densityOffset: number;
    readonly densityBytes: number;
    readonly albedoWidth: number;
    readonly albedoHeight: number;
    readonly albedoOffset: number;
    readonly albedoBytes: number;
  };
}

const COOKED_BASE = new URL("/__emerald-square-cooked/", location.href).href;
const query = new URLSearchParams(location.search);
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.near = 0.25;
camera.far = 2200;

const abort = new AbortController();
const loader = new ExampleLoadingScreen({
  name: "Emerald Square 6×6",
  mode: "cooked",
  scene: () => scene
});
const panel = new ExampleDebugPanel({ title: "Emerald Square 6×6", subtitle: "537m 开放世界都市 · 线上流式展示" });

const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 2.0;
orbit.maxDistance = 420;
orbit.maxPolarAngle = Math.PI * 0.495;

const walk = new FirstPersonControls(camera, canvas);
walk.enabled = false;
walk.movementSpeed = 14.0;
walk.lookSpeed = 0.14;
walk.dampingFactor = 0.28;
walk.enableSpeedWheel = true;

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

// Refined AAA showcase viewpoints (full Sheleg spire framing + low Park lawn close-up + full 6x6 aerial)
const DEFAULT_VIEWPOINTS: readonly ViewpointSpec[] = [
  {
    id: "park-skyline-hero",
    label: "中央公园 · 摩天大楼天际线",
    eye: [30.0, 5.2, 74.0],
    target: [-14.0, 26.0, -28.0],
    fov: 54
  },
  {
    id: "downtown-avenue",
    label: "中轴大道 · 商业街景",
    eye: [0.0, 3.4, 118.0],
    target: [0.0, 14.0, -45.0],
    fov: 50
  },
  {
    id: "park-walkway",
    label: "翡翠草坪 · 公园近景",
    eye: [-56.0, 1.45, 58.0],
    target: [-32.0, 2.2, 34.0],
    fov: 52
  },
  {
    id: "sheleg-canyon",
    label: "高楼峡谷 · 街角仰视",
    eye: [-76.75, 2.8, 12.0],
    target: [-32.0, 36.0, -38.0],
    fov: 54
  },
  {
    id: "skyline-aerial",
    label: "全城鸟瞰 · 6×6 开放世界",
    eye: [195.0, 108.0, 205.0],
    target: [-5.0, 16.0, -10.0],
    fov: 48
  },
  {
    id: "intersection-night",
    label: "十字路口 · 霓虹雨夜视角",
    eye: [76.75, 2.5, 6.0],
    target: [28.0, 6.5, -26.0],
    fov: 52
  }
];

let cityMeta: EmeraldOfflineMeta | null = null;
const viewpoints: readonly ViewpointSpec[] = DEFAULT_VIEWPOINTS;
let selectedViewpoint: ViewpointId = "park-skyline-hero";
let selectedMood: CityMoodId = "golden-dusk";
let navMode: NavMode = "orbit";
let weatherPlaying = true;
let dayCycleEnabled = false;
let giEnabled = query.get("gi") === "1";
let giProfile: "performance" | "quality" = query.get("gi") === "quality" ? "quality" : "performance";
let localLightsEnabled = query.get("localLights") !== "0";
let localShadowsEnabled = query.get("localShadows") !== "0";
let emissiveScaleOverride = 1.0;

const foliageMaterials: StandardMaterial[] = [];
const emissiveEntries: Array<{ mat: StandardMaterial; baseRgb: readonly [number, number, number] }> = [];
const groundCoverLayers: GroundCoverLayer[] = [];

// Dynamic camera-nearest Local Light VSM pool (10 PointLights over 1,549 city lamp fixtures)
const LOCAL_LIGHT_POOL_SIZE = 10;
const LOCAL_SHADOW_CASTERS = 3;
const lightPool: PointLight[] = [];
let lampAnchors: readonly LampAnchor[] = [];
let lastLightPoolCamera: [number, number, number] = [Infinity, Infinity, Infinity];
let currentNightLightFactor = 0.72;
let statusPre: HTMLPreElement | null = null;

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
  console.error("[emerald-square]", error);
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
  if (cut) {
    lastLightPoolCamera = [Infinity, Infinity, Infinity];
    updateNearestLocalLights(true);
    renderer?.invalidateTemporalHistory();
  }
  panel.invalidate();
}

function setViewpoint(id: ViewpointId): void {
  const spec = viewpoints.find((v) => v.id === id) ?? viewpoints[0];
  if (!spec) return;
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
      camera.position.x + fwd.x * 22,
      camera.position.y + fwd.y * 22,
      camera.position.z + fwd.z * 22
    );
    orbit.reset();
  }
  const hint = document.getElementById("hint");
  if (hint) {
    hint.textContent = walk.enabled
      ? "点击画面捕获鼠标 · WASD 飞行/漫步 · Q/E 升降 · Shift 加速 · 1–6 切机位 · F 切环绕"
      : "拖动环绕 · 滚轮缩放 · 1–6 切机位 · F 切漫步/环绕 · H 隐藏 HUD";
  }
  panel.invalidate();
}

function computeNightFactorFromTime(hour: number): number {
  const h = ((hour % 24) + 24) % 24;
  if (h >= 18.6 || h <= 5.6) return 1.0;
  if (h >= 8.0 && h <= 16.0) return 0.0;
  if (h > 16.0 && h < 18.6) {
    const t = (h - 16.0) / (18.6 - 16.0);
    return t * t * (3 - 2 * t);
  }
  const t = 1 - (h - 5.6) / (8.0 - 5.6);
  return t * t * (3 - 2 * t);
}

function syncEmissiveAndLightsWithTime(): void {
  const hour = scene.weather.timeOfDay;
  const night = computeNightFactorFromTime(hour);
  currentNightLightFactor = night;
  // Smoothly blend emissive window/lamp intensity: 0.25x daytime -> ~6.5x golden dusk -> ~12.5x night
  // (amplifies NVIDIA ORCA EmeraldSquare_Dusk.pyscene `emissiveFactor *= 5` for rich AgX + Bloom night glow)
  const emMult = (0.22 + night * 12.2) * emissiveScaleOverride;
  for (const entry of emissiveEntries) {
    entry.mat.emissive_factor.set(
      entry.baseRgb[0] * emMult,
      entry.baseRgb[1] * emMult,
      entry.baseRgb[2] * emMult
    );
  }
  updateNearestLocalLights(false);
}

function initLocalLightPool(): void {
  if (lightPool.length > 0) return;
  for (let i = 0; i < LOCAL_LIGHT_POOL_SIZE; i++) {
    const light = new PointLight();
    light.position.set(0, -100, 0);
    light.color.setRGB(1.0, 0.72, 0.36);
    light.intensity = 0;
    light.distance = 26;
    light.radius = 0.16;
    light.near_clip_distance = 0.15;
    light.casts_shadow = i < LOCAL_SHADOW_CASTERS && localShadowsEnabled;
    light.updateMatrices();
    light.notifyChanged();
    scene.add(light);
    lightPool.push(light);
  }
}

function updateNearestLocalLights(forceReassign: boolean): void {
  if (lightPool.length === 0 || lampAnchors.length === 0) return;
  const cx = camera.position.x;
  const cy = camera.position.y;
  const cz = camera.position.z;
  const dx = cx - lastLightPoolCamera[0];
  const dy = cy - lastLightPoolCamera[1];
  const dz = cz - lastLightPoolCamera[2];
  const movedFar = dx * dx + dy * dy + dz * dz > 144; // > 12m move triggers pool refresh

  const activeScale = localLightsEnabled ? currentNightLightFactor : 0;
  if (activeScale <= 0.01) {
    for (const light of lightPool) {
      if (light.intensity !== 0) {
        light.intensity = 0;
        light.casts_shadow = false;
        light.notifyChanged();
      }
    }
    return;
  }

  if (!forceReassign && !movedFar) {
    // Only update intensity scaling when time-of-day changes
    for (let i = 0; i < lightPool.length; i++) {
      const l = lightPool[i]!;
      const baseInt = (l as unknown as { __baseIntensity?: number }).__baseIntensity ?? 36;
      const targetInt = baseInt * activeScale;
      if (Math.abs(l.intensity - targetInt) > 0.25) {
        l.intensity = targetInt;
        l.casts_shadow = i < LOCAL_SHADOW_CASTERS && localShadowsEnabled;
        l.notifyChanged();
      }
    }
    return;
  }

  lastLightPoolCamera = [cx, cy, cz];

  // Prioritize tall street lampposts & wall sconces within 110m of the camera
  const candidates: Array<{ anchor: LampAnchor; score: number }> = [];
  for (let i = 0; i < lampAnchors.length; i++) {
    const a = lampAnchors[i]!;
    if (a.kind === "signal") continue;
    const ax = a.pos[0] - cx;
    const ay = a.pos[1] - cy;
    const az = a.pos[2] - cz;
    const d2 = ax * ax + ay * ay + az * az;
    if (d2 > 130 * 130) continue;
    // Slight preference for street lampposts over tiny tube lights for cleaner city wash
    const weight = a.kind === "lamppost" ? 0.72 : a.kind === "sconce" ? 0.92 : 1.15;
    candidates.push({ anchor: a, score: d2 * weight });
  }
  candidates.sort((a, b) => a.score - b.score);

  // Pick spatially separated nearest fixtures (>= 6m apart) so lights cover the street evenly
  const chosen: LampAnchor[] = [];
  for (const c of candidates) {
    if (chosen.length >= LOCAL_LIGHT_POOL_SIZE) break;
    const p = c.anchor.pos;
    let tooClose = false;
    for (const prev of chosen) {
      const px = p[0] - prev.pos[0];
      const pz = p[2] - prev.pos[2];
      if (px * px + pz * pz < 36) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) chosen.push(c.anchor);
  }

  for (let i = 0; i < LOCAL_LIGHT_POOL_SIZE; i++) {
    const light = lightPool[i]!;
    const anchor = chosen[i];
    if (!anchor) {
      light.intensity = 0;
      light.casts_shadow = false;
      light.notifyChanged();
      continue;
    }
    const isLamp = anchor.kind === "lamppost";
    const isSconce = anchor.kind === "sconce";
    const baseInt = isLamp ? 88 : isSconce ? 46 : 32;
    const range = isLamp ? 34 : isSconce ? 24 : 20;
    const rgb: readonly [number, number, number] = isLamp
      ? [1.0, 0.72, 0.36]
      : isSconce
        ? [1.0, 0.64, 0.28]
        : [0.96, 0.84, 0.66];

    light.position.set(anchor.pos[0], anchor.pos[1], anchor.pos[2]);
    light.color.setRGB(rgb[0], rgb[1], rgb[2]);
    light.intensity = baseInt * activeScale;
    (light as unknown as { __baseIntensity?: number }).__baseIntensity = baseInt;
    light.distance = range;
    light.radius = isLamp ? 0.18 : 0.12;
    light.casts_shadow = i < LOCAL_SHADOW_CASTERS && localShadowsEnabled;
    light.updateMatrices();
    light.notifyChanged();
  }
}

function resolveMoodId(raw: string | null): CityMoodId {
  if (raw === "sunny-day" || raw === "neon-night" || raw === "rainy-night") return raw;
  return "golden-dusk";
}

function applyCityMood(mood: CityMoodId): void {
  selectedMood = mood;
  // Autumn Equinox (dayOfYear=265) at NYC latitude 40.7N puts golden sunset right at ~17:35–18:00!
  scene.weather.setAstronomy({ latitudeDeg: 40.7, dayOfYear: 265, northAzimuthDeg: 18 });
  scene.weather.clearSliderOverrides();
  const baseClouds = query.get("clouds") === "1"; // keep 64^3 clouds off by default for crisp 60+ FPS; toggleable in panel
  if (mood === "golden-dusk") {
    scene.weather.configure({
      timeSpeed: dayCycleEnabled ? 900 : 0,
      cloudsEnabled: baseClouds,
      fogEnabled: false,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      syncFoliageWind: true,
      windSpeed: 3.4
    });
    scene.weather.setPreset("goldenDusk", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(17.52);
    scene.postProcess.set({
      colorGrading: { toneMapping: "agx", contrast: 1.08, saturation: 1.14, vibrance: 0.14, temperature: 0.08 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.065, threshold: 1.15 }
    });
    renderer?.setScreenSpaceReflectionsSettings({ enabled: query.get("sssr") === "1" });
  } else if (mood === "sunny-day") {
    scene.weather.configure({
      timeSpeed: dayCycleEnabled ? 900 : 0,
      cloudsEnabled: baseClouds,
      fogEnabled: false,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      syncFoliageWind: true,
      windSpeed: 2.8
    });
    scene.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(15.2);
    scene.postProcess.set({
      colorGrading: { toneMapping: "agx", contrast: 1.06, saturation: 1.09, vibrance: 0.11, temperature: 0.02 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.032, threshold: 1.55 }
    });
    renderer?.setScreenSpaceReflectionsSettings({ enabled: query.get("sssr") === "1" });
  } else if (mood === "neon-night") {
    scene.weather.configure({
      timeSpeed: dayCycleEnabled ? 900 : 0,
      cloudsEnabled: false,
      fogEnabled: false,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      syncFoliageWind: true,
      windSpeed: 2.4
    });
    scene.weather.setPreset("moonlitNight", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(20.6);
    scene.postProcess.set({
      colorGrading: { toneMapping: "agx", contrast: 1.10, saturation: 1.16, vibrance: 0.16, temperature: -0.05 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.085, threshold: 0.95 }
    });
    renderer?.setScreenSpaceReflectionsSettings({ enabled: query.get("sssr") === "1" });
  } else {
    // rainy-night: W5 rain + W7 wet asphalt puddles + SSSR skyline/neon reflections!
    scene.weather.configure({
      timeSpeed: dayCycleEnabled ? 900 : 0,
      cloudsEnabled: false,
      fogEnabled: false,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: true,
      surfaceWeatherEnabled: true,
      syncFoliageWind: true,
      windSpeed: 6.5
    });
    scene.weather.setPreset("lightRain", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(19.65);
    scene.postProcess.set({
      colorGrading: { toneMapping: "agx", contrast: 1.11, saturation: 1.16, vibrance: 0.16, temperature: -0.06 },
      bloom: { enabled: true, mode: "scatter", intensity: 0.095, threshold: 0.90 }
    });
    renderer?.setScreenSpaceReflectionsSettings({ enabled: true, strength: 0.95, maxRoughness: 0.62 });
  }
  syncEmissiveAndLightsWithTime();
  renderer?.resetExposure();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function mountParkGroundCover(gcMeta: BakedGroundCoverMeta, gcBuf: ArrayBuffer): void {
  const s = gcMeta.surface;
  const densityData = new Uint8Array(gcBuf, s.densityOffset, s.densityBytes);
  const albedoData = new Uint8Array(gcBuf, s.albedoOffset, s.albedoBytes);

  // Use exact analytical flat ground surface at y=0.005m (zero heightmap texture overhead, exact (0,1,0) normals)
  scene.groundCoverSurface = GroundCoverSurface.flat({
    y: 0.005,
    sizeX: s.sizeX,
    sizeZ: s.sizeZ,
    centerX: s.originX + s.sizeX * 0.5,
    centerZ: s.originZ + s.sizeZ * 0.5,
    groundColor: [0.055, 0.095, 0.028],
    densityMap: { width: s.densityWidth, height: s.densityHeight, data: densityData },
    albedoMap: { width: s.albedoWidth, height: s.albedoHeight, data: albedoData }
  });

  // Layer 1: Dense lush Central Park grass blades (replaces 1.62M-tri Grass_HighPoly_24!)
  const manicuredLawn = new GroundCoverLayer({
    name: "park_manicured_lawn",
    densityChannel: 0,
    cellSize: 0.12,
    bladesPerCell: 4,
    maxDistance: 54,
    fadeStartDistance: 38,
    lodDistance: 20,
    bladeWidth: 0.026,
    bladeHeight: 0.28,
    heightRandomness: 0.42,
    leanMin: 0.10,
    leanMax: 0.36,
    curveFactor: 0.56,
    clumpScale: 2.0,
    clumpStrength: 0.52,
    distanceWidening: 1.85,
    minSlopeCos: 0.5,
    minDensity: 0.06,
    seed: 401,
    baseColor: [0.018, 0.045, 0.008],
    tipColor: [0.105, 0.185, 0.032],
    clumpColor: [0.155, 0.195, 0.042],
    subsurfaceColor: [0.34, 0.64, 0.10],
    subsurfaceWeight: 0.44,
    subsurfacePower: 7.5,
    subsurfaceThickness: 0.28,
    roughness: 0.46,
    windStrength: 0.08,
    windFlutter: 0.16,
    rootAo: 0.24,
    rootColorBlend: 0.32,
    rootNormalBlend: 0.52
  });
  scene.addGroundCoverLayer(manicuredLawn);
  groundCoverLayers.push(manicuredLawn);

  // Layer 2: Taller sunlit park meadow grass accents in lush patches
  const lushTufts = new GroundCoverLayer({
    name: "park_lush_accent",
    densityChannel: 1,
    cellSize: 0.18,
    bladesPerCell: 2,
    maxDistance: 42,
    fadeStartDistance: 28,
    lodDistance: 16,
    bladeWidth: 0.028,
    bladeHeight: 0.38,
    heightRandomness: 0.44,
    leanMin: 0.14,
    leanMax: 0.44,
    curveFactor: 0.64,
    clumpScale: 1.7,
    clumpStrength: 0.58,
    distanceWidening: 1.75,
    minSlopeCos: 0.5,
    minDensity: 0.08,
    seed: 709,
    baseColor: [0.022, 0.052, 0.010],
    tipColor: [0.130, 0.210, 0.038],
    clumpColor: [0.195, 0.205, 0.048],
    subsurfaceColor: [0.38, 0.68, 0.11],
    subsurfaceWeight: 0.46,
    subsurfacePower: 7.5,
    subsurfaceThickness: 0.30,
    roughness: 0.44,
    windStrength: 0.10,
    windFlutter: 0.20,
    rootAo: 0.22,
    rootColorBlend: 0.28,
    rootNormalBlend: 0.48
  });
  scene.addGroundCoverLayer(lushTufts);
  groundCoverLayers.push(lushTufts);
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
  const refinement = renderer?.sceneRefinementEvidence(scene) ?? null;
  const startupEv = cooked?.startupEvidence() ?? null;
  const resEv = renderer?.resolutionEvidence() ?? null;
  const texEv = renderer?.graphics.texture_residency_if_created?.evidence() ?? null;
  return {
    mood: selectedMood,
    viewpoint: selectedViewpoint,
    navMode,
    timeOfDay: Number(scene.weather.timeOfDay.toFixed(2)),
    settled,
    failedMessage,
    firstFrameMs: firstFrameMs === null ? null : Math.round(firstFrameMs),
    settledMs: settledMs === null ? null : Math.round(settledMs),
    fps: Number(smoothedFps.toFixed(1)),
    renderScale: resEv?.renderScale ?? null,
    giEnabled,
    giProfile,
    localLightsEnabled,
    localShadowsEnabled,
    activeLocalLights: lightPool.filter((l) => l.intensity > 0.01).length,
    refinementPhase: refinement?.phase ?? null,
    refinement,
    geoStreaming: renderer?.geometryStreamingStatus(scene) ?? null,
    initEvidence: renderer?.device
      ? (() => {
          const ie = renderer.initializationEvidence(scene);
          return {
            bootstrapShading: ie.bootstrapShading,
            firstFullMaterialCompletedAtMs: ie.firstFullMaterialCompletedAtMs,
            streaming: ie.streaming
          };
        })()
      : null,
    startupEvidence: startupEv,
    textureResidency: texEv
      ? {
          residentTextureCount: texEv.residentTextureCount,
          pendingTextureCount: texEv.pendingTextureCount
        }
      : null,
    assetBudget: cityMeta
      ? {
          worldSizeMeters: cityMeta.stats.worldSizeMeters,
          uniqueTriangles: cityMeta.stats.uniqueTriangles,
          instancedTriangles: cityMeta.stats.instancedTriangles,
          cookedImages: cityMeta.stats.cookedImages,
          imageMiB: Number((cityMeta.stats.imageBytes / 1048576).toFixed(2)),
          geoPagesMiB: Number((cityMeta.stats.geoPagesBytes / 1048576).toFixed(2)),
          bootstrapGeoMiB: Number((cityMeta.stats.bootstrapGeoBytes / 1048576).toFixed(2)),
          startupIndexKiB: Number((cityMeta.stats.startupIndexBytes / 1024).toFixed(1)),
          playableNoSdfMiB: Number((cityMeta.stats.playableNoSdfBytes / 1048576).toFixed(2)),
          lazyMeshSdfMiB: Number((cityMeta.stats.meshSdfBytes / 1048576).toFixed(2)),
          impostorMiB: Number((cityMeta.stats.impostorGzipBytes / 1048576).toFixed(2)),
          groundCoverKiB: Number((cityMeta.stats.groundCoverGzipBytes / 1024).toFixed(1))
        }
      : null
  };
}

function setupPanel(): void {
  const directorFolder = panel.group("场景", "导演台 · 机位与氛围", true);
  panel.bind(directorFolder, {
    label: "都市氛围预设",
    read: () => selectedMood,
    write: (v) => applyCityMood(v as CityMoodId),
    options: {
      options: {
        "1 · 黄金黄昏 · 华灯初上 (默认)": "golden-dusk",
        "2 · 晴朗午后 · 曼哈顿阳光": "sunny-day",
        "3 · 霓虹都市 · 深夜灯海": "neon-night",
        "4 · 湿滑雨夜 · SSSR 霓虹倒影": "rainy-night"
      }
    }
  });
  panel.bind(directorFolder, {
    label: "精选机位 (1–6)",
    read: () => selectedViewpoint,
    write: (v) => setViewpoint(v as ViewpointId),
    options: {
      options: {
        "1 · 中央公园 · 摩天大楼天际线": "park-skyline-hero",
        "2 · 中轴大道 · 商业街景": "downtown-avenue",
        "3 · 翡翠草坪 · 公园近景": "park-walkway",
        "4 · 高楼峡谷 · 街角仰视": "sheleg-canyon",
        "5 · 全城鸟瞰 · 6×6 开放世界": "skyline-aerial",
        "6 · 十字路口 · 霓虹雨夜视角": "intersection-night"
      }
    }
  });
  panel.bind(directorFolder, {
    label: "操控模式 (F)",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "环绕观察 (Orbit)": "orbit", "自由飞行漫步 (WASD)": "walk" } }
  });
  panel.bind(directorFolder, {
    label: "一天时刻 (h)",
    read: () => Number(scene.weather.timeOfDay.toFixed(2)),
    write: (v) => {
      scene.weather.setTimeOfDay(v);
      syncEmissiveAndLightsWithTime();
    },
    options: { min: 0, max: 23.95, step: 0.05 }
  });
  panel.bind(directorFolder, {
    label: "昼夜自动流转",
    read: () => dayCycleEnabled,
    write: (v) => {
      dayCycleEnabled = v;
      scene.weather.configure({ timeSpeed: v ? 900 : 0 });
    }
  });
  panel.bind(directorFolder, {
    label: "窗灯自发光倍率",
    read: () => emissiveScaleOverride,
    write: (v) => {
      emissiveScaleOverride = v;
      syncEmissiveAndLightsWithTime();
    },
    options: { min: 0.2, max: 2.5, step: 0.05 }
  });
  panel.bind(directorFolder, {
    label: "公园 GPU 动态草坪",
    read: () => groundCoverLayers.some((l) => l.enabled),
    write: (v) => { for (const l of groundCoverLayers) l.enabled = v; }
  });

  // 光照：Scheme S GI（懒加载 Mesh SDF）、SSSR、局部光 VSM、XeGTAO
  const fxFolder = panel.group("光照", "GI (按需流式) · 局部光 VSM · SSSR · AO", true);
  panel.bind(fxFolder, {
    label: "Scheme S GI (按需拉取 SDF)",
    read: () => giEnabled,
    write: (v) => {
      giEnabled = v;
      renderer?.setGlobalIlluminationSettings(
        globalIlluminationSettings(v ? { enabled: true, profile: giProfile } : { enabled: false })
      );
    }
  });
  panel.bind(fxFolder, {
    label: "GI 质量档",
    read: () => giProfile,
    write: (v) => {
      giProfile = v as "performance" | "quality";
      if (giEnabled) {
        renderer?.setGlobalIlluminationSettings(globalIlluminationSettings({ enabled: true, profile: giProfile }));
      }
    },
    options: { options: { "性能 (Performance)": "performance", "画质 (Quality)": "quality" } }
  });
  panel.bind(fxFolder, {
    label: "最近 10 盏动态路灯",
    read: () => localLightsEnabled,
    write: (v) => {
      localLightsEnabled = v;
      updateNearestLocalLights(true);
    }
  });
  panel.bind(fxFolder, {
    label: "路灯局部 VSM 软阴影",
    read: () => localShadowsEnabled,
    write: (v) => {
      localShadowsEnabled = v;
      renderer?.setVsmSettings({ localShadowsEnabled: v });
      updateNearestLocalLights(true);
    }
  });
  panel.bind(fxFolder, {
    label: "SSSR 屏幕空间反射",
    read: () => renderer?.screenSpaceReflectionsSettings.enabled ?? false,
    write: (v) => { renderer?.setScreenSpaceReflectionsSettings({ enabled: v }); }
  });
  panel.bind(fxFolder, {
    label: "XeGTAO 环境遮蔽",
    read: () => renderer?.ambientOcclusionSettings.enabled ?? true,
    write: (v) => { renderer?.setAmbientOcclusionSettings({ enabled: v }); }
  });

  // 天气进阶
  const envFolder = panel.group("环境", "动态天空 · 体积云雾 · 雨雪", false);
  panel.bind(envFolder, {
    label: "64³ 体积积云 (W3)",
    read: () => scene.weather.snapshot().controls.cloudsEnabled,
    write: (v) => { scene.weather.configure({ cloudsEnabled: v }); }
  });
  panel.bind(envFolder, {
    label: "云质量档",
    read: () => scene.weather.snapshot().controls.cloudQuality,
    write: (v) => { scene.weather.configure({ cloudQuality: v as CloudQuality }); },
    options: { options: { 性能: "performance", 均衡: "balanced", 高质量: "quality" } }
  });
  panel.bind(envFolder, {
    label: "Froxel 体积雾 (W2)",
    read: () => scene.weather.snapshot().controls.fogEnabled,
    write: (v) => { scene.weather.configure({ fogEnabled: v }); }
  });
  panel.bind(envFolder, {
    label: "雨雪粒子 (W5)",
    read: () => scene.weather.snapshot().controls.precipitationEnabled,
    write: (v) => { scene.weather.configure({ precipitationEnabled: v }); }
  });
  panel.bind(envFolder, {
    label: "地表潮湿积水 (W7)",
    read: () => scene.weather.snapshot().controls.surfaceWeatherEnabled,
    write: (v) => { scene.weather.configure({ surfaceWeatherEnabled: v }); }
  });
  panel.bind(envFolder, {
    label: "风速 (m/s)",
    read: () => scene.weather.snapshot().controls.windSpeed ?? WEATHER_PRESETS[scene.weather.preset as WeatherPresetId].wind.speedMetersPerSecond,
    write: (v) => { scene.weather.configure({ windSpeed: v }); },
    options: { min: 0, max: 20, step: 0.5 }
  });

  // 后处理与几何输出
  const outFolder = panel.group("后处理", "FSR3 超分 · 树冠 Impostor", false);
  panel.bind(outFolder, {
    label: "FSR3 / TAA 抗锯齿",
    read: () => renderer?.fsr3_enabled ?? true,
    write: (v) => {
      if (!renderer) return;
      renderer.fsr3_enabled = v;
      renderer.temporal_jitter_enabled = v;
      renderer.invalidateTemporalHistory();
    }
  });
  panel.bind(outFolder, {
    label: "渲染缩放 (FSR3)",
    read: () => String(renderer?.resolutionEvidence().renderScale ?? 0.75),
    write: (v) => {
      const s = Number(v);
      if (renderer && Number.isFinite(s) && s > 0 && s <= 1) renderer.setResolutionScale(s);
    },
    options: { options: { "原生 AA (1.00×)": "1", "质量超分 (0.75×)": "0.75", "平衡超分 (0.67×)": "0.67" } }
  });
  panel.bind(outFolder, {
    label: "行道树 Impostor 像素阈值",
    read: () => scene.impostorSwitchPixels,
    write: (v) => { scene.impostorSwitchPixels = v; },
    options: { min: 0, max: 480, step: 10 }
  });

  mountPostProcessControls({ panel, renderer: () => renderer, scene: () => scene });

  const diagFolder = panel.group("诊断", "线上流式与资源账本", false);
  statusPre = document.createElement("pre");
  statusPre.className = "es-status-pre";
  statusPre.textContent = "等待 Emerald Square 6×6 资产就绪…";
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
  const initialAo = query.get("ao") !== "0";
  const initialSssr = query.get("sssr") === "1";

  // Position initial camera before GPU init so ReleaseStartupIndex prewarm uses the exact startup frustum.
  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "park-skyline-hero";
  camera.aspect = Math.max(1, Math.round(window.innerWidth)) / Math.max(1, Math.round(window.innerHeight));
  setViewpoint(viewpoints.some((v) => v.id === initialCamera) ? initialCamera : "park-skyline-hero");

  // Overlap immutable release catalog + startup index + initial frustum prefetch and lightweight
  // offline city/impostor/ground-cover fetches directly with WebGPU device initialization (~3.0 s).
  const fetchJson = async <T>(file: string): Promise<T> => {
    const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
    if (!res.ok) {
      throw new Error(
        `未找到离线资产 ${file} (HTTP ${res.status})，请先执行 npm --prefix examples run prepare:emerald-square`
      );
    }
    return (await res.json()) as T;
  };
  const offlineAssetsPromise = Promise.all([
    fetchJson<EmeraldOfflineMeta>("emerald-square-meta.json"),
    fetchJson<PrebakedImpostorAtlasMeta>("impostors-meta.json"),
    fetchGzipArrayBuffer(new URL("impostors-atlas.bin.gz", COOKED_BASE).href, abort.signal),
    fetchJson<BakedGroundCoverMeta>("ground-cover-baked.json"),
    fetchGzipArrayBuffer(new URL("ground-cover-baked.bin.gz", COOKED_BASE).href, abort.signal)
  ]).then(([meta, impostorMeta, impostorBuf, gcMeta, gcBuf]) => ({
    meta,
    impostorMeta,
    impostorBuf,
    gcMeta,
    gcBuf
  }));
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
  const closePreloadedRelease = () => {
    void preloadedRelease.then((source) => source.close(), () => undefined);
  };

  renderer = new Renderer({
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    renderScale: initialRenderScale,
    enableVsm: true,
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
      enabled: initialAo,
      strength: 1.0,
      radiusMeters: 1.35
    },
    screenSpaceReflections: { enabled: initialSssr, strength: 0.8, maxRoughness: 0.5 },
    globalIllumination: globalIlluminationSettings(
      giEnabled ? { enabled: true, profile: giProfile } : { enabled: false }
    ),
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  await loader.initialize(renderer, { context });
  if (closed) {
    closePreloadedRelease();
    return;
  }
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  void renderer.device.lost.then((info) => {
    if (!closed) fail(new Error(`WebGPU 设备丢失：${info.message}`));
  });

  updateViewportSize();
  scene.postProcess.set({
    colorGrading: { toneMapping: "agx", contrast: 1.07, saturation: 1.12, vibrance: 0.12, temperature: 0.06 },
    filmFinish: { vignetteIntensity: 0.11, dithering: true },
    localExposure: {
      enabled: query.get("localExposure") !== "0",
      highlightContrast: 0.85,
      shadowContrast: 0.88,
      detailStrength: 1.10
    },
    bloom: {
      enabled: query.get("bloom") !== "0",
      mode: "scatter",
      intensity: 0.055,
      threshold: 1.25
    }
  });
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = scene.postProcess.bloom.enabled;
  renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
  renderer.setVsmSettings({
    dirtyPageBudget: 16,
    shadowLodErrorTexels: 5.0,
    clipSelectionBias: 1.8,
    separateStaticDynamicCache: true,
    alphaTestedShadowMaxDistance: 65,
    alphaTestedLodErrorScale: 4.5,
    localShadowsEnabled,
    localShadowFilterMode: "soft-pcss",
    localShadowNormalBias: 1.35
  });
  renderer.packed_visibility_sse_threshold = 4.0;
  renderer.packed_visibility_motion_sse_scale = 1.6;

  disposeDevTools = await mountDemoDevTools(renderer);
  if (closed) {
    closePreloadedRelease();
    return;
  }

  // Step 1: Await already-in-flight city metadata + Japanese_Maple impostor + Park GroundCover fetches
  const offlineAssets = await loader.task(
    "assets",
    "拉取 6×6 都市元数据、行道树 Impostor 与中央公园地被包",
    () => offlineAssetsPromise
  );
  if (closed) {
    closePreloadedRelease();
    return;
  }

  cityMeta = offlineAssets.meta;
  lampAnchors = cityMeta.lampAnchors;
  initLocalLightPool();
  applyCityMood(resolveMoodId(query.get("mood")));

  await loader.task("materials", "上传行道树 8×8 Impostor 与中央公园 GPU 草坪", () => {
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

    mountParkGroundCover(offlineAssets.gcMeta, offlineAssets.gcBuf);

    scene.impostorSwitchPixels = 340;
    scene.impostorHysteresis = 0.16;
    scene.minInstancePixels = 3.0;
    scene.contactShadows.enabled = "auto";
    scene.contactShadows.maxLocalLights = 0;
  });
  if (closed) {
    closePreloadedRelease();
    return;
  }

  const foliageSet = new Set<number>(cityMeta.foliageMaterialIndices);
  const emissiveSet = new Set<number>(cityMeta.emissiveMaterialIndices);
  const impostorByModel = new Map<number, CookedModelImpostorBinding>(
    Object.entries(cityMeta.impostorByModel).map(([k, v]) => [Number(k), v])
  );

  // Step 2: Open prewarmed immutable Release & attach via frustum-first ReleaseStartupIndex
  cooked = await loadCookedScene(
    renderer,
    scene,
    COOKED_BASE,
    abort.signal,
    () => {},
    384 * 1024 * 1024,
    (materials, materialIndex) => {
      for (const mat of materials) {
        if (materialIndex !== undefined && foliageSet.has(materialIndex)) {
          mat.translucency_color.set(0.45, 0.62, 0.16, 1);
          mat.translucency_weight = 0.45;
          mat.subsurface_power = 7.0;
          mat.subsurface_thickness = 0.28;
          foliageMaterials.push(mat);
        }
        if (materialIndex !== undefined && emissiveSet.has(materialIndex)) {
          const baseRgb: readonly [number, number, number] = [
            mat.emissive_factor.r,
            mat.emissive_factor.g,
            mat.emissive_factor.b
          ];
          const emMult = (0.22 + currentNightLightFactor * 7.8) * emissiveScaleOverride;
          mat.emissive_factor.set(baseRgb[0] * emMult, baseRgb[1] * emMult, baseRgb[2] * emMult);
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

  // Render loop starts immediately so bootstrapShading paints first interactive frames right away!
  const perfCapture = createPerformanceCapture({
    getRenderer: () => renderer,
    isReady: () => Boolean(renderer && renderer.frame_count > 5 && !renderer.sceneUsesBootstrapShading(scene)),
    isDisposed: () => closed,
    hasFailed: () => failedMessage !== null,
    report,
    isPlaying: () => weatherPlaying,
    timeSeconds: () => (performance.now() - bootStartedAt) / 1000,
    cloudsEnabled: () => scene.weather.snapshot().controls.cloudsEnabled
  });

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (navMode === "walk") walk.update(delta);
      else orbit.update();
      camera.update();
      if (weatherPlaying) {
        scene.weather.update(delta);
        if (dayCycleEnabled) syncEmissiveAndLightsWithTime();
      }
      updateNearestLocalLights(false);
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
    if (firstFrameMs === null) {
      firstFrameMs = now - bootStartedAt;
    }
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
    __emeraldSquare: {
      report,
      setViewpoint: (id: ViewpointId) => setViewpoint(id),
      setMood: (m: CityMoodId) => applyCityMood(m),
      setCamera: (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
        fov?: number,
        cut = true
      ) => setCameraPose(eye, target, fov, cut),
      setGi: (enabled: boolean, profile: "performance" | "quality" = "performance") => {
        giEnabled = enabled;
        giProfile = profile;
        renderer?.setGlobalIlluminationSettings(
          globalIlluminationSettings(enabled ? { enabled: true, profile } : { enabled: false })
        );
      },
      setHudHidden: (hidden: boolean) => document.body.classList.toggle("es-hud-hidden", hidden),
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
  panel.invalidate();

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.key >= "1" && e.key <= "6") {
      const idx = Number(e.key) - 1;
      const vp = viewpoints[idx];
      if (vp) setViewpoint(vp.id);
    } else if (e.key === "f" || e.key === "F") {
      setNavMode(navMode === "orbit" ? "walk" : "orbit");
    } else if (e.key === "h" || e.key === "H") {
      document.body.classList.toggle("es-hud-hidden");
    }
  });
  window.addEventListener("resize", updateViewportSize);
  window.addEventListener("beforeunload", () => { void close(); });
}

void start().catch(fail);
