/**
 * Procedural Frontier · 遗落林地科幻前哨站（零外部资产 WebGPU Compute + 混合 AAA 标杆）
 *
 * 0 bytes of external GLB / PNG / AVIF / KTX2 assets:
 * - L0 Macro World: 180m x 180m alpine valley terrain with graded outpost pad, Catmull-Rom gravel
 *   service road, 4-region slope/elevation biome weights & ecological grove scatter.
 * - L1 GPU Compute PBR Materials: 11 seamless 512²/1024² PBR material sets (33 textures: sRGB
 *   Albedo + calibrated metric Scharr Normal + ORM) baked in a single batched WebGPU Compute pass,
 *   plus a synthesized 2x2 botanical conifer bough PBR atlas and a Native AppearanceGraph 4-layer
 *   height-blended terrain splat shader.
 * - L2 Dual-Genre Procedural Geometry:
 *   - Hard-surface CAD Outpost: beveled research habitat bunker, 14.5m H-beam relay tower + Lathe
 *     parabolic dish, pressurized fuel tank farm, corrugated containers, floodlight mast & sagged
 *     Catmull-Rom power cables.
 *   - Photoreal Alpine Forest: 3 biomechanical multi-whorl conifer tree variants with RGBA wind
 *     weights & live GPU-baked Octahedral Impostors + 4 Voronoi-fractured stratified mossy boulder
 *     variants deployed via GPU-Driven `InstanceSet` + `GroundCoverLayer` knee-high curved grass.
 * - Full EEngine AAA Renderer: Surface Cache GI, XeGTAO, SSSR, VSM, Hillaire atmosphere, 64³
 *   volumetric clouds, Godot 4 Froxel mist & sun shafts, W7 surface wetness/puddles/snow, AgX grade.
 */

import {
  AppearanceGraphBuilder,
  AppearanceMaterialDefinition,
  type AppearanceRef,
  type BakedProceduralTextureSet,
  DrawSide,
  FirstPersonControls,
  GroundCoverLayer,
  GroundCoverSurface,
  InstanceSet,
  Mesh,
  OrbitControls,
  PerspectiveCamera,
  ProceduralMaterialBaker,
  type ProceduralMaterialRecipe,
  Renderer,
  Scene,
  StandardMaterial,
  TransparencyMode,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  type WeatherPresetId,
  buildProceduralConiferTree,
  buildProceduralTerrainField,
  composeInstanceMatrix4,
  createProceduralModel,
  createStandardMaterialFromProceduralSet,
  createStratifiedRockPart,
  finalizeProceduralGeometry,
  snapshotAppearanceTexture,
  synthesizeConiferBoughAtlas
} from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { mountPostProcessControls } from "../../shared/post-process-controls.ts";
import { buildProceduralOutpost, type OutpostBuildStats, type OutpostMaterialPalette } from "./outpost-builder.ts";

type ViewpointId = "hero-outpost" | "wet-apron" | "forest-canopy" | "tower-macro" | "aerial-valley";
type FrontierWeatherId = "morningMist" | "fairCumulus" | "lightRain" | "storm" | "snowfall" | "moonlitNight";
type NavMode = "orbit" | "walk";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

const PAD_ELEVATION = 2.2;

const VIEWPOINTS: readonly ViewpointSpec[] = [
  {
    id: "hero-outpost",
    label: "1 · 林间公路远眺前哨站",
    eye: [-22.5, PAD_ELEVATION + 4.4, 24.5],
    target: [1.5, PAD_ELEVATION + 4.8, -4.5],
    fov: 50
  },
  {
    id: "wet-apron",
    label: "2 · 湿润停机坪低机位",
    eye: [-6.5, PAD_ELEVATION + 1.85, 11.8],
    target: [2.8, PAD_ELEVATION + 4.6, -5.8],
    fov: 52
  },
  {
    id: "forest-canopy",
    label: "3 · 针叶林缘与草海逆光",
    eye: [24.0, PAD_ELEVATION + 2.6, 22.0],
    target: [-2.0, PAD_ELEVATION + 4.8, -3.5],
    fov: 52
  },
  {
    id: "tower-macro",
    label: "4 · 钢构中继塔与储罐细节",
    eye: [16.5, PAD_ELEVATION + 6.2, 7.8],
    target: [5.5, PAD_ELEVATION + 6.0, -4.8],
    fov: 46
  },
  {
    id: "aerial-valley",
    label: "5 · 高山林谷鸟瞰全景",
    eye: [-44.0, PAD_ELEVATION + 31.0, 44.0],
    target: [0.0, PAD_ELEVATION + 2.5, -2.0],
    fov: 50
  }
];

interface WeatherMeta {
  readonly id: FrontierWeatherId;
  readonly label: string;
  readonly timeOfDay: number;
  readonly lightShaftsEnabled: boolean;
  readonly wetnessOverride?: number;
  readonly puddleOverride?: number;
  readonly lightScale: number;
}

