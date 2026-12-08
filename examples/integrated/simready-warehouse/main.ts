/**
 * NVIDIA Physical AI SimReady Warehouse · Real-Time Ray-Traced-Look High-Performance Showcase.
 *
 * Architecture & RT-like look at high FPS:
 * - Full 7-zone warehouse (96.2m x 63.1m x 12.3m, 22,067 instances, 55.0M instanced tris
 *   from 8.90M game-grade QEM-decimated unique tris, 480 materials, 718 10-bit AVIF VT images -> GPU BC7/BC5/BC4).
 * - Exact 4x3 grid of 12 downward 6m x 6m native RectAreaLights (Heitz SIGGRAPH 2016 LTC GGX)
 *   at Y=7.30m (strictly below the steel roof trusses, 1:1 with Cycles OptiX reference).
 *   Zero direct lights above the trusses: steel roof structure is softly illuminated by real-time
 *   Scheme S GI multi-bounce (with QMC Monte Carlo RectAreaLight tracing in GiSurfaceCache).
 * - BendSSS multi-light screen-space contact shadows (`maxLocalLights: 4`) + directional XeGTAO ground every
 *   pallet slat, box edge, rack foot, and workbench tool.
 * - Glossy-only SSSR (`quarter-rate`, `maxRoughness: 0.36`) + native LTC GGX broad area reflections
 *   deliver Cycles-matched silky merged light pools across the epoxy/concrete floor with zero motion flicker.
 * - EEngine native tone mapper (`toneMapping: "engine"`) + Jimenez Scatter Bloom + FSR3 (0.67x -> native).
 */

import {
  FirstPersonControls,
  PerspectiveCamera,
  RectAreaLight,
  Renderer,
  Scene,
  type StandardMaterial
} from "../../../engine/src/index.ts";
import {
  GLOBAL_ILLUMINATION_DEFAULTS,
  globalIlluminationSettings
} from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import type { ScreenSpaceReflectionResolution } from "../../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts";
import { loadAssetRelease } from "../../../engine/src/loaders/loadAssetRelease.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { DEMO_AUTO_EXPOSURE } from "../../shared/auto-exposure.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { demoDiagnosticExperiment, mountDemoDevTools } from "../../shared/devtools-host.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { mountPostProcessControls } from "../../shared/post-process-controls.ts";
import { createEpoxyFloorMaps, type EpoxyFloorMaps } from "./epoxy-floor-maps.ts";

type ViewpointId =
  | "interior-hero"
  | "forklift-hero"
  | "racks-aisle"
  | "workbench-closeup"
  | "crate-loading"
  | "hall-overview";

type WarehouseMoodId = "rt-daylight" | "sunbeam-volumetric" | "night-shift";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

const COOKED_BASE = new URL("/__simready-warehouse-cooked/", location.href).href;
const query = new URLSearchParams(location.search);
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.near = 0.08;
camera.far = 450;

const abort = new AbortController();
const loader = new ExampleLoadingScreen({
  name: "SimReady Warehouse",
  mode: "cooked",
  scene: () => scene
});
const panel = new ExampleDebugPanel({
  title: "SimReady Warehouse",
  subtitle: "55.0M 实例三角面 · Scheme C 实时类光追展示"
});
panel.element.dataset.example = "simready-warehouse";

const controls = new FirstPersonControls(camera, canvas);
controls.movementSpeed = 6.5;
controls.minMovementSpeed = 0.5;
controls.maxMovementSpeed = 35.0;
controls.lookSpeed = 0.14;
controls.dampingFactor = 0.28;
controls.enableSpeedWheel = true;

// Exact camera viewpoints matching our verified Cycles reference renders (glTF Y-up meters).
const VIEWPOINTS: readonly ViewpointSpec[] = [
  {
    id: "interior-hero",
    label: "1 · 仓储主厅全景（对标 Cycles 光追）",
    eye: [-5.07, 4.70, 88.00],
    target: [-29.07, 1.20, 66.00],
    fov: 50
  },
  {
    id: "forklift-hero",
    label: "2 · 叉车工位 · 漆面与材质特写",
    eye: [-14.69, 2.77, 92.27],
    target: [-10.49, 1.47, 96.47],
    fov: 35
  },
  {
    id: "racks-aisle",
    label: "3 · 蓝橙重型货架通道 · 纵深 GI",
    eye: [-30.16, 1.30, 77.48],
    target: [-30.16, 1.10, 63.48],
    fov: 44
  },
  {
    id: "workbench-closeup",
    label: "4 · 工具工作台 · 接触阴影微距",
    eye: [-55.68, 1.88, 96.35],
    target: [-56.98, 1.03, 95.05],
    fov: 32
  },
  {
    id: "crate-loading",
    label: "5 · 木箱装卸区 · 木纹与柔和投影",
    eye: [-18.32, 2.47, 45.54],
    target: [-22.82, 0.67, 41.04],
    fov: 38
  },
  {
    id: "hall-overview",
    label: "6 · 对角高位俯瞰 · 全局结构",
    eye: [-48.20, 6.20, 46.80],
    target: [-16.00, 1.40, 78.00],
    fov: 52
  }
];

// 4x3 grid of 12 elongated industrial linear LED strip RectAreaLights (1.7m x 7.6m along Z)
// at Y = 8.15m — aligned directly beneath the real ceiling LED housings (Y = 8.60m, 10m bays,
// tubes oriented along Z) so reflections on the epoxy floor match the visible overhead fixtures 1:1.
const HIGHBAY_RECTS: readonly (readonly [number, number, number])[] = [
  [-45.0, 8.15, 52.0],
  [-45.0, 8.15, 70.0],
  [-45.0, 8.15, 88.0],
  [-30.0, 8.15, 52.0],
  [-30.0, 8.15, 70.0],
  [-30.0, 8.15, 88.0],
  [-15.0, 8.15, 52.0],
  [-15.0, 8.15, 70.0],
  [-15.0, 8.15, 88.0],
  [  0.0, 8.15, 52.0],
  [  0.0, 8.15, 70.0],
  [  0.0, 8.15, 88.0]
];

// Single global upward floor-bounce RectAreaLight (74m x 60m at Y = 0.15m pointing +Y,
// unbounded `distance = 0` so LocalLightWorkGenerator routes it through the O(1) global list with
// zero cluster scatter, and every floor pixel at Y <= 0.05m early-outs before LTC evaluation).
// Softly illuminates the steel roof trusses, roof deck, and wall upper bays across the entire
// 96m x 63m warehouse (including outer corners like the workbench and loading dock) with zero hotspots.
const TRUSS_BOUNCE_RECTS: readonly (readonly [number, number, number])[] = [
  [-23.0, 0.15, 70.0]
];

// Single global downward ceiling-deck bounce RectAreaLight (74m x 60m at Y = 10.4m pointing -Y,
// unbounded `distance = 0` via O(1) global list). Represents the indirect diffuse exitance of the
// bright white acoustic roof deck filling the 90.3% ceiling area between the 12 high-bay fixtures,
// restoring Cycles' continuous creamy grazing-Fresnel sheen across the epoxy concrete floor and
// overhead reflection on brushed metal workbenches with zero SSSR noise or cluster scatter.
const CEILING_BOUNCE_RECT: readonly [number, number, number] = [-23.0, 10.4, 70.0];