const FRONTIER_WEATHERS: Readonly<Record<FrontierWeatherId, WeatherMeta>> = {
  morningMist: {
    id: "morningMist",
    label: "1 · 金色破晓雾光（微湿停机坪）",
    timeOfDay: 6.72,
    lightShaftsEnabled: true,
    wetnessOverride: 0.42,
    puddleOverride: 0.28,
    lightScale: 0.65
  },
  fairCumulus: {
    id: "fairCumulus",
    label: "2 · 高山晴空斜阳",
    timeOfDay: 16.4,
    lightShaftsEnabled: false,
    wetnessOverride: 0.08,
    puddleOverride: 0.0,
    lightScale: 0.2
  },
  lightRain: {
    id: "lightRain",
    label: "3 · 林间细雨与镜面水洼",
    timeOfDay: 14.2,
    lightShaftsEnabled: false,
    wetnessOverride: 0.92,
    puddleOverride: 0.72,
    lightScale: 0.85
  },
  storm: {
    id: "storm",
    label: "4 · 雷暴闪电警戒",
    timeOfDay: 17.4,
    lightShaftsEnabled: false,
    wetnessOverride: 1.0,
    puddleOverride: 0.85,
    lightScale: 1.15
  },
  snowfall: {
    id: "snowfall",
    label: "5 · 高山飞雪与覆雪前哨",
    timeOfDay: 10.6,
    lightShaftsEnabled: true,
    lightScale: 0.75
  },
  moonlitNight: {
    id: "moonlitNight",
    label: "6 · 月夜林海与探照灯",
    timeOfDay: 22.8,
    lightShaftsEnabled: false,
    wetnessOverride: 0.35,
    puddleOverride: 0.2,
    lightScale: 1.65
  }
};

const query = new URLSearchParams(window.location.search);
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const scene = new Scene();
const camera = new PerspectiveCamera({
  aspect: Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
  near: 0.25,
  far: 4000
});
camera.fovDegrees = 50;

const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 2.0;
orbit.maxDistance = 160;
orbit.maxPolarAngle = Math.PI * 0.49;

const walk = new FirstPersonControls(camera, canvas);
walk.enabled = false;
walk.movementSpeed = 9.0;
walk.enableSpeedWheel = true;

const panel = new ExampleDebugPanel({
  title: "Procedural Frontier",
  subtitle: "零外部资产 · WebGPU Compute PBR · 双题材 AAA 混合世界"
});
panel.setEnabled(false);
const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "procedural",
  scene: () => scene
});

let renderer: Renderer | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
let outpostStats: OutpostBuildStats | null = null;
let ready = false;
let closed = false;
let failure: string | null = null;
const errors: string[] = [];

const startedAt = performance.now();
let bootMs: number | null = null;
let gpuMaterialBakeMs = 0;
let foliageAtlasMs = 0;
let geometryBuildMs = 0;
let impostorBakeMs = 0;
let gpuBakedTextureCount = 0;
let gpuBakedTextureBytes = 0;
let totalTriangles = 0;
let treeInstanceCount = 0;
let rockInstanceCount = 0;
let bakedImpostorCount = 0;
let smoothedFps = 0;
let lastFrameAt = 0;
let weatherPlaying = query.get("pause") !== "1";
let navMode: NavMode = "orbit";
let activeViewpoint: ViewpointId = "hero-outpost";
let activeWeather: FrontierWeatherId = "morningMist";
let worldSeed = Number(query.get("seed") ?? "2026") || 2026;
const texSize = query.get("tex") === "1024" ? 1024 : 512;

let frameId = 0;
const abort = new AbortController();
const dynamicNodes: Mesh[] = [];
const dynamicInstanceSets: InstanceSet[] = [];
let statusPre: HTMLPreElement | null = null;

function fail(error: unknown): void {
  const message =
    error instanceof Error
      ? error.stack || error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);
  errors.push(message);
  if (failure === null) {
    failure = message;
  }
  console.error("[procedural-frontier]", message, error);
  panel.invalidate();
}

function updateViewportSize(): void {
  const width = Math.max(1, window.innerWidth);
  const height = Math.max(1, window.innerHeight);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  camera.aspect = width / height;
  camera.updateProjection();
  renderer?.resize(canvas.width, canvas.height);
}

function setCameraPose(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov?: number
): void {
  if (fov !== undefined) {
    camera.fovDegrees = fov;
    camera.updateProjection();
  }
  camera.position.set(eye[0], eye[1], eye[2]);
  orbit.target.set(target[0], target[1], target[2]);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  walk.lookAt(orbit.target);
  walk.stop();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function setViewpoint(id: ViewpointId): void {
  const spec = VIEWPOINTS.find((v) => v.id === id) ?? VIEWPOINTS[0]!;
  activeViewpoint = spec.id;
  setCameraPose(spec.eye, spec.target, spec.fov);
}

function setWeather(id: FrontierWeatherId): void {
  activeWeather = id;
  const meta = FRONTIER_WEATHERS[id];
  scene.weather.setAstronomy({
    latitudeDeg: 42,
    dayOfYear: 172,
    northAzimuthDeg: 18,
    override: null
  });
  scene.weather.clearSliderOverrides();
  scene.weather.configure({
    cloudsEnabled: query.get("clouds") !== "0",
    cloudQuality: "balanced",
    fogEnabled: id !== "fairCumulus" || query.get("fog") === "1",
    froxelEnabled: id !== "fairCumulus" || query.get("fog") === "1",
    fogQuality: "balanced",
    lightShaftsEnabled: meta.lightShaftsEnabled,
    precipitationEnabled: id === "lightRain" || id === "storm" || id === "snowfall",
    precipitationQuality: "balanced",
    surfaceWeatherEnabled: true,
    lightningEnabled: id === "storm",
    exposureHoldEnabled: true,
    syncFoliageWind: true,
    timeSpeed: 0
  });
  scene.weather.resetLightning();
  scene.weather.setPreset(id as WeatherPresetId, {
    syncTimeOfDay: false,
    syncSurface: true
  });
  scene.weather.setTimeOfDay(meta.timeOfDay);
  if (meta.wetnessOverride !== undefined || meta.puddleOverride !== undefined) {
    scene.weather.setInertiaState({
      wetness: meta.wetnessOverride,
      puddleLevel: meta.puddleOverride
    });
  }
  if (outpostStats) {
    const baseIntensities = [165, 42, 65, 36];
    outpostStats.nightLights.forEach((light, i) => {
      light.intensity = (baseIntensities[i] ?? 30) * meta.lightScale;
      light.notifyChanged();
    });
  }
  renderer?.resetExposure();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

/**
 * Wires a 4-layer energy-neutral height-blended detail splat shader directly in EEngine's
 * Native AppearanceGraph using our GPU-Compute-baked procedural terrain textures.
 */
function buildProceduralTerrainMaterial(
  macroAlbedo: StandardMaterial["texture_albedo"],
  splatTexture: StandardMaterial["texture_orm"],
  meadowSet: BakedProceduralTextureSet,
  forestSet: BakedProceduralTextureSet,
  rockSet: BakedProceduralTextureSet,
  trailSet: BakedProceduralTextureSet
): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = "procedural-frontier-terrain";
  mat.weather_response = true;
  if (!macroAlbedo || !splatTexture) {
    return mat;
  }

  const g = new AppearanceGraphBuilder();
  const uv0 = g.input("uv0", 2, "surface", undefined, "uv0");
  const zero = g.constant(0);
  const one = g.constant(1);
  const ch = (ref: AppearanceRef, i: number) => g.swizzle(ref, [i]);
  const rgb = (ref: AppearanceRef) => g.swizzle(ref, [0, 1, 2]);
  const xy = (ref: AppearanceRef) => g.swizzle(ref, [0, 1]);
  const add = (a: AppearanceRef, b: AppearanceRef) => g.operation("add", a, b);
  const sub = (a: AppearanceRef, b: AppearanceRef) => g.operation("subtract", a, b);
  const mul = (a: AppearanceRef, b: AppearanceRef) => g.operation("multiply", a, b);
  const clamp01 = (a: AppearanceRef) => g.operation("clamp", a, zero, one);

  const macroAlb = rgb(g.texture(snapshotAppearanceTexture(macroAlbedo, "srgb-rgb", [0, 0], [1, 1]), uv0));
  const splat = g.texture(snapshotAppearanceTexture(splatTexture, "linear-rgb", [0, 0], [1, 1]), uv0);

  const dMeadow = rgb(g.texture(snapshotAppearanceTexture(meadowSet.albedo, "srgb-rgb", [0, 0], [44, 44]), uv0));
  const dForest = rgb(g.texture(snapshotAppearanceTexture(forestSet.albedo, "srgb-rgb", [0, 0], [40, 40]), uv0));
  const dRock = rgb(g.texture(snapshotAppearanceTexture(rockSet.albedo, "srgb-rgb", [0, 0], [34, 34]), uv0));
  const dTrail = rgb(g.texture(snapshotAppearanceTexture(trailSet.albedo, "srgb-rgb", [0, 0], [52, 52]), uv0));

  const nMeadow = rgb(
    g.texture(snapshotAppearanceTexture(meadowSet.normal, "linear-rgb", [0, 0], [44, 44], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const nForest = rgb(
    g.texture(snapshotAppearanceTexture(forestSet.normal, "linear-rgb", [0, 0], [40, 40], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const nRock = rgb(
    g.texture(snapshotAppearanceTexture(rockSet.normal, "linear-rgb", [0, 0], [34, 34], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const nTrail = rgb(
    g.texture(snapshotAppearanceTexture(trailSet.normal, "linear-rgb", [0, 0], [52, 52], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );

  const invMean = (mean: readonly [number, number, number]) =>
    g.constant([1 / Math.max(0.02, mean[0]), 1 / Math.max(0.02, mean[1]), 1 / Math.max(0.02, mean[2])]);

  const lo = g.constant([0.48, 0.48, 0.48]);
  const hi = g.constant([1.56, 1.56, 1.56]);
  const rM = g.operation("clamp", mul(dMeadow, invMean(meadowSet.linearAlbedoMean)), lo, hi);
  const rF = g.operation("clamp", mul(dForest, invMean(forestSet.linearAlbedoMean)), lo, hi);
  const rR = g.operation("clamp", mul(dRock, invMean(rockSet.linearAlbedoMean)), lo, hi);
  const rT = g.operation("clamp", mul(dTrail, invMean(trailSet.linearAlbedoMean)), lo, hi);

  const wT = clamp01(ch(splat, 0));
  const wF = clamp01(ch(splat, 1));
  const wR = clamp01(ch(splat, 2));
  const wM = clamp01(sub(sub(sub(one, wT), wF), wR));

  const blend3 = (a: AppearanceRef, b: AppearanceRef, c: AppearanceRef, d: AppearanceRef) =>
    add(
      add(mul(a, g.combine(wM, wM, wM)), mul(b, g.combine(wF, wF, wF))),
      add(mul(c, g.combine(wR, wR, wR)), mul(d, g.combine(wT, wT, wT)))
    );
  const blend2 = (a: AppearanceRef, b: AppearanceRef, c: AppearanceRef, d: AppearanceRef) =>
    add(
      add(mul(a, g.combine(wM, wM)), mul(b, g.combine(wF, wF))),
      add(mul(c, g.combine(wR, wR)), mul(d, g.combine(wT, wT)))
    );

  const detailRatio = blend3(rM, rF, rR, rT);
  const detailMod = g.operation("mix", g.constant([1, 1, 1]), detailRatio, g.constant([0.86, 0.86, 0.86]));
  g.output("baseColor", mul(macroAlb, detailMod));
  g.output("alpha", one);

  const decodeXY = (n: AppearanceRef, str: number) =>
    sub(mul(xy(n), g.constant([2 * str, 2 * str])), g.constant([str, str]));
  const detXY = blend2(decodeXY(nMeadow, 1.0), decodeXY(nForest, 1.15), decodeXY(nRock, 1.35), decodeXY(nTrail, 1.2));
  g.output("normalTS", g.combine(detXY, one));

  const rough = add(
    add(mul(wM, g.constant(0.88)), mul(wF, g.constant(0.84))),
    add(mul(wR, g.constant(0.76)), mul(wT, g.constant(0.92)))
  );
  g.output("roughness", g.operation("clamp", rough, g.constant(0.62), g.constant(0.98)));
  g.output("occlusion", g.constant(0.90));
  g.output("metallic", zero);
  g.output("emissive", g.constant([0, 0, 0]));
  g.output("translucencyColor", g.constant([0, 0, 0]));
  g.output("translucencyWeight", zero);
  g.output("subsurfacePower", g.constant(12));
  g.output("subsurfaceThickness", g.constant(0.35));
  g.output("ior", g.constant(1.5));
  g.output("specularWeight", one);
  g.output("specularColor", g.constant([1, 1, 1]));
  g.output("coatWeight", zero);
  g.output("coatRoughness", one);
  g.output("coatNormalTS", g.constant([0, 0, 1]));

  mat.appearance_definition = new AppearanceMaterialDefinition(g.build());
  return mat;
}

const PROCEDURAL_RECIPES: readonly ProceduralMaterialRecipe[] = [
  { id: "asphalt", kind: "asphalt_apron", size: texSize, tileMeters: [3.0, 3.0], bumpMeters: 0.012, seed: 101, wear: 0.55, tint: [0.068, 0.072, 0.078] },
  { id: "concrete", kind: "weathered_concrete", size: texSize, tileMeters: [3.2, 3.2], bumpMeters: 0.016, seed: 102, wear: 0.52, tint: [0.27, 0.275, 0.268] },
  { id: "alloy", kind: "anodized_alloy", size: texSize, tileMeters: [1.8, 1.8], bumpMeters: 0.008, seed: 103, wear: 0.36, tint: [0.52, 0.54, 0.57] },
  { id: "painted_steel", kind: "painted_steel", size: texSize, tileMeters: [2.2, 2.2], bumpMeters: 0.012, seed: 105, wear: 0.48, tint: [0.68, 0.68, 0.68], aux: 2.0 },
  { id: "corrugated", kind: "corrugated_steel", size: texSize, tileMeters: [2.4, 2.4], bumpMeters: 0.032, seed: 109, wear: 0.54, tint: [0.68, 0.68, 0.68], aux: 8.0 },
  { id: "basalt", kind: "alpine_basalt", size: texSize, tileMeters: [2.8, 2.8], bumpMeters: 0.038, seed: 201, wear: 0.55, tint: [0.145, 0.152, 0.162], aux: 0.65 },
  { id: "bark", kind: "conifer_bark", size: texSize, tileMeters: [1.6, 2.6], bumpMeters: 0.028, seed: 202, wear: 0.42, tint: [0.14, 0.095, 0.068] },
  { id: "forest_floor", kind: "forest_floor", size: texSize, tileMeters: [2.4, 2.4], bumpMeters: 0.022, seed: 203, wear: 0.55, tint: [0.095, 0.078, 0.052] },
  { id: "meadow_turf", kind: "meadow_turf", size: texSize, tileMeters: [2.4, 2.4], bumpMeters: 0.018, seed: 204, wear: 0.45, tint: [0.115, 0.155, 0.055] },
  { id: "gravel_trail", kind: "gravel_trail", size: texSize, tileMeters: [2.2, 2.2], bumpMeters: 0.024, seed: 205, wear: 0.50, tint: [0.165, 0.145, 0.118] }
];

function makeEmissiveMaterial(name: string, color: readonly [number, number, number], gain: number): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(color[0], color[1], color[2], 1.0);
  mat.emissive_factor.set(color[0] * gain, color[1] * gain, color[2] * gain, 1.0);
  mat.roughness_factor = 0.25;
  mat.metallic_factor = 0.0;
  mat.weather_response = false;
  return mat;
}

function clearDynamicBiome(): void {
  for (const node of dynamicNodes) {
    scene.remove(node);
  }
  dynamicNodes.length = 0;
  for (const inst of dynamicInstanceSets) {
    scene.remove(inst);
    inst.dispose();
  }
  dynamicInstanceSets.length = 0;
}

function report(): Record<string, unknown> {
  const wSnap = scene.weather.snapshot();
  return {
    schema: "procedural-frontier-v1",
    mode: "zero-external-assets-webgpu-compute",
    externalAssetBytes: 0,
    seed: worldSeed,
    textureResolution: texSize,
    ready,
    closed,
    failure,
    errors: [...errors],
    elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
    bootMs: bootMs !== null ? Number(bootMs.toFixed(1)) : null,
    gpuMaterialBakeMs: Number(gpuMaterialBakeMs.toFixed(1)),
    foliageAtlasMs: Number(foliageAtlasMs.toFixed(1)),
    geometryBuildMs: Number(geometryBuildMs.toFixed(1)),
    impostorBakeMs: Number(impostorBakeMs.toFixed(1)),
    gpuBakedTextures: gpuBakedTextureCount,
    gpuBakedTextureMiB: Number((gpuBakedTextureBytes / (1024 * 1024)).toFixed(2)),
    fps: Number(smoothedFps.toFixed(1)),
    frameCount: renderer?.frame_count ?? 0,
    viewpoint: activeViewpoint,
    weather: wSnap.preset,
    timeOfDay: Number(wSnap.astronomy.timeOfDay.toFixed(2)),
    treeInstances: treeInstanceCount,
    rockInstances: rockInstanceCount,
    outpostMeshes: outpostStats?.meshCount ?? 0,
    bakedImpostors: bakedImpostorCount,
    totalUniqueTriangles: Math.round(totalTriangles)
  };
}

const performanceCapture = createPerformanceCapture({
  getRenderer: () => renderer,
  isReady: () => ready,
  isDisposed: () => closed,
  hasFailed: () => failure !== null,
  report,
  isPlaying: () => weatherPlaying,
  timeSeconds: () => scene.weather.snapshot().timeSeconds,
  cloudsEnabled: () => scene.weather.snapshot().controls.cloudsEnabled
});

function setupPanel(rebuildForest: (newSeed: number) => void): void {
  panel.metric("外部资产", () => "0 KB");
  panel.metric("GPU烘焙", () => `${gpuMaterialBakeMs.toFixed(0)} ms`);
  panel.metric("FPS", () => (smoothedFps > 0 ? smoothedFps.toFixed(1) : "—"));
  panel.metric("生态实例", () => `${treeInstanceCount} 树 / ${rockInstanceCount} 岩`);

  panel.headerAction("截图 PNG", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `procedural-frontier-${activeViewpoint}-${activeWeather}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  });

  const sceneFolder = panel.group("场景", "场景与机位", true);
  const viewpointOptions: Record<string, string> = {};
  for (const v of VIEWPOINTS) {
    viewpointOptions[v.label] = v.id;
  }
  const weatherOptions: Record<string, string> = {};
  for (const w of Object.values(FRONTIER_WEATHERS)) {
    weatherOptions[w.label] = w.id;
  }
  panel.bind(sceneFolder, {
    label: "电影机位",
    read: () => activeViewpoint,
    write: (v) => setViewpoint(v as ViewpointId),
    options: { options: viewpointOptions }
  });
  panel.bind(sceneFolder, {
    label: "气象光照",
    read: () => activeWeather,
    write: (v) => setWeather(v as FrontierWeatherId),
    options: { options: weatherOptions }
  });
  panel.bind(sceneFolder, {
    label: "漫游方式",
    read: () => navMode,
    write: (v) => {
      navMode = v as NavMode;
      orbit.enabled = navMode === "orbit";
      walk.enabled = navMode === "walk";
      if (walk.enabled) {
        walk.lookAt(orbit.target);
      }
      panel.invalidate();
    },
    options: { options: { "环绕观察 (Orbit)": "orbit", "自由穿行 (WASD)": "walk" } }
  });
  panel.bind(sceneFolder, {
    label: "风场与动态天气",
    read: () => weatherPlaying,
    write: (v) => {
      weatherPlaying = Boolean(v);
      panel.invalidate();
    }
  });
  panel.action(sceneFolder, "随机新种子重建森林与岩石", () => {
    const nextSeed = ((worldSeed * 1664525 + 1013904223) >>> 0) % 99999;
    rebuildForest(nextSeed);
  });

  mountPostProcessControls({
    panel,
    scene: () => scene,
    renderer: () => renderer
  });

  const diagFolder = panel.group("诊断", "零资产管线遥测", false);
  statusPre = document.createElement("pre");
  statusPre.className = "pf-status-pre";
  statusPre.textContent = "等待 WebGPU Compute 烘焙…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => {
      if (statusPre) {
        statusPre.textContent = JSON.stringify(report(), null, 2);
      }
    },
    { folder: diagFolder, intervalMs: 1000 }
  );

  panel.open(panel.directory("场景"));
  if (query.get("panel") === "0") {
    panel.setCollapsed(true);
  }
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
  panel.dispose();
  loader.cancel();
  clearDynamicBiome();
  if (renderer) {
    try {
      renderer.destroy();
    } catch {}
    renderer = undefined;
  }
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!context) {
    throw new Error("浏览器不支持 WebGPU，请使用新版 Chrome / Edge");
  }

  const rawScale = Number(query.get("scale") ?? "0.77");
  const initialScale = Number.isFinite(rawScale) && rawScale >= 0.45 && rawScale <= 1 ? rawScale : 0.77;
  const initialFsr3 = query.get("fsr3") !== "0";
  const initialGi = query.get("gi") === "1";
  const initialSssr = query.get("sssr") === "1";
  const initialAo = query.get("ao") !== "0";

  renderer = new Renderer({
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    renderScale: initialScale,
    enableVsm: true,
    imageTextureKernels: await exampleImageKernels(),
    enablePhysicalEnvironment: true,
    geometryResidency: {
      maxResidentBytes: 256 * 1024 * 1024,
      maxUploadBytes: 64 * 1024 * 1024
    },
    geometryProducts: {
      residency: {
        configuredCapacityBytes: 256 * 1024 * 1024,
        configuredBankBytes: 64 * 1024 * 1024
      }
    },
    ambientOcclusion: {
      ...AO_DEMO_PRESET,
      enabled: initialAo,
      strength: 1.0,
      radiusMeters: 1.15
    },
    screenSpaceReflections: {
      enabled: initialSssr,
      strength: 0.78,
      maxRoughness: 0.48
    },
    globalIllumination: globalIlluminationSettings(
      initialGi ? { enabled: true, profile: "performance" } : { enabled: false }
    ),
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  void renderer.device.lost.then((info) => {
    if (!closed) {
      fail(new Error(`WebGPU 设备丢失：${info.message}`));
    }
  });

  updateViewportSize();
  scene.postProcess.set({
    colorGrading: {
      toneMapping: "agx",
      contrast: 1.08,
      saturation: 1.12,
      vibrance: 0.14,
      temperature: 0.03
    },
    filmFinish: {
      vignetteIntensity: 0.14,
      dithering: true
    },
    localExposure: {
      enabled: query.get("localExposure") !== "0",
      highlightContrast: 0.86,
      shadowContrast: 0.9,
      detailStrength: 1.12
    },
    bloom: {
      enabled: query.get("bloom") !== "0",
      mode: "scatter",
      intensity: 0.055,
      threshold: 1.3
    }
  });
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = scene.postProcess.bloom.enabled;
  renderer.lens_flare_enabled = false;
  renderer.setVsmSettings({
    dirtyPageBudget: 32,
    shadowLodErrorTexels: 3.0,
    clipSelectionBias: 1.5,
    wpoDisableDistance: 45,
    separateStaticDynamicCache: true,
    alphaTestedShadowMaxDistance: 90,
    alphaTestedLodErrorScale: 3.0
  });
  renderer.packed_visibility_sse_threshold = 2.5;
  renderer.packed_visibility_motion_sse_scale = 1.4;

  disposeDevTools = await mountDemoDevTools(renderer);

  // ---------------------------------------------------------------------------
  // Stage 1: Single-Submission WebGPU Compute Procedural PBR Material Baking
  // ---------------------------------------------------------------------------
  const baked = await loader.task(
    "materials",
    `WebGPU Compute 并行烘焙 ${PROCEDURAL_RECIPES.length} 套 ${texSize}² 双题材 PBR 材质`,
    async () => {
      const baker = new ProceduralMaterialBaker(renderer!.device);
      try {
        return await baker.bakeBatch(PROCEDURAL_RECIPES);
      } finally {
        baker.dispose();
      }
    }
  );
  if (closed) return;
  gpuMaterialBakeMs = baked.bakeMs;
  gpuBakedTextureCount = baked.totalTextures;
  gpuBakedTextureBytes = baked.totalBytes;

  const getSet = (id: string): BakedProceduralTextureSet => {
    const s = baked.sets.get(id);
    if (!s) {
      throw new Error(`Missing baked procedural material set '${id}'`);
    }
    return s;
  };

  // Synthesize 2x2 botanical conifer frond PBR atlas with zero external textures.
  const tAtlas0 = performance.now();
  const frondAtlas = synthesizeConiferBoughAtlas(512, 7331);
  foliageAtlasMs = performance.now() - tAtlas0;

  // Assemble compact reusable material palette (vertex-color tinted variants share single GPU materials).
  const outpostMats: OutpostMaterialPalette = {
    asphalt: createStandardMaterialFromProceduralSet(getSet("asphalt"), { normalScale: 1.15 }),
    concrete: createStandardMaterialFromProceduralSet(getSet("concrete"), { normalScale: 1.25 }),
    alloy: createStandardMaterialFromProceduralSet(getSet("alloy"), { normalScale: 1.05 }),
    paintedSteel: createStandardMaterialFromProceduralSet(getSet("painted_steel"), { normalScale: 1.15 }),
    corrugatedSteel: createStandardMaterialFromProceduralSet(getSet("corrugated"), {
      name: "procedural:corrugated-steel",
      normalScale: 1.4
    }),
    emissiveAmber: makeEmissiveMaterial("outpost-emissive-amber", [1.0, 0.52, 0.06], 10.0),
    emissiveCyan: makeEmissiveMaterial("outpost-emissive-cyan", [0.14, 0.85, 1.0], 8.5),
    emissiveWarm: makeEmissiveMaterial("outpost-emissive-warm", [1.0, 0.78, 0.42], 6.5)
  };

  const rockMat = createStandardMaterialFromProceduralSet(getSet("basalt"), {
    name: "procedural:alpine-basalt-rock",
    normalScale: 1.45,
    occlusionStrength: 1.0
  });

  const barkMat = createStandardMaterialFromProceduralSet(getSet("bark"), {
    name: "procedural:conifer-bark",
    normalScale: 1.4,
    occlusionStrength: 1.0
  });
  barkMat.wind_strength = 0.52;
  barkMat.wind_flutter = 0.08;
  barkMat.wind_vertex_color_weights = true;

  const foliageMat = new StandardMaterial();
  foliageMat.name = "procedural:conifer-frond";
  foliageMat.texture_albedo = frondAtlas.albedo;
  foliageMat.texture_normal = frondAtlas.normal;
  foliageMat.texture_orm = frondAtlas.orm;
  foliageMat.transparency_mode = TransparencyMode.AlphaTested;
  foliageMat.alpha_cutoff = 0.42;
  foliageMat.alpha_method = "threshold";
  foliageMat.draw_side = DrawSide.Double;
  foliageMat.roughness_factor = 0.72;
  foliageMat.metallic_factor = 0.0;
  foliageMat.normal_scale = 1.15;
  foliageMat.translucency_color.set(0.45, 0.78, 0.14, 1.0);
  foliageMat.translucency_weight = 0.48;
  foliageMat.subsurface_power = 7.5;
  foliageMat.subsurface_thickness = 0.28;
  foliageMat.wind_strength = 0.56;
  foliageMat.wind_flutter = 0.42;
  foliageMat.wind_vertex_color_weights = true;

  // ---------------------------------------------------------------------------
  // Stage 2: Build Static Outpost Architecture + Shared Natural Prototypes
  // ---------------------------------------------------------------------------
  const tGeo0 = performance.now();
  outpostStats = await loader.task("geometry", "程序化生成科幻前哨站、4 种风化巨岩与 3 种生物针叶树原型", () => {
    return buildProceduralOutpost(scene, PAD_ELEVATION, outpostMats);
  });
  if (closed) return;

  // Build 4 Voronoi-fractured stratified rock prototypes & 3 biomechanical conifer prototypes.
  const rockModels = [0, 1, 2, 3].map((idx) => {
    const geom = finalizeProceduralGeometry(
      `frontier-rock-proto-${idx}`,
      createStratifiedRockPart({
        radius: 1.45,
        scale: [1.18 + idx * 0.08, 0.72 + (idx % 2) * 0.18, 1.02 + ((idx + 1) % 3) * 0.1],
        subdivisions: 3,
        fracturePlanes: 8 + idx * 2,
        strataStrength: 0.24,
        mossAmount: 0.52,
        seed: 4100 + idx * 173
      })
    );
    return { geom, model: createProceduralModel(geom, rockMat) };
  });

  const treeProtos = [0, 1, 2].map((idx) => {
    const tree = buildProceduralConiferTree({
      height: 12.8 + idx * 2.2,
      whorlCount: 11 + idx * 2,
      seed: 8100 + idx * 317
    });
    return {
      tree,
      trunkModel: createProceduralModel(tree.trunk, barkMat),
      foliageModel: createProceduralModel(tree.foliage, foliageMat)
    };
  });

  // Live GPU-bake octahedral impostors for distant procedural conifer species.
  const tImp0 = performance.now();
  for (const proto of treeProtos) {
    const handle = renderer.bakeOctahedralImpostor(
      [
        { geometry: proto.tree.trunk, material: barkMat },
        { geometry: proto.tree.foliage, material: foliageMat }
      ],
      {
        gridSize: 6,
        cellSize: 128,
        dilateIterations: 6,
        alphaCutoff: 0.42
      }
    );
    proto.tree.foliage.impostor = handle;
    bakedImpostorCount++;
  }
  impostorBakeMs = performance.now() - tImp0;
  scene.impostorSwitchPixels = 85;
  scene.impostorHysteresis = 0.15;

  // Mount two lush GroundCover curved meadow grass layers once (surface swaps seamlessly on seed rebuild).
  scene.addGroundCoverLayer(
    new GroundCoverLayer({
      name: "frontier_tall_grass",
      densityChannel: 0,
      cellSize: 0.13,
      bladesPerCell: 3,
      maxDistance: 40,
      fadeStartDistance: 28,
      lodDistance: 15,
      bladeWidth: 0.025,
      bladeHeight: 0.46,
      heightRandomness: 0.45,
      leanMin: 0.14,
      leanMax: 0.46,
      curveFactor: 0.66,
      clumpScale: 2.0,
      clumpStrength: 0.62,
      distanceWidening: 1.85,
      minSlopeCos: 0.45,
      minDensity: 0.08,
      seed: 101,
      baseColor: [0.020, 0.038, 0.008],
      tipColor: [0.098, 0.145, 0.024],
      clumpColor: [0.19, 0.155, 0.048],
      subsurfaceColor: [0.34, 0.60, 0.08],
      subsurfaceWeight: 0.44,
      subsurfacePower: 7.5,
      subsurfaceThickness: 0.30,
      roughness: 0.48,
      windStrength: 0.10,
      windFlutter: 0.20,
      rootAo: 0.24,
      rootColorBlend: 0.34,
      rootNormalBlend: 0.52
    })
  );
  scene.addGroundCoverLayer(
    new GroundCoverLayer({
      name: "frontier_short_understory",
      densityChannel: 1,
      cellSize: 0.18,
      bladesPerCell: 2,
      maxDistance: 30,
      fadeStartDistance: 20,
      lodDistance: 12,
      bladeWidth: 0.032,
      bladeHeight: 0.24,
      heightRandomness: 0.42,
      leanMin: 0.22,
      leanMax: 0.58,
      curveFactor: 0.72,
      clumpScale: 1.4,
      clumpStrength: 0.52,
      distanceWidening: 1.7,
      minSlopeCos: 0.32,
      minDensity: 0.10,
      seed: 233,
      baseColor: [0.016, 0.032, 0.007],
      tipColor: [0.062, 0.108, 0.018],
      clumpColor: [0.095, 0.125, 0.028],
      subsurfaceColor: [0.28, 0.52, 0.08],
      subsurfaceWeight: 0.38,
      subsurfacePower: 7.5,
      subsurfaceThickness: 0.32,
      roughness: 0.54,
      windStrength: 0.08,
      windFlutter: 0.16,
      rootAo: 0.30,
      rootColorBlend: 0.40,
      rootNormalBlend: 0.56
    })
  );

  // Builds terrain + ecological tree/rock InstanceSets for a given world seed.
  const buildBiomeForSeed = (seed: number): void => {
    const t0 = performance.now();
    clearDynamicBiome();
    worldSeed = seed;

    const terrain = buildProceduralTerrainField({
      worldSizeMeters: 180,
      gridRes: 129,
      seed,
      padCenter: [0, 0],
      padRadius: 17.5,
      padElevation: PAD_ELEVATION
    });

    const terrainMat = buildProceduralTerrainMaterial(
      terrain.macroAlbedoTexture,
      terrain.splatTexture,
      getSet("meadow_turf"),
      getSet("forest_floor"),
      getSet("basalt"),
      getSet("gravel_trail")
    );
    const terrainMesh = Mesh.from(terrain.geometry, terrainMat);
    terrainMesh.name = `frontier-terrain-${seed}`;
    terrainMesh.castShadow = false;
    terrainMesh.receiveShadow = true;
    terrainMesh.updateMatrices();
    scene.add(terrainMesh);
    dynamicNodes.push(terrainMesh);

    scene.groundCoverSurface = GroundCoverSurface.fromHeightfield({
      originX: terrain.originX,
      originZ: terrain.originZ,
      sizeX: terrain.worldSizeMeters,
      sizeZ: terrain.worldSizeMeters,
      width: terrain.gridRes,
      height: terrain.gridRes,
      worldHeights: terrain.heights,
      densityMap: terrain.groundCoverDensity,
      albedoMap: terrain.groundCoverAlbedo,
      flatGroundColor: [0.085, 0.12, 0.048]
    });

    // Bucket trees by variant into GPU-Driven InstanceSets.
    const treeBuckets: Float32Array[][] = treeProtos.map(() => []);
    for (const placement of terrain.trees) {
      const idx = placement.variant % treeProtos.length;
      treeBuckets[idx]!.push(
        composeInstanceMatrix4(
          [placement.x, placement.y, placement.z],
          placement.yaw,
          placement.scale,
          placement.tiltX,
          placement.tiltZ
        )
      );
    }
    treeInstanceCount = terrain.trees.length;
    treeBuckets.forEach((matsList, idx) => {
      if (matsList.length === 0) return;
      const packed = new Float32Array(matsList.length * 16);
      for (let i = 0; i < matsList.length; i++) {
        packed.set(matsList[i]!, i * 16);
      }
      const proto = treeProtos[idx]!;
      const trunkSet = new InstanceSet(proto.trunkModel, { maxInstances: Math.max(16, matsList.length) });
      trunkSet.addMany(packed);
      const foliageSet = new InstanceSet(proto.foliageModel, { maxInstances: Math.max(16, matsList.length) });
      foliageSet.addMany(packed);
      scene.add(trunkSet, foliageSet);
      dynamicInstanceSets.push(trunkSet, foliageSet);
    });

    // Bucket stratified rocks by variant into GPU-Driven InstanceSets.
    const rockBuckets: Float32Array[][] = rockModels.map(() => []);
    for (const placement of terrain.rocks) {
      const idx = placement.variant % rockModels.length;
      rockBuckets[idx]!.push(
        composeInstanceMatrix4(
          [placement.x, placement.y, placement.z],
          placement.yaw,
          placement.scale,
          placement.tiltX,
          placement.tiltZ
        )
      );
    }
    rockInstanceCount = terrain.rocks.length;
    rockBuckets.forEach((matsList, idx) => {
      if (matsList.length === 0) return;
      const packed = new Float32Array(matsList.length * 16);
      for (let i = 0; i < matsList.length; i++) {
        packed.set(matsList[i]!, i * 16);
      }
      const rockSet = new InstanceSet(rockModels[idx]!.model, { maxInstances: Math.max(16, matsList.length) });
      rockSet.addMany(packed);
      scene.add(rockSet);
      dynamicInstanceSets.push(rockSet);
    });

    const uniqueRockTris = rockModels.reduce((sum, r) => sum + r.geom.getIndexCount() / 3, 0);
    const uniqueTreeTris = treeProtos.reduce(
      (sum, t) => sum + (t.tree.trunk.getIndexCount() + t.tree.foliage.getIndexCount()) / 3,
      0
    );
    totalTriangles =
      (outpostStats?.triangleCount ?? 0) + terrain.geometry.getIndexCount() / 3 + uniqueRockTris + uniqueTreeTris;
    geometryBuildMs = performance.now() - t0;
    renderer?.invalidateTemporalHistory();
    panel.invalidate();
  };

  buildBiomeForSeed(worldSeed);
  geometryBuildMs = performance.now() - tGeo0;

  setupPanel((nextSeed) => {
    buildBiomeForSeed(nextSeed);
    void renderer?.prepare(scene).catch(fail);
  });

  const qWeather = query.get("weather") as FrontierWeatherId | null;
  setWeather(qWeather && qWeather in FRONTIER_WEATHERS ? qWeather : "morningMist");
  const qCamera = query.get("camera") as ViewpointId | null;
  setViewpoint(qCamera && VIEWPOINTS.some((v) => v.id === qCamera) ? qCamera : "hero-outpost");

  await loader.prepare(renderer, scene);
  if (closed) return;
  panel.setEnabled(true);

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (walk.enabled) {
        walk.update(delta);
      } else {
        orbit.update();
      }
      camera.update();
      if (weatherPlaying) {
        scene.weather.update(delta);
      }
    },
    (now, delta) => {
      if (!renderer || closed || failure) {
        return false;
      }
      const before = renderer.frame_count;
      const at = performance.now();
      renderer.render(scene, camera, delta);
      performanceCapture.record(now, at, performance.now() - at, before, renderer.frame_count);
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
    if (lastFrameAt > 0) {
      const dt = Math.max(0.5, now - lastFrameAt);
      const instant = 1000 / dt;
      smoothedFps = smoothedFps > 0 ? smoothedFps * 0.9 + instant * 0.1 : instant;
    }
    lastFrameAt = now;
    if (!ready && renderer && renderer.frame_count >= 1) {
      ready = true;
      bootMs = now - startedAt;
      panel.invalidate();
    }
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
}

window.addEventListener("resize", updateViewportSize, { signal: abort.signal });
document.addEventListener(
  "visibilitychange",
  () => pacing?.setVisible(document.visibilityState === "visible"),
  { signal: abort.signal }
);
window.addEventListener(
  "keydown",
  (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) {
      return;
    }
    if (event.key === "1") setViewpoint("hero-outpost");
    else if (event.key === "2") setViewpoint("wet-apron");
    else if (event.key === "3") setViewpoint("forest-canopy");
    else if (event.key === "4") setViewpoint("tower-macro");
    else if (event.key === "5") setViewpoint("aerial-valley");
    else if (event.code === "Space") {
      event.preventDefault();
      weatherPlaying = !weatherPlaying;
      panel.invalidate();
    } else if (event.key === "h" || event.key === "H") {
      document.body.classList.toggle("pf-hud-hidden");
    }
  },
  { signal: abort.signal }
);
window.addEventListener("pagehide", () => {
  void close().catch(console.error);
});

Object.assign(window, {
  __proceduralFrontier: {
    report,
    setViewpoint,
    setWeather,
    setCameraPose,
    getRenderer: () => renderer,
    getScene: () => scene,
    performanceCapture
  }
});

void start().catch((e) => {
  fail(e);
  loader.fail(e instanceof Error ? e.message : String(e));
});