// When Local VSM shadows are explicitly enabled, limit shadow casting to 4 well-separated central
// high-bay fixtures (64 physical VSM slots/light) to prevent atlas page thrashing.
const HERO_SHADOW_RECT_INDICES = new Set<number>([1, 4, 7, 10]);

let renderer: Renderer | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let epoxyMaps: EpoxyFloorMaps | undefined;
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

let selectedViewpoint: ViewpointId = "interior-hero";
let selectedMood: WarehouseMoodId = "rt-daylight";
// Real-time Scheme S GI enabled by default (profile-budgeted GiSceneLease supports 20M+ unique tris).
let giEnabled = query.get("gi") !== "0";
let giProfile: "performance" | "quality" = query.get("gi") === "quality" ? "quality" : "performance";
// Grounding short-range contact AO coupled with GI (0.75 m near crevices / 1.20 m far handoff).
let giContactOcclusion = Number(query.get("giAo") ?? "0.85");
let giShortRangeAoRadius = Number(query.get("giAoRadius") ?? "0.75");
let localLightsEnabled = query.get("localLights") !== "0";
let localShadowsEnabled = query.get("localShadows") === "1";
let contactShadowsEnabled = query.get("contactShadows") !== "0";
let highbayIntensityScale = Number(query.get("highbay") ?? "1.0");
let trussFillScale = Number(query.get("trussFill") ?? "1.0");
let ceilingBounceScale = Number(query.get("ceilingBounce") ?? "1.0");
let emissiveScale = Number(query.get("emissive") ?? "1.0");
let floorRoughnessScale = Number(query.get("floorRough") ?? "1.0");
let floorClearcoatFactor = Number(query.get("floorCoat") ?? "0.78");
let floorClearcoatRoughness = Number(query.get("floorCoatRough") ?? "0.16");

const highbayLights: RectAreaLight[] = [];
const trussFillLights: RectAreaLight[] = [];
let ceilingBounceLight: RectAreaLight | null = null;
const floorMaterials: StandardMaterial[] = [];
const lampEmissiveEntries: Array<{ mat: StandardMaterial; baseRgb: readonly [number, number, number]; isWhiteLamp: boolean }> = [];
let statusPre: HTMLPreElement | null = null;

interface MoodParams {
  readonly highbayIntensity: number;
  readonly highbayColor: readonly [number, number, number];
  readonly trussFillIntensity: number;
  readonly trussFillColor: readonly [number, number, number];
  readonly ceilingBounceIntensity: number;
  readonly ceilingBounceColor: readonly [number, number, number];
  readonly whiteLampEmissive: number;
  readonly accentEmissive: number;
  readonly skyIblScale: number;
  readonly sunStrengthOverride: number | null;
  readonly skyLuminanceScaleOverride: number | null;
  readonly sunShadowsEnabled: boolean;
  readonly timeOfDay: number;
  readonly northAzimuthDeg: number;
  readonly sunElevationDeg: number | null;
  readonly sunAzimuthDeg: number | null;
  readonly skyPreset: "clear" | "overcast" | "goldenDusk" | "moonlitNight";
  readonly fogEnabled: boolean;
  readonly froxelEnabled: boolean;
  readonly bloomIntensity: number;
  readonly bloomThreshold: number;
  readonly exposureOffsetEv: number;
  readonly contrast: number;
  readonly saturation: number;
  readonly vibrance: number;
  readonly temperature: number;
}

const MOOD_TABLE: Record<WarehouseMoodId, MoodParams> = {
  "rt-daylight": {
    // Scheme C: 12x elongated 2.4m x 7.8m linear LED strip RectAreaLights aligned with the real
    // ceiling LED rows + restrained ceiling-deck bounce (preserving deep industrial concrete value
    // contrast so dual-lobe epoxy clearcoat SSSR reflections and linear LED highlights pop cleanly).
    highbayIntensity: 560,
    highbayColor: [1.0, 0.965, 0.91],
    trussFillIntensity: 2400,
    trussFillColor: [1.0, 0.955, 0.89],
    ceilingBounceIntensity: 1550,
    ceilingBounceColor: [0.98, 0.98, 0.99],
    whiteLampEmissive: 3.6,
    accentEmissive: 2.6,
    skyIblScale: 0.85,
    // Pure soft diffuse cool-neutral overcast sky (no harsh direct sun beam shimmering through 10k roof truss bars).
    sunStrengthOverride: 0.02,
    skyLuminanceScaleOverride: 22,
    sunShadowsEnabled: false,
    timeOfDay: 12.2,
    northAzimuthDeg: 38,
    sunElevationDeg: 44,
    sunAzimuthDeg: 35,
    skyPreset: "overcast",
    fogEnabled: false,
    froxelEnabled: false,
    bloomIntensity: 0.024,
    bloomThreshold: 1.85,
    exposureOffsetEv: 0.28,
    contrast: 1.02,
    saturation: 1.04,
    vibrance: 1.06,
    temperature: 0.01
  },
  "sunbeam-volumetric": {
    highbayIntensity: 360,
    highbayColor: [1.0, 0.95, 0.88],
    trussFillIntensity: 900,
    trussFillColor: [1.0, 0.92, 0.82],
    ceilingBounceIntensity: 850,
    ceilingBounceColor: [1.0, 0.94, 0.86],
    whiteLampEmissive: 3.6,
    accentEmissive: 2.8,
    skyIblScale: 0.55,
    sunStrengthOverride: null,
    skyLuminanceScaleOverride: null,
    sunShadowsEnabled: true,
    timeOfDay: 16.45,
    northAzimuthDeg: 18,
    sunElevationDeg: 22,
    sunAzimuthDeg: 240,
    skyPreset: "goldenDusk",
    fogEnabled: true,
    froxelEnabled: true,
    bloomIntensity: 0.045,
    bloomThreshold: 1.55,
    exposureOffsetEv: 0.24,
    contrast: 1.04,
    saturation: 1.05,
    vibrance: 1.08,
    temperature: 0.06
  },
  "night-shift": {
    highbayIntensity: 580,
    highbayColor: [1.0, 0.92, 0.80],
    trussFillIntensity: 650,
    trussFillColor: [0.92, 0.94, 1.0],
    ceilingBounceIntensity: 550,
    ceilingBounceColor: [0.96, 0.92, 0.86],
    whiteLampEmissive: 5.8,
    accentEmissive: 3.8,
    skyIblScale: 0.25,
    sunStrengthOverride: null,
    skyLuminanceScaleOverride: null,
    sunShadowsEnabled: false,
    timeOfDay: 22.4,
    northAzimuthDeg: 38,
    sunElevationDeg: null,
    sunAzimuthDeg: null,
    skyPreset: "moonlitNight",
    fogEnabled: false,
    froxelEnabled: false,
    bloomIntensity: 0.048,
    bloomThreshold: 1.45,
    exposureOffsetEv: 0.18,
    contrast: 1.06,
    saturation: 1.04,
    vibrance: 1.06,
    temperature: 0.01
  }
};

function fail(error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  failedMessage = msg;
  console.error("[simready-warehouse]", error);
  loader.fail(msg);
  if (statusPre) statusPre.textContent = `错误: ${msg}`;
}

function orientRectVertical(rect: RectAreaLight, downward: boolean): void {
  const targetY = downward ? -0.9 : 0.9;
  rect.quaternion.set(Math.SQRT1_2, 0, 0, Math.SQRT1_2);
  rect.updateMatrices();
  if ((downward && rect.forward.y > targetY) || (!downward && rect.forward.y < targetY)) {
    rect.quaternion.set(-Math.SQRT1_2, 0, 0, Math.SQRT1_2);
    rect.updateMatrices();
  }
}

function initWarehouseLights(): void {
  if (highbayLights.length > 0) return;

  for (let i = 0; i < HIGHBAY_RECTS.length; i++) {
    const [x, y, z] = HIGHBAY_RECTS[i]!;
    const rect = new RectAreaLight();
    rect.name = `highbay_rect_${i}`;
    rect.position.set(x, y, z);
    orientRectVertical(rect, true);
    rect.width = 2.4;
    rect.height = 7.8;
    rect.twoSided = false;
    rect.color.setRGB(1.0, 0.965, 0.91);
    rect.intensity = 620;
    // 26m smooth Frostbite cutoff keeps grazing clearcoat reflections continuous across 2 full
    // warehouse bays without premature mid-aisle specular fadeout (Mode A keeps all 12 lights in LDS).
    rect.distance = 26.0;
    rect.near_clip_distance = 0.25;
    rect.casts_shadow = localShadowsEnabled && HERO_SHADOW_RECT_INDICES.has(i);
    rect.updateMatrices();
    rect.notifyChanged();
    scene.add(rect);
    highbayLights.push(rect);
  }

  for (let i = 0; i < TRUSS_BOUNCE_RECTS.length; i++) {
    const [x, y, z] = TRUSS_BOUNCE_RECTS[i]!;
    const bounce = new RectAreaLight();
    bounce.name = `floor_bounce_rect_${i}`;
    bounce.position.set(x, y, z);
    orientRectVertical(bounce, false);
    bounce.width = 74.0;
    bounce.height = 60.0;
    bounce.twoSided = false;
    bounce.color.setRGB(1.0, 0.955, 0.89);
    bounce.intensity = 0;
    // Unbounded cutoff routes this single floor-bounce plane via the O(1) global light list (zero cluster scatter).
    bounce.distance = 0;
    bounce.near_clip_distance = 0.5;
    bounce.casts_shadow = false;
    bounce.updateMatrices();
    bounce.notifyChanged();
    scene.add(bounce);
    trussFillLights.push(bounce);
  }

  {
    const [cx, cy, cz] = CEILING_BOUNCE_RECT;
    const ceil = new RectAreaLight();
    ceil.name = "ceiling_deck_bounce_rect";
    ceil.position.set(cx, cy, cz);
    orientRectVertical(ceil, true);
    ceil.width = 74.0;
    ceil.height = 60.0;
    ceil.twoSided = false;
    ceil.color.setRGB(0.97, 0.975, 0.99);
    ceil.intensity = 0;
    ceil.distance = 0;
    ceil.near_clip_distance = 0.5;
    ceil.casts_shadow = false;
    ceil.updateMatrices();
    ceil.notifyChanged();
    scene.add(ceil);
    ceilingBounceLight = ceil;
  }
}

function syncFloorEpoxyFinish(): void {
  for (const mat of floorMaterials) {
    mat.diffuse_color.setRGB(0.68, 0.65, 0.62);
    mat.roughness_factor = floorRoughnessScale;
    mat.specular_factor = 0.72;
    mat.clearcoat_factor = floorClearcoatFactor;
    mat.clearcoat_roughness_factor = floorClearcoatRoughness;
    mat.clearcoat_normal_scale = 0.18;
  }
}

function syncWarehouseLightsAndEmissive(): void {
  const m = MOOD_TABLE[selectedMood];
  const active = localLightsEnabled ? 1 : 0;

  for (let i = 0; i < highbayLights.length; i++) {
    const rect = highbayLights[i]!;
    rect.color.setRGB(m.highbayColor[0], m.highbayColor[1], m.highbayColor[2]);
    rect.intensity = active * m.highbayIntensity * highbayIntensityScale;
    rect.casts_shadow = localLightsEnabled && localShadowsEnabled && HERO_SHADOW_RECT_INDICES.has(i);
    rect.notifyChanged();
  }

  for (const fill of trussFillLights) {
    fill.color.setRGB(m.trussFillColor[0], m.trussFillColor[1], m.trussFillColor[2]);
    fill.intensity = active * m.trussFillIntensity * trussFillScale;
    fill.casts_shadow = false;
    fill.notifyChanged();
  }

  if (ceilingBounceLight) {
    ceilingBounceLight.color.setRGB(m.ceilingBounceColor[0], m.ceilingBounceColor[1], m.ceilingBounceColor[2]);
    ceilingBounceLight.intensity = active * m.ceilingBounceIntensity * ceilingBounceScale;
    ceilingBounceLight.casts_shadow = false;
    ceilingBounceLight.notifyChanged();
  }

  for (const entry of lampEmissiveEntries) {
    const mult = (entry.isWhiteLamp ? m.whiteLampEmissive : m.accentEmissive) * emissiveScale;
    entry.mat.emissive_factor.set(
      entry.baseRgb[0] * mult,
      entry.baseRgb[1] * mult,
      entry.baseRgb[2] * mult
    );
  }
}

function syncContactShadows(): void {
  scene.contactShadows.enabled = contactShadowsEnabled;
  scene.contactShadows.maxLocalLights = contactShadowsEnabled ? 4 : 0;
  scene.contactShadows.localMaxDistance = 28;
  scene.contactShadows.surfaceThickness = 0.012;
  scene.contactShadows.shadowContrast = 3.2;
}

function setCameraPose(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov?: number,
  cut = true
): void {
  if (fov !== undefined) camera.fovDegrees = fov;
  camera.position.set(eye[0], eye[1], eye[2]);
  camera.lookAt({ x: target[0], y: target[1], z: target[2] });
  camera.update();
  controls.stop();
  controls.setOrientation();
  controls.saveState();
  if (cut) {
    renderer?.invalidateTemporalHistory();
  }
  panel.invalidate();
}

function setViewpoint(id: ViewpointId): void {
  const spec = VIEWPOINTS.find((v) => v.id === id) ?? VIEWPOINTS[0];
  if (!spec) return;
  selectedViewpoint = spec.id;
  setCameraPose(spec.eye, spec.target, spec.fov);
}

function resolveMoodId(raw: string | null): WarehouseMoodId {
  if (raw === "sunbeam-volumetric" || raw === "night-shift") return raw;
  return "rt-daylight";
}

function applyWarehouseMood(mood: WarehouseMoodId): void {
  selectedMood = mood;
  const m = MOOD_TABLE[mood];
  scene.weather.setAstronomy({
    latitudeDeg: 37.4,
    dayOfYear: 170,
    northAzimuthDeg: m.northAzimuthDeg,
    override:
      m.sunElevationDeg !== null && m.sunAzimuthDeg !== null
        ? { sunElevationDeg: m.sunElevationDeg, sunAzimuthDeg: m.sunAzimuthDeg }
        : null
  });
  scene.weather.clearSliderOverrides();
  scene.weather.configure({
    timeSpeed: 0,
    cloudsEnabled: false,
    fogEnabled: m.fogEnabled,
    froxelEnabled: m.froxelEnabled,
    lightShaftsEnabled: false,
    precipitationEnabled: false,
    surfaceWeatherEnabled: false,
    syncFoliageWind: false,
    windSpeed: 0
  });
  scene.weather.setPreset(m.skyPreset, { syncTimeOfDay: false, syncSurface: false });
  scene.weather.setTimeOfDay(m.timeOfDay);
  if (m.sunStrengthOverride !== null || m.skyLuminanceScaleOverride !== null) {
    scene.weather.setOverrides({
      ...(m.sunStrengthOverride !== null ? { sunStrength: m.sunStrengthOverride } : {}),
      ...(m.skyLuminanceScaleOverride !== null ? { skyLuminanceScale: m.skyLuminanceScaleOverride } : {})
    });
  } else {
    scene.weather.setOverrides(null);
  }
  scene.physical_environment.setSkyIblScale(m.skyIblScale);
  if (renderer) {
    renderer.shadowVisibilityEnabled = m.sunShadowsEnabled;
  }

  scene.postProcess.set({
    colorGrading: {
      toneMapping: "engine",
      exposureOffsetEv: m.exposureOffsetEv,
      contrast: m.contrast,
      saturation: m.saturation,
      vibrance: m.vibrance,
      temperature: m.temperature
    },
    filmFinish: { vignetteIntensity: 0.02, dithering: true },
    localExposure: {
      enabled: query.get("localExposure") === "1",
      highlightContrast: 0.94,
      shadowContrast: 0.95,
      detailStrength: 1.06
    },
    bloom: {
      enabled: query.get("bloom") !== "0",
      mode: "scatter",
      intensity: m.bloomIntensity,
      threshold: m.bloomThreshold
    }
  });
  if (renderer) {
    renderer.bloom_enabled = scene.postProcess.bloom.enabled;
    renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
  }

  syncWarehouseLightsAndEmissive();
  renderer?.resetExposure();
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
  const refinement = renderer?.sceneRefinementEvidence(scene) ?? null;
  const resEv = renderer?.resolutionEvidence() ?? null;
  const texEv = renderer?.graphics.texture_residency_if_created?.evidence() ?? null;
  const sssrEv = renderer?.screenSpaceReflectionsSettings ?? null;
  const aoEv = renderer?.ambientOcclusionSettings ?? null;
  return {
    mood: selectedMood,
    viewpoint: selectedViewpoint,
    navMode: "walk" as const,
    controlsType: "first-person" as const,
    camera: {
      position: [
        Number(camera.position.x.toFixed(3)),
        Number(camera.position.y.toFixed(3)),
        Number(camera.position.z.toFixed(3))
      ],
      forward: [
        Number(camera.forward.x.toFixed(4)),
        Number(camera.forward.y.toFixed(4)),
        Number(camera.forward.z.toFixed(4))
      ],
      fovDegrees: Number(camera.fovDegrees.toFixed(1)),
      movementSpeed: Number(controls.movementSpeed.toFixed(2))
    },
    settled,
    failedMessage,
    firstFrameMs: firstFrameMs === null ? null : Math.round(firstFrameMs),
    settledMs: settledMs === null ? null : Math.round(settledMs),
    fps: Number(smoothedFps.toFixed(1)),
    renderScale: resEv?.renderScale ?? null,
    giEnabled,
    giProfile,
    giContactOcclusion,
    giShortRangeAoRadius,
    giEvidence: renderer?.globalIlluminationEvidence(scene) ?? null,
    localLightsEnabled,
    localShadowsEnabled,
    contactShadowsEnabled,
    highbayLights: highbayLights.length,
    trussFillLights: trussFillLights.length,
    emissiveMaterialsBoosted: lampEmissiveEntries.length,
    floorMaterialsMatched: floorMaterials.length,
    highbayIntensityScale,
    trussFillScale,
    emissiveScale,
    sssr: sssrEv ? { enabled: sssrEv.enabled, resolution: sssrEv.reflectionResolution, strength: sssrEv.strength, maxRoughness: sssrEv.maxRoughness } : null,
    ao: aoEv ? { enabled: aoEv.enabled, mode: aoEv.mode, radiusMeters: aoEv.radiusMeters, strength: aoEv.strength } : null,
    refinementPhase: refinement?.phase ?? null,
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
    textureResidency: texEv
      ? {
          residentTextureCount: texEv.residentTextureCount,
          pendingTextureCount: texEv.pendingTextureCount
        }
      : null
  };
}

function setupPanel(): void {
  const directorFolder = panel.group("场景", "机位与写实照明氛围", true);
  panel.bind(directorFolder, {
    label: "照明方案预设",
    read: () => selectedMood,
    write: (v) => applyWarehouseMood(v as WarehouseMoodId),
    options: {
      options: {
        "1 · RT 写实高棚灯（对标 Cycles）": "rt-daylight",
        "2 · 日光斜射 · Froxel 体积雾": "sunbeam-volumetric",
        "3 · 深夜巡检 · 局部工矿灯": "night-shift"
      }
    }
  });
  panel.bind(directorFolder, {
    label: "精选机位 (1–6)",
    read: () => selectedViewpoint,
    write: (v) => setViewpoint(v as ViewpointId),
    options: {
      options: Object.fromEntries(VIEWPOINTS.map((vp) => [vp.label, vp.id]))
    }
  });

  const cameraFolder = panel.group("相机", "第一人称漫游与视角", true);
  panel.bind(cameraFolder, {
    label: "视野角 FOV (°)",
    read: () => camera.fovDegrees,
    write: (v) => {
      camera.fovDegrees = v;
      camera.update();
      renderer?.invalidateTemporalHistory();
    },
    options: { min: 20, max: 100, step: 1 }
  });
  panel.bind(cameraFolder, {
    label: "移动速度 (m/s)",
    read: () => controls.movementSpeed,
    write: (v) => {
      controls.movementSpeed = v;
    },
    options: { min: 0.5, max: 35, step: 0.5 }
  });
  panel.bind(cameraFolder, {
    label: "视角灵敏度",
    read: () => controls.lookSpeed,
    write: (v) => {
      controls.lookSpeed = v;
    },
    options: { min: 0.04, max: 0.6, step: 0.02 }
  });
  panel.bind(cameraFolder, {
    label: "移动/转向阻尼",
    read: () => controls.dampingFactor,
    write: (v) => {
      controls.dampingFactor = v;
    },
    options: { min: 0.05, max: 1.0, step: 0.05 }
  });
  panel.bind(cameraFolder, {
    label: "滚轮调节移速",
    read: () => controls.enableSpeedWheel,
    write: (v) => {
      controls.enableSpeedWheel = v;
    }
  });
  panel.bind(cameraFolder, {
    label: "反转垂直视角 (Y)",
    read: () => controls.invertY,
    write: (v) => {
      controls.invertY = v;
    }
  });
  panel.action(cameraFolder, "复位当前机位", () => setViewpoint(selectedViewpoint));
  panel.note(
    cameraFolder,
    "左/右键拖拽环顾视角 · WASD / 方向键移动 · E / Space 上升 · Q / C 下降 · Shift 加速 · Ctrl 慢行 · 滚轮调速"
  );
  panel.bind(directorFolder, {
    label: "高棚灯亮度倍率",
    read: () => highbayIntensityScale,
    write: (v) => {
      highbayIntensityScale = v;
      syncWarehouseLightsAndEmissive();
    },
    options: { min: 0.1, max: 3.0, step: 0.05 }
  });
  panel.bind(directorFolder, {
    label: "顶部桁架反弹补光",
    read: () => trussFillScale,
    write: (v) => {
      trussFillScale = v;
      syncWarehouseLightsAndEmissive();
    },
    options: { min: 0.0, max: 3.0, step: 0.05 }
  });
  panel.bind(directorFolder, {
    label: "顶棚漫反射地面补光",
    read: () => ceilingBounceScale,
    write: (v) => {
      ceilingBounceScale = v;
      syncWarehouseLightsAndEmissive();
    },
    options: { min: 0.0, max: 3.0, step: 0.05 }
  });
  panel.bind(directorFolder, {
    label: "顶灯灯板自发光倍率",
    read: () => emissiveScale,
    write: (v) => {
      emissiveScale = v;
      syncWarehouseLightsAndEmissive();
    },
    options: { min: 0.1, max: 3.0, step: 0.05 }
  });
  panel.bind(directorFolder, {
    label: "环氧清漆光泽强度",
    read: () => floorClearcoatFactor,
    write: (v) => {
      floorClearcoatFactor = v;
      syncFloorEpoxyFinish();
    },
    options: { min: 0.0, max: 1.0, step: 0.02 }
  });
  panel.bind(directorFolder, {
    label: "环氧清漆粗糙度",
    read: () => floorClearcoatRoughness,
    write: (v) => {
      floorClearcoatRoughness = v;
      syncFloorEpoxyFinish();
    },
    options: { min: 0.06, max: 0.35, step: 0.01 }
  });
  panel.bind(directorFolder, {
    label: "混凝土地基粗糙度倍率",
    read: () => floorRoughnessScale,
    write: (v) => {
      floorRoughnessScale = v;
      syncFloorEpoxyFinish();
    },
    options: { min: 0.35, max: 1.0, step: 0.02 }
  });

  const rtFolder = panel.group("光照", "光追级效果 · GI · 局部 VSM · BendSSS · SSSR · AO", true);
  const currentGiSettings = () =>
    globalIlluminationSettings(
      giEnabled
        ? {
            enabled: true,
            profile: giProfile,
            contactOcclusion: giContactOcclusion,
            shortRangeAoRadiusMeters: giShortRangeAoRadius
          }
        : { enabled: false }
    );
  panel.bind(rtFolder, {
    label: "Scheme S 实时 GI",
    read: () => giEnabled,
    write: (v) => {
      giEnabled = v;
      renderer?.setGlobalIlluminationSettings(currentGiSettings());
    }
  });
  panel.bind(rtFolder, {
    label: "GI 质量档",
    read: () => giProfile,
    write: (v) => {
      giProfile = v as "performance" | "quality";
      if (giEnabled) {
        renderer?.setGlobalIlluminationSettings(currentGiSettings());
      }
    },
    options: { options: { "高性能 (Performance)": "performance", "高画质 (Quality)": "quality" } }
  });
  panel.bind(rtFolder, {
    label: "GI 短距接触遮蔽权重",
    read: () => giContactOcclusion,
    write: (v) => {
      giContactOcclusion = v;
      if (giEnabled) {
        renderer?.setGlobalIlluminationSettings(currentGiSettings());
      }
    },
    options: { min: 0, max: 1, step: 0.05 }
  });
  panel.bind(rtFolder, {
    label: "短程 AO 半径上限 (m，0=关)",
    read: () => giShortRangeAoRadius,
    write: (v) => {
      giShortRangeAoRadius = v;
      if (giEnabled) {
        renderer?.setGlobalIlluminationSettings(currentGiSettings());
      }
    },
    options: { min: 0, max: 1.5, step: 0.05 }
  });
  panel.bind(rtFolder, {
    label: "主高棚灯 Local VSM 软阴影（4 路）",
    read: () => localShadowsEnabled,
    write: (v) => {
      localShadowsEnabled = v;
      renderer?.setVsmSettings({ localShadowsEnabled: v });
      syncWarehouseLightsAndEmissive();
    }
  });
  panel.bind(rtFolder, {
    label: "BendSSS 多光源接触阴影",
    read: () => contactShadowsEnabled,
    write: (v) => {
      contactShadowsEnabled = v;
      syncContactShadows();
    }
  });
  panel.bind(rtFolder, {
    label: "SSSR 镜面/金属屏幕空间反射",
    read: () => renderer?.screenSpaceReflectionsSettings.enabled ?? true,
    write: (v) => {
      renderer?.setScreenSpaceReflectionsSettings({ enabled: v });
    }
  });
  panel.bind(rtFolder, {
    label: "SSSR 分辨率档",
    read: () => renderer?.screenSpaceReflectionsSettings.reflectionResolution ?? "low-rate",
    write: (v) => {
      renderer?.setScreenSpaceReflectionsSettings({
        reflectionResolution: v as ScreenSpaceReflectionResolution
      });
    },
    options: {
      options: {
        "高帧率 (Quarter 1/4)": "quarter-rate",
        "高清倒影 (Low 1/2 · 推荐)": "low-rate",
        "全分辨率 (Full 1/1)": "full-rate"
      }
    }
  });
  panel.bind(rtFolder, {
    label: "XeGTAO 环境遮蔽",
    read: () => renderer?.ambientOcclusionSettings.enabled ?? true,
    write: (v) => {
      renderer?.setAmbientOcclusionSettings({ enabled: v });
    }
  });

  const perfFolder = panel.group("性能", "FSR3 超分 · 分辨率缩放 · 细节阈值", false);
  panel.bind(perfFolder, {
    label: "FSR3 / TAA 时域超分抗锯齿",
    read: () => renderer?.fsr3_enabled ?? true,
    write: (v) => {
      if (!renderer) return;
      if (!v && renderer.resolutionEvidence().renderScale < 1) {
        renderer.setResolutionScale(1);
      }
      renderer.fsr3_enabled = v;
      renderer.temporal_jitter_enabled = v;
      renderer.invalidateTemporalHistory();
    }
  });
  panel.bind(perfFolder, {
    label: "内部渲染缩放 (FSR3 重建原分辨率)",
    read: () => String(renderer?.resolutionEvidence().renderScale ?? 0.67),
    write: (v) => {
      const s = Number(v);
      if (renderer && Number.isFinite(s) && s > 0 && s <= 1) renderer.setResolutionScale(s);
    },
    options: {
      options: {
        "原生 AA (1.00×)": "1",
        "质量超分 (0.75×)": "0.75",
        "平衡超分 (0.67× · 推荐)": "0.67",
        "性能超分 (0.58×)": "0.58"
      }
    }
  });
  panel.bind(perfFolder, {
    label: "Virtual Geometry SSE 误差 (px)",
    read: () => renderer?.packed_visibility_sse_threshold ?? 1.75,
    write: (v) => {
      if (renderer) renderer.packed_visibility_sse_threshold = v;
    },
    options: { min: 1.0, max: 6.0, step: 0.25 }
  });

  mountPostProcessControls({ panel, renderer: () => renderer, scene: () => scene });

  const diagFolder = panel.group("诊断", "帧率与流式资源账本", false);
  statusPre = document.createElement("pre");
  statusPre.className = "wh-status-pre";
  statusPre.textContent = "等待 SimReady Warehouse 离线资产就绪…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => {
      if (statusPre) statusPre.textContent = JSON.stringify(report(), null, 2);
    },
    { folder: diagFolder, intervalMs: 1000 }
  );

  panel.setEngineTelemetry(() => {
    const r = renderer;
    if (!r) return null;
    const res = r.resolutionEvidence();
    const mem = r.memoryEvidence();
    const owners = mem.owners;
    const vtBytes = owners.virtualTextures?.allocatedBytes ?? 0;
    const matBytes = owners.materials?.allocatedBytes ?? 0;
    const geoBytes = (owners.geometryProducts?.allocatedBytes ?? 0) + (owners.assets?.allocatedBytes ?? 0);
    const sceneBytes =
      (owners.scene?.allocatedBytes ?? 0) +
      (owners.appearance?.allocatedBytes ?? 0) +
      (owners.staticAppearance?.allocatedBytes ?? 0);
    const workBytes =
      (owners.nativeSurfaceScratch?.allocatedBytes ?? 0) +
      (owners.localLightWork?.allocatedBytes ?? 0) +
      (owners.finalPixelLighting?.allocatedBytes ?? 0) +
      (owners.imageEncoding?.allocatedBytes ?? 0);
    const transientBytes = mem.transientPoolBytes ?? 0;
    return {
      outputWidth: res.output[0] ?? canvas.width,
      outputHeight: res.output[1] ?? canvas.height,
      internalWidth: res.internal[0] ?? canvas.width,
      internalHeight: res.internal[1] ?? canvas.height,
      renderScale: res.renderScale ?? r.internal_resolution_scale,
      pixelRatio: r.pixel_ratio,
      status: r.deviceLost ? "设备丢失" : settled ? "运行" : "流送中",
      memory: {
        totalBytes: mem.allocatedBytes,
        residentBytes: mem.residentLogicalBytes,
        transientBytes,
        reclaimableBytes: mem.reclaimableBytes,
        segments: [
          { label: "虚拟纹理 (VT)", bytes: vtBytes, color: "#7ee2c4" },
          { label: "材质与常驻纹理", bytes: matBytes, color: "#60a5fa" },
          { label: "几何与资产缓冲", bytes: geoBytes, color: "#a78bfa" },
          { label: "场景与外观缓存", bytes: sceneBytes, color: "#f5b971" },
          { label: "表面与光影工作区", bytes: workBytes, color: "#f472b6" },
          { label: "帧瞬态池", bytes: transientBytes, color: "#94a3b8" }
        ]
      }
    };
  });
  panel.metric("帧率", () => (smoothedFps > 0 ? `${smoothedFps.toFixed(1)} FPS` : "--"));
  panel.metric("输出", () => `${canvas.width} × ${canvas.height}`);

  panel.open(panel.directory("场景"));
}

async function close(): Promise<void> {
  if (closed) return;
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  pacing?.setVisible(false);
  controls.dispose();
  disposeDevTools?.();
  disposeDevTools = undefined;
  panel.dispose();
  loader.cancel();
  try {
    await cooked?.dispose();
  } catch {}
  cooked = undefined;
  try {
    epoxyMaps?.dispose();
  } catch {}
  epoxyMaps = undefined;
  if (renderer) {
    try {
      renderer.destroy();
    } catch {}
    renderer = undefined;
  }
}

async function start(): Promise<void> {
  setupPanel();
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("浏览器不支持 WebGPU，请使用新版 Chrome / Edge");

  const rawScale = Number(query.get("scale") ?? "0.67");
  const initialRenderScale = Number.isFinite(rawScale) && rawScale > 0.4 && rawScale <= 1 ? rawScale : 0.67;
  const initialFsr3 = query.get("fsr3") !== "0";
  const initialAo = query.get("ao") !== "0";
  const initialSssr = query.get("sssr") !== "0";
  const sssrResParam = query.get("sssrRes");
  const initialSssrRes: ScreenSpaceReflectionResolution =
    sssrResParam === "quarter-rate" || sssrResParam === "full-rate" ? sssrResParam : "low-rate";

  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "interior-hero";
  camera.aspect = Math.max(1, Math.round(window.innerWidth)) / Math.max(1, Math.round(window.innerHeight));
  setViewpoint(VIEWPOINTS.some((v) => v.id === initialCamera) ? initialCamera : "interior-hero");

  const releaseOptions = {
    rangeConcurrency: 8,
    geometryMetadataBytes: 384 * 1024 * 1024
  };
  // Overlap immutable release catalog + startup index prefetch with WebGPU device initialization.
  const preloadedRelease = loadAssetRelease(
    new URL("release.json", COOKED_BASE).href,
    abort.signal,
    undefined,
    releaseOptions
  ).then((source) => {
    if (!closed && !abort.signal.aborted) {
      void source.prewarmStartup(Array.from(camera.frustum), 2, abort.signal).catch(() => undefined);
    }
    return source;
  });
  void preloadedRelease.catch(() => undefined);
  const closePreloadedRelease = () => {
    void preloadedRelease.then((source) => source.close(), () => undefined);
  };

  const epoxyMapsPromise = createEpoxyFloorMaps(abort.signal);
  void epoxyMapsPromise.catch(() => undefined);

  // Negotiate adapter limits upfront so all 4 geometry banks are pre-sized once without runtime growth copies.
  // P2-optimized warehouse cooked geometry is 164.4 MiB (plus 63.3 MiB query), so 4 x 96 MiB = 384 MiB
  // gives >2.3x headroom while freeing 384 MiB of dedicated VRAM on 8 GB GPUs.
  const probeAdapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  const maxStorageBinding = probeAdapter
    ? Math.min(Number(probeAdapter.limits.maxBufferSize), Number(probeAdapter.limits.maxStorageBufferBindingSize))
    : 96 * 1024 * 1024;
  const bankBytes = maxStorageBinding >= 96 * 1024 * 1024 ? 96 * 1024 * 1024 : 64 * 1024 * 1024;
  const geometryCapacityBytes = bankBytes * 4;

  // Indoor studio warehouse exposure: high headroom so bright skylights & ceiling LEDs bloom
  // naturally without clamping the interior down, keeping walls, floor & cardboard bright like Cycles.
  const warehouseExposure = {
    ...DEMO_AUTO_EXPOSURE.settings,
    lowPercentile: 0.20,
    highPercentile: 0.86,
    highlightPercentile: 0.995,
    highlightHeadroom: 4.5,
    meteringCenterWeight: 0.35,
    keyValue: Number(query.get("exposureKey") ?? "0.34"),
    minAdaptedLogLuminance: -4.2,
    maxAdaptedLogLuminance: 3.0,
    compensationCurve: [[-9.5, 0], [-5, 0]] as const,
    speedUp: 2.0,
    speedDown: 1.4
  };

  renderer = new Renderer({
    diagnosticExperiment: demoDiagnosticExperiment(query),
    autoExposure: query.get("exposure") !== "fixed",
    exposure: warehouseExposure,
    renderScale: initialRenderScale,
    enableVsm: true,
    imageTextureKernels: await exampleImageKernels(),
    enablePhysicalEnvironment: true,
    geometryResidency: {
      maxResidentBytes: geometryCapacityBytes,
      maxUploadBytes: 96 * 1024 * 1024
    },
    geometryProducts: {
      cpuMetadataBytes: 64 * 1024 * 1024,
      metadataBytes: 64 * 1024 * 1024,
      residency: {
        // Pre-size all 4 banks to bankBytes (4 x 96 MiB = 384 MiB on desktop, 4 x 64 MiB = 256 MiB portable)
        // so the P2-optimized 164 MiB warehouse geometry + GI query cuts fit with zero growth copies and zero eviction.
        configuredCapacityBytes: geometryCapacityBytes,
        configuredBankBytes: bankBytes,
        initialBankBytes: bankBytes,
        queryCpuBytes: 192 * 1024 * 1024
      }
    },
    ambientOcclusion: {
      ...AO_DEMO_PRESET,
      enabled: initialAo,
      mode: (query.get("aoMode") as "performance" | "fast" | "directional" | "reference" | null) ?? "fast",
      radiusMeters: 1.20,
      strength: 0.85,
      finalValuePower: 1.45
    },
    screenSpaceReflections: {
      // Scheme C dual-lobe epoxy clearcoat SSSR (1/2 res low-rate): concrete base (r = 0.287) stays
      // strictly outside SSSR while the entire epoxy top-coat (r = 0.10..0.16 via macro wear map)
      // stays strictly below the fade-start (r = 0.196), eliminating mid-floor SSSR puddle cutoffs.
      enabled: initialSssr,
      reflectionResolution: initialSssrRes,
      maxRoughness: 0.24,
      roughnessFadeEnd: 0.24,
      strength: 0.80,
      thicknessMeters: 0.18,
      metersPerWorldUnit: 1,
      temporalStability: 0.92
    },
    globalIllumination: globalIlluminationSettings(
      giEnabled
        ? {
            enabled: true,
            profile: giProfile,
            contactOcclusion: giContactOcclusion,
            shortRangeAoRadiusMeters: giShortRangeAoRadius
          }
        : { enabled: false }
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
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.setVsmSettings({
    dirtyPageBudget: 24,
    shadowLodErrorTexels: 2.5,
    clipSelectionBias: 1.35,
    separateStaticDynamicCache: true,
    localShadowsEnabled,
    localShadowFilterMode: "soft-pcss",
    localShadowNormalBias: 1.25
  });
  renderer.packed_visibility_sse_threshold = Number(query.get("sse") ?? "2.0");
  renderer.packed_visibility_motion_sse_scale = 1.0;

  disposeDevTools = await mountDemoDevTools(renderer);
  if (closed) {
    closePreloadedRelease();
    return;
  }

  initWarehouseLights();
  syncContactShadows();
  scene.minInstancePixels = Number(query.get("minPx") ?? "2.0");
  applyWarehouseMood(resolveMoodId(query.get("mood")));

  epoxyMaps = await epoxyMapsPromise;
  if (closed) {
    epoxyMaps.dispose();
    epoxyMaps = undefined;
    closePreloadedRelease();
    return;
  }

  cooked = await loadCookedScene(
    renderer,
    scene,
    COOKED_BASE,
    abort.signal,
    () => {},
    448 * 1024 * 1024,
    (materials) => {
      const m = MOOD_TABLE[selectedMood];
      for (const mat of materials) {
        const er = mat.emissive_factor.r;
        const eg = mat.emissive_factor.g;
        const eb = mat.emissive_factor.b;
        const maxEm = Math.max(er, eg, eb);
        if (maxEm > 0.35) {
          const isWhiteLamp = er > 0.9 && eg > 0.9 && eb > 0.9;
          const baseRgb: readonly [number, number, number] = [er, eg, eb];
          const mult = (isWhiteLamp ? m.whiteLampEmissive : m.accentEmissive) * emissiveScale;
          mat.emissive_factor.set(er * mult, eg * mult, eb * mult);
          lampEmissiveEntries.push({ mat, baseRgb, isWhiteLamp });
        }
        // Detect opaque__concrete__floor_a_warehouse_a (base [0.90, 0.85, 0.80], authored specularFactor 0.75)
        // and upgrade it to a dual-lobe sealed industrial epoxy floor: deeper concrete body beneath a
        // macro-varied clearcoat resin layer (roughness breakup + subtle pouring undulation + low-rate SSSR).
        if (
          Math.abs(mat.specular_factor - 0.75) < 0.02 &&
          mat.diffuse_color.r > 0.86 &&
          mat.diffuse_color.g > 0.81 &&
          mat.diffuse_color.b > 0.76 &&
          mat.diffuse_color.b < 0.84
        ) {
          mat.diffuse_color.setRGB(0.68, 0.65, 0.62);
          mat.roughness_factor = floorRoughnessScale;
          mat.specular_factor = 0.72;
          mat.clearcoat_factor = floorClearcoatFactor;
          mat.clearcoat_roughness_factor = floorClearcoatRoughness;
          mat.clearcoat_normal_scale = 0.18;
          if (epoxyMaps) {
            mat.texture_clearcoat_roughness = epoxyMaps.clearcoatRoughness;
            mat.clearcoat_roughness_uv_set = 0;
            mat.clearcoat_roughness_uv_scale = [0.22, 0.22];
            mat.clearcoat_roughness_uv_rotation = 0.29;
            mat.texture_clearcoat_normal = epoxyMaps.clearcoatNormal;
            mat.clearcoat_normal_uv_set = 0;
            mat.clearcoat_normal_uv_scale = [0.37, 0.37];
            mat.clearcoat_normal_uv_rotation = -0.21;
          }
          floorMaterials.push(mat);
        }
      }
    },
    undefined,
    camera,
    undefined,
    releaseOptions,
    preloadedRelease
  );
  if (closed) return;

  const perfCapture = createPerformanceCapture({
    getRenderer: () => renderer,
    isReady: () => Boolean(renderer && renderer.frame_count > 5 && !renderer.sceneUsesBootstrapShading(scene)),
    isDisposed: () => closed,
    hasFailed: () => failedMessage !== null,
    report,
    isPlaying: () => true,
    timeSeconds: () => (performance.now() - bootStartedAt) / 1000,
    cloudsEnabled: () => false
  });

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      controls.update(delta);
      camera.update();
      scene.weather.update(delta);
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
    try {
      pacing?.ready(performance.now());
    } catch (e) {
      fail(e);
    }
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
    try {
      pacing?.raf(now);
    } catch (e) {
      fail(e);
    }
    frameId = requestAnimationFrame(animate);
  };
  frameId = requestAnimationFrame(animate);

  Object.assign(window, {
    __simreadyWarehouse: {
      report,
      setViewpoint: (id: ViewpointId) => setViewpoint(id),
      setMood: (m: WarehouseMoodId) => applyWarehouseMood(m),
      setCamera: (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
        fov?: number,
        cut = true
      ) => setCameraPose(eye, target, fov, cut),
      setLighting: (patch: {
        highbayScale?: number;
        trussFillScale?: number;
        ceilingBounceScale?: number;
        highbaySize?: number;
        highbayRectSize?: readonly [number, number];
        floorRoughness?: number;
        floorClearcoat?: number;
        floorClearcoatRoughness?: number;
        emissiveScale?: number;
        localLights?: boolean;
        localShadows?: boolean;
        contactShadows?: boolean;
      }) => {
        if (patch.localLights !== undefined) localLightsEnabled = patch.localLights;
        if (patch.highbayScale !== undefined) highbayIntensityScale = patch.highbayScale;
        if (patch.trussFillScale !== undefined) trussFillScale = patch.trussFillScale;
        if (patch.ceilingBounceScale !== undefined) ceilingBounceScale = patch.ceilingBounceScale;
        if (patch.highbaySize !== undefined) {
          for (const rect of highbayLights) {
            rect.width = patch.highbaySize;
            rect.height = patch.highbaySize;
          }
        }
        if (patch.highbayRectSize !== undefined) {
          for (const rect of highbayLights) {
            rect.width = patch.highbayRectSize[0];
            rect.height = patch.highbayRectSize[1];
          }
        }
        if (patch.floorRoughness !== undefined) floorRoughnessScale = patch.floorRoughness;
        if (patch.floorClearcoat !== undefined) floorClearcoatFactor = patch.floorClearcoat;
        if (patch.floorClearcoatRoughness !== undefined) floorClearcoatRoughness = patch.floorClearcoatRoughness;
        if (
          patch.floorRoughness !== undefined ||
          patch.floorClearcoat !== undefined ||
          patch.floorClearcoatRoughness !== undefined
        ) {
          syncFloorEpoxyFinish();
        }
        if (patch.emissiveScale !== undefined) emissiveScale = patch.emissiveScale;
        if (patch.localShadows !== undefined) {
          localShadowsEnabled = patch.localShadows;
          renderer?.setVsmSettings({ localShadowsEnabled: patch.localShadows });
        }
        if (patch.contactShadows !== undefined) {
          contactShadowsEnabled = patch.contactShadows;
          syncContactShadows();
        }
        syncWarehouseLightsAndEmissive();
      },
      setExposureKey: (keyValue: number) => {
        renderer?.setExposureSettings({ keyValue });
      },
      setGi: (
        enabled: boolean,
        profile: "performance" | "quality" = "performance",
        contactOcclusion = giContactOcclusion,
        shortRangeAoRadiusMeters = giShortRangeAoRadius
      ) => {
        giEnabled = enabled;
        giProfile = profile;
        giContactOcclusion = contactOcclusion;
        giShortRangeAoRadius = shortRangeAoRadiusMeters;
        renderer?.setGlobalIlluminationSettings(
          globalIlluminationSettings(
            enabled
              ? { enabled: true, profile, contactOcclusion, shortRangeAoRadiusMeters }
              : { enabled: false }
          )
        );
      },
      setSssr: (patch: Parameters<Renderer["setScreenSpaceReflectionsSettings"]>[0]) => {
        renderer?.setScreenSpaceReflectionsSettings(patch);
      },
      setAoMode: (mode: "performance" | "fast" | "directional" | "reference") => {
        renderer?.setAmbientOcclusionSettings({ mode });
      },
      setAoEnabled: (enabled: boolean) => {
        renderer?.setAmbientOcclusionSettings({ enabled });
      },
      setSse: (sse: number) => {
        if (renderer) renderer.packed_visibility_sse_threshold = sse;
      },
      setContactShadowLights: (maxLocalLights: number) => {
        scene.contactShadows.maxLocalLights = maxLocalLights;
      },
      devtoolsFrames: () => perfCapture.frames(),
      setScale: (scale: number) => renderer?.setResolutionScale(scale),
      setDebugView: (view: string) => {
        if (renderer) (renderer as { render_debug_view: string }).render_debug_view = view;
      },
      setSkyIblScale: (scale: number) => {
        scene.physical_environment.setSkyIblScale(scale);
      },
      setWeatherOverrides: (overrides: Record<string, number> | null) => {
        scene.weather.setOverrides(overrides as never);
      },
      setToneMapping: (mode: string) => {
        scene.postProcess.set({ colorGrading: { toneMapping: mode as never } });
      },
      setHudHidden: (hidden: boolean) => {
        document.body.classList.toggle("wh-hud-hidden", hidden);
      },
      setPanelVisible: (visible: boolean) => {
        const host = document.querySelector(".example-debug-panel") as HTMLElement | null;
        if (host) host.style.display = visible ? "" : "none";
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

  panel.captureBaseline();
  panel.setEnabled(true);
  panel.invalidate();

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable
      ) {
        return;
      }
      if (e.key >= "1" && e.key <= "6") {
        const idx = Number(e.key) - 1;
        const vp = VIEWPOINTS[idx];
        if (vp) setViewpoint(vp.id);
      } else if (e.key === "h" || e.key === "H") {
        document.body.classList.toggle("wh-hud-hidden");
      }
    },
    { signal: abort.signal }
  );
  window.addEventListener("resize", updateViewportSize, { signal: abort.signal });
  window.addEventListener(
    "beforeunload",
    () => {
      void close();
    },
    { signal: abort.signal }
  );

  await cooked.settled();
  if (closed) return;
  settled = true;
  settledMs = performance.now() - bootStartedAt;
  panel.invalidate();
}

void start().catch(fail);
