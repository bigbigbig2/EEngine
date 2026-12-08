/**
 * EEngine Foliage Lab · 全链路植被能力实验室与示范展厅
 *
 * Dedicated fast-boot WebGPU laboratory covering all 18 Emerald Metropolis botanical species
 * + 2 GPU procedural GroundCover layers across 4 seamlessly connected spatial zones:
 *   - Zone A: 4-tier AAA Ecological Showcase Valley (fractal clumping, understory shrubs, 3D grass)
 *   - Zone B: 18-Species Botanical Museum Promenade (Left = 100% 3D, Right = live Forced-Impostor)
 *   - Zone C: 1.2 km LOD & Shadow Switch Runway (50m..1200m distance ticks & gate pylons)
 *   - Zone D: Panoramic Stress Ridges with 4 composable scale tiers (10k / 35k / 75k / 100k)
 */

import {
  AppearanceGraphBuilder,
  AppearanceMaterialDefinition,
  type AppearanceRef,
  type CookedModelImpostorBinding,
  type CoverageMipLevel,
  FirstPersonControls,
  GroundCoverLayer,
  type GroundCoverMeshPrototype,
  GroundCoverSurface,
  OrbitControls,
  PerspectiveCamera,
  type PrebakedOctahedralImpostorLayer,
  Renderer,
  Scene,
  snapshotAppearanceTexture,
  type StandardMaterial,
  WEATHER_AUTO_EXPOSURE_SETTINGS
} from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { loadAssetRelease } from "../../../engine/src/loaders/loadAssetRelease.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import type { WeatherPanelController } from "../../shared/weather-controls.ts";

type ScaleTierId = "10k" | "35k" | "75k" | "100k";
type LabPresetId = "aaa-ecological" | "legacy-baseline" | "golden-backlit" | "overcast-diffused";
type FoliageModeId = "auto" | "3d-only" | "impostor-only";
type NavMode = "walk" | "orbit";
type ViewpointId =
  | "ecological-valley"
  | "species-museum"
  | "lod-runway"
  | "canopy-optics"
  | "hillside-overview"
  | "ridge-aerial"
  | "meadow-walk";

interface SpeciesCatalogEntry {
  readonly index: number;
  readonly name: string;
  readonly label: string;
  readonly category: string;
  readonly z: number;
  readonly y: number;
  readonly hasImpostor: boolean;
  readonly impostorLayer: number | null;
  readonly left3dPos: readonly [number, number, number];
  readonly rightImpPos: readonly [number, number, number];
  readonly cameraEye: readonly [number, number, number];
  readonly cameraTarget: readonly [number, number, number];
}

interface TierMeta {
  readonly id: ScaleTierId;
  readonly label: string;
  readonly releasePath: string;
  readonly releaseId: string;
  readonly totalPlacements: number;
  readonly vegetationCount: number;
  readonly models: number;
  readonly cells: number;
  readonly foliageMaterialIndices: readonly number[];
  readonly terrainMaterialIndices?: {
    readonly main?: number;
    readonly detailMeadow?: number;
    readonly detailForest?: number;
    readonly detailRock?: number;
  };
  readonly impostorByModel: Readonly<Record<string, CookedModelImpostorBinding>>;
}

interface FoliageLabMeta {
  readonly schema: string;
  readonly worldSizeMeters: number;
  readonly speciesCount: number;
  readonly impostorSpeciesCount: number;
  readonly defaultTier: ScaleTierId;
  readonly terrainDetailMeans?: {
    readonly meadow?: readonly [number, number, number];
    readonly forest?: readonly [number, number, number];
    readonly rock?: readonly [number, number, number];
  };
  readonly speciesCatalog: readonly SpeciesCatalogEntry[];
  readonly tiers: Readonly<Record<ScaleTierId, TierMeta>>;
  readonly cookSeconds: number;
}

interface PrebakedImpostorAtlasMeta {
  readonly schema: string;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly atlasSize: number;
  readonly planeBytes?: number;
  readonly gzipBytes: number;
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
    readonly normalDepthOffset?: number;
    readonly normalOffset?: number;
    readonly ormSssOffset?: number;
    readonly ormOffset?: number;
    readonly canopyVisOffset?: number;
    readonly canopyVolumeOffset?: number;
    readonly canopyVolumeBytes?: number;
    readonly planeBytes?: number;
  }[];
}

interface BakedGroundCoverMeshMeta {
  readonly key: string;
  readonly name: string;
  readonly alphaCutoff: number;
  readonly posOffset: number;
  readonly posBytes: number;
  readonly normOffset: number;
  readonly normBytes: number;
  readonly uvOffset: number;
  readonly uvBytes: number;
  readonly idxOffset: number;
  readonly idxBytes: number;
  readonly albedoWidth: number;
  readonly albedoHeight: number;
  readonly albedoMips: readonly { readonly width: number; readonly height: number; readonly offset: number; readonly bytes: number }[];
  readonly normalMips?: readonly { readonly width: number; readonly height: number; readonly offset: number; readonly bytes: number }[] | null;
}

interface BakedGroundCoverMeta {
  readonly schema: string;
  readonly terrain: {
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
    readonly gridRes: number;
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
  readonly meshes?: readonly BakedGroundCoverMeshMeta[];
}

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

const COOKED_BASE = new URL("/__foliage-lab-cooked/", location.href).href;
const IMPOSTOR_BASE = new URL("/__foliage-lab-impostors/", location.href).href;
const query = new URLSearchParams(location.search);

function resolveScaleTier(raw: string | null): ScaleTierId {
  if (raw === "10k" || raw === "35k" || raw === "75k" || raw === "100k") return raw;
  return "35k";
}

function resolveLabPreset(raw: string | null): LabPresetId {
  if (raw === "legacy-baseline" || raw === "golden-backlit" || raw === "overcast-diffused") return raw;
  return "aaa-ecological";
}

const activeScaleTier: ScaleTierId = resolveScaleTier(query.get("scale"));

const VIEWPOINTS: readonly ViewpointSpec[] = [
  {
    id: "ecological-valley",
    label: "1 · 高山溪谷全景（展厅首屏 · 侵蚀峰峦 + 溪流）",
    eye: [16, 25.5, 224],
    target: [-26, 72, -460],
    fov: 46
  },
  {
    id: "species-museum",
    label: "2 · 12 物种陈列长廊（左 3D / 右 256px 八面体）",
    eye: [-860, 84.5, 286],
    target: [-860, 80.5, 130],
    fov: 46
  },
  {
    id: "lod-runway",
    label: "3 · 1.2 km 距离阶梯跑道（LOD / 树影交接）",
    eye: [885, 96, 796],
    target: [885, 87, 420],
    fov: 45
  },
  {
    id: "canopy-optics",
    label: "4 · 溪畔林间光影特写（3D 叶片 + 苔岩倒木）",
    eye: [58, 25.5, 88],
    target: [-32, 42.0, -90],
    fov: 40
  },
  {
    id: "hillside-overview",
    label: "5 · 山脊俯瞰高山林海（层次群峰 + 云影林海）",
    eye: [232, 162, 336],
    target: [-76, 94, -480],
    fov: 46
  },
  {
    id: "ridge-aerial",
    label: "6 · 2.4 km 高山峡谷全景鸟瞰",
    eye: [-410, 340, 680],
    target: [0, 95, -420],
    fov: 48
  },
  {
    id: "meadow-walk",
    label: "7 · 溪畔草海人眼漫游（真实 3D 草簇 + 蕨类 + 溪流）",
    eye: [-26, 17.8, 148],
    target: [14, 30.0, -160],
    fov: 48
  }
];

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.near = 0.4;
camera.far = 12000;

const abort = new AbortController();
const loader = new ExampleLoadingScreen({
  name: `Foliage Lab · ${activeScaleTier.toUpperCase()} 全链路植被实验室`,
  mode: "cooked",
  scene: () => scene
});
const panel = new ExampleDebugPanel({
  title: `Foliage Lab (${activeScaleTier.toUpperCase()})`,
  subtitle: "12 精选 AAA 未减面树种 3D/八面体同框 · 1.2 km LOD 跑道 · 4 层写实生态 · 1万–10万株压测"
});

const orbit = new OrbitControls(camera, canvas);
orbit.enabled = false;
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 3.0;
orbit.maxDistance = 3200;
orbit.maxPolarAngle = Math.PI * 0.492;

const walk = new FirstPersonControls(camera, canvas);
walk.enabled = true;
walk.movementSpeed = 14;
walk.minMovementSpeed = 1;
walk.maxMovementSpeed = 140;
walk.sprintMultiplier = 3.0;
walk.crawlMultiplier = 0.25;
walk.lookSpeed = 0.14;
walk.dampingFactor = 0.25;
walk.enableSpeedWheel = true;

let renderer: Renderer | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
let weatherPanelCtrl: WeatherPanelController | null = null;
let statusPre: HTMLPreElement | null = null;
let labMeta: FoliageLabMeta | null = null;
let activeTierMeta: TierMeta | null = null;

let frameId = 0;
let closed = false;
let settled = false;
let failedMessage: string | null = null;
let smoothedFps = 0;
let lastFrameAt = 0;

const bootStartedAt = performance.now();
let firstFrameMs: number | null = null;
let settledMs: number | null = null;
let tAssetsMs: number | null = null;
let tImpostorUploadMs: number | null = null;
let tLoadCookedMs: number | null = null;

let selectedViewpoint: ViewpointId = "ecological-valley";
let selectedSpecies = "Oak_White";
let selectedPreset: LabPresetId = resolveLabPreset(query.get("preset"));
let foliageMode: FoliageModeId = "auto";
let savedAutoSwitchPx = 48;
let navMode: NavMode = "walk";
let groundCoverEnabled = true;
let groundCoverMaxDist = 160;
let fogDensityScale = 1.0;
let fogActive = true;
let windEnabled = true;
let windSpeedMps = 2.4;
let aoEnabled = query.get("ao") !== "0";
let giEnabled = query.get("gi") === "1";

async function fetchGzipArrayBuffer(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  const ds = new DecompressionStream("gzip");
  return new Response(res.body!.pipeThrough(ds)).arrayBuffer();
}

function fail(error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  failedMessage = msg;
  console.error("[foliage-lab]", error);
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
  const spec = VIEWPOINTS.find((v) => v.id === id) ?? VIEWPOINTS[0]!;
  selectedViewpoint = spec.id;
  setCameraPose(spec.eye, spec.target, spec.fov);
}

function focusSpecies(name: string): void {
  const entry = labMeta?.speciesCatalog.find((s) => s.name === name);
  if (!entry) return;
  selectedSpecies = entry.name;
  const isShrub = entry.category === "灌木蕨类";
  // Pull back 46m at 50deg FOV facing -Z so Left=Real 3D (-502) and Right=Forced Impostor (-458)
  // plus both 18% grey boards frame cleanly side-by-side without clipping even tall conifers.
  const pullback = isShrub ? 40 : 46;
  const eyeY = entry.y + (isShrub ? 6.2 : 11.2);
  const targetY = entry.y + (isShrub ? 2.4 : 7.8);
  setCameraPose([-480, eyeY, entry.z + pullback], [-480, targetY, entry.z], 50);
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
      camera.position.x + fwd.x * 100,
      camera.position.y + fwd.y * 100,
      camera.position.z + fwd.z * 100
    );
    orbit.reset();
  }
  const hint = document.getElementById("hint");
  if (hint) {
    hint.textContent = walk.enabled
      ? "鼠标左键拖拽环顾 · WASD 移动 · E/Space 上升 · Q/C/F 下降 · Shift 加速 · 1–7 切机位 · M 切环绕 · H 隐藏 HUD"
      : "拖动环绕 · 滚轮缩放 · 1–7 切机位 · M 切第一人称 · H 隐藏 HUD";
  }
  panel.invalidate();
}

function applyFoliageMode(mode: FoliageModeId): void {
  foliageMode = mode;
  if (mode === "3d-only") {
    scene.impostorSwitchPixels = 0;
  } else if (mode === "impostor-only") {
    scene.impostorSwitchPixels = 4000;
  } else {
    scene.impostorSwitchPixels = savedAutoSwitchPx;
  }
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function syncGroundCover(): void {
  const ratio = Math.max(0.25, groundCoverMaxDist / 160);
  for (const layer of scene.groundCoverLayers) {
    layer.enabled = groundCoverEnabled;
    if (layer.name === "mesh_fern_woodland") {
      layer.maxDistance = Math.round(64 * ratio);
    } else if (layer.name === "mesh_grass_tall_a") {
      layer.maxDistance = Math.round(56 * ratio);
    } else if (layer.name.startsWith("mesh_")) {
      layer.maxDistance = Math.round(48 * ratio);
    } else {
      layer.maxDistance = groundCoverMaxDist;
    }
    layer.fadeStartDistance = layer.maxDistance * 0.70;
  }
  renderer?.invalidateTemporalHistory();
}

function applyTerrainDetailSplatGraph(
  terrainMat: StandardMaterial,
  detailMeadow: StandardMaterial,
  detailForest: StandardMaterial,
  detailRock: StandardMaterial,
  means?: FoliageLabMeta["terrainDetailMeans"]
): boolean {
  const macroAlbTex = terrainMat.texture_albedo;
  const splatTex = terrainMat.texture_orm;
  const mAlb = detailMeadow.texture_albedo;
  const mNorm = detailMeadow.texture_normal;
  const fAlb = detailForest.texture_albedo;
  const fNorm = detailForest.texture_normal;
  const rAlb = detailRock.texture_albedo;
  const rNorm = detailRock.texture_normal;
  if (!macroAlbTex || !splatTex || !mAlb || !mNorm || !fAlb || !fNorm || !rAlb || !rNorm) {
    return false;
  }

  const g = new AppearanceGraphBuilder();
  const uv0 = g.input("uv0", 2, "surface", undefined, "uv0");
  const zero = g.constant(0);
  const one = g.constant(1);
  const ch = (ref: AppearanceRef, idx: number) => g.swizzle(ref, [idx]);
  const rgb = (ref: AppearanceRef) => g.swizzle(ref, [0, 1, 2]);
  const xy = (ref: AppearanceRef) => g.swizzle(ref, [0, 1]);
  const add = (a: AppearanceRef, b: AppearanceRef) => g.operation("add", a, b);
  const sub = (a: AppearanceRef, b: AppearanceRef) => g.operation("subtract", a, b);
  const mul = (a: AppearanceRef, b: AppearanceRef) => g.operation("multiply", a, b);
  const clamp01 = (a: AppearanceRef) => g.operation("clamp", a, zero, one);

  const macroAlb = rgb(g.texture(snapshotAppearanceTexture(macroAlbTex, "srgb-rgb", [0, 0], [1, 1]), uv0));
  const splat = g.texture(snapshotAppearanceTexture(splatTex, "linear-rgb", [0, 0], [1, 1]), uv0);

  // High-frequency tiled 1K PolyHaven Photogrammetry Detail PBR (~0.9 cm/texel over 2.4 km!)
  const dMAlb = rgb(g.texture(snapshotAppearanceTexture(mAlb, "srgb-rgb", [0, 0], [220, 220]), uv0));
  const dFAlb = rgb(g.texture(snapshotAppearanceTexture(fAlb, "srgb-rgb", [0, 0], [195, 195]), uv0));
  const dRAlb = rgb(g.texture(snapshotAppearanceTexture(rAlb, "srgb-rgb", [0, 0], [140, 140]), uv0));

  const dMNorm = rgb(
    g.texture(snapshotAppearanceTexture(mNorm, "linear-rgb", [0, 0], [220, 220], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const dFNorm = rgb(
    g.texture(snapshotAppearanceTexture(fNorm, "linear-rgb", [0, 0], [195, 195], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const dRNorm = rgb(
    g.texture(snapshotAppearanceTexture(rNorm, "linear-rgb", [0, 0], [140, 140], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );

  // Energy-neutral high-pass detail albedo ratios (det / linearMean, clamped [0.44, 1.62])
  const invVec = (m: readonly [number, number, number] | undefined) => {
    const [r, gr, b] = m ?? [0.16, 0.14, 0.10];
    return g.constant([1 / Math.max(0.02, r), 1 / Math.max(0.02, gr), 1 / Math.max(0.02, b)]);
  };
  const ratioMin = g.constant([0.44, 0.44, 0.44]);
  const ratioMax = g.constant([1.62, 1.62, 1.62]);
  const ratioM = g.operation("clamp", mul(dMAlb, invVec(means?.meadow)), ratioMin, ratioMax);
  const ratioF = g.operation("clamp", mul(dFAlb, invVec(means?.forest)), ratioMin, ratioMax);
  const ratioR = g.operation("clamp", mul(dRAlb, invVec(means?.rock)), ratioMin, ratioMax);

  const heightFromG = (r: AppearanceRef) => clamp01(mul(sub(ch(r, 1), g.constant(0.44)), g.constant(1 / 1.18)));
  const hM = heightFromG(ratioM);
  const hF = heightFromG(ratioF);
  const hR = heightFromG(ratioR);

  // Height-modulated 3-layer splat weights (R = alpine granite/pebbles, G = forest humus/leaves, 1-R-G = meadow turf)
  const wR = clamp01(ch(splat, 0));
  const wF = clamp01(ch(splat, 1));
  const wM = clamp01(sub(sub(one, wR), wF));

  const boost = (w: AppearanceRef, h: AppearanceRef) => mul(w, add(g.constant(0.36), mul(h, g.constant(1.28))));
  const bM = boost(wM, hM);
  const bF = boost(wF, hF);
  const bR = boost(wR, hR);
  const invSum = g.operation("divide", one, g.operation("max", add(add(bM, bF), bR), g.constant(1e-4)));
  const hwM = mul(bM, invSum);
  const hwF = mul(bF, invSum);
  const hwR = mul(bR, invSum);

  const splat3 = (vM: AppearanceRef, vF: AppearanceRef, vR: AppearanceRef) =>
    add(add(mul(vM, g.combine(hwM, hwM, hwM)), mul(vF, g.combine(hwF, hwF, hwF))), mul(vR, g.combine(hwR, hwR, hwR)));
  const splat2 = (vM: AppearanceRef, vF: AppearanceRef, vR: AppearanceRef) =>
    add(add(mul(vM, g.combine(hwM, hwM)), mul(vF, g.combine(hwF, hwF))), mul(vR, g.combine(hwR, hwR)));

  const detailRatio = splat3(ratioM, ratioF, ratioR);
  const detailMod = g.operation("mix", g.constant([1, 1, 1]), detailRatio, g.constant([0.88, 0.88, 0.88]));
  g.output("baseColor", mul(macroAlb, detailMod));
  g.output("alpha", one);

  const decodeXY = (n: AppearanceRef, strength: number) =>
    sub(mul(xy(n), g.constant([2 * strength, 2 * strength])), g.constant([strength, strength]));
  const detXY = splat2(decodeXY(dMNorm, 1.10), decodeXY(dFNorm, 1.25), decodeXY(dRNorm, 1.45));
  g.output("normalTS", g.combine(detXY, one));

  const hBlend = add(add(mul(hM, hwM), mul(hF, hwF)), mul(hR, hwR));
  const macroRough = clamp01(ch(splat, 2));
  const roughDelta = mul(sub(g.constant(0.50), hBlend), g.constant(0.16));
  g.output("roughness", g.operation("clamp", add(macroRough, roughDelta), g.constant(0.32), g.constant(0.98)));
  g.output("occlusion", g.operation("clamp", add(g.constant(0.68), mul(hBlend, g.constant(0.36))), g.constant(0.62), one));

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

  terrainMat.texture_normal = undefined;
  terrainMat.appearance_definition = new AppearanceMaterialDefinition(g.build());
  return true;
}

function applyAerialFog(): void {
  const scale = Math.max(0.05, fogDensityScale);
  scene.volumetrics.configureHeight({
    enabled: fogActive,
    froxelEnabled: false,
    shadows: false,
    startDistance: 95,
    baseHeight: 16,
    heightFalloff: 0.0044,
    maxDistance: 5200,
    maxOpacity: 0.68,
    skyContribution: 1.0,
    scattering: [0.00024 * scale, 0.00036 * scale, 0.00054 * scale],
    extinction: [0.00028 * scale, 0.00040 * scale, 0.00060 * scale],
    g: 0.64
  });
}

function applyLabPreset(preset: LabPresetId): void {
  selectedPreset = preset;
  // Crisp late-afternoon diagonal alpine cross-light sculpting every eroded ridge & canopy shadow!
  scene.weather.setAstronomy({ latitudeDeg: 45.2, dayOfYear: 262, northAzimuthDeg: 38 });
  scene.weather.clearSliderOverrides();
  const allowClouds = query.get("clouds") !== "0";

  if (preset === "legacy-baseline") {
    fogActive = false;
    groundCoverEnabled = false;
    windEnabled = false;
    windSpeedMps = 0.0;
    aoEnabled = false;
    scene.weather.configure({
      timeSpeed: 0,
      cloudsEnabled: false,
      fogEnabled: false,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      syncFoliageWind: false,
      windSpeed: 0
    });
    scene.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(14.8);
    scene.wind.configure({ speed: 0, gust: 0 });
    applyAerialFog();
    if (renderer) {
      renderer.setAmbientOcclusionSettings({ ...renderer.ambientOcclusionSettings, enabled: false });
      renderer.setVsmSettings({ alphaTestedShadowMaxDistance: 1 });
    }
  } else if (preset === "golden-backlit") {
    fogActive = true;
    fogDensityScale = 1.15;
    groundCoverEnabled = true;
    windEnabled = true;
    windSpeedMps = 2.6;
    aoEnabled = true;
    scene.weather.configure({
      timeSpeed: 0,
      cloudsEnabled: allowClouds,
      cloudQuality: "balanced",
      cloudCoverage: 0.36,
      fogEnabled: true,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      syncFoliageWind: true,
      windSpeed: windSpeedMps
    });
    scene.weather.setPreset("goldenDusk", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(17.15);
    scene.wind.configure({ speed: windSpeedMps, gust: windSpeedMps * 0.35 });
    applyAerialFog();
    if (renderer) {
      renderer.setAmbientOcclusionSettings({ ...renderer.ambientOcclusionSettings, enabled: true });
      renderer.setVsmSettings({ alphaTestedShadowMaxDistance: 240 });
    }
  } else if (preset === "overcast-diffused") {
    fogActive = true;
    fogDensityScale = 1.10;
    groundCoverEnabled = true;
    windEnabled = true;
    windSpeedMps = 2.0;
    aoEnabled = true;
    scene.weather.configure({
      timeSpeed: 0,
      cloudsEnabled: allowClouds,
      cloudQuality: "balanced",
      cloudCoverage: 0.68,
      fogEnabled: true,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      syncFoliageWind: true,
      windSpeed: windSpeedMps
    });
    scene.weather.setPreset("overcast", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(13.2);
    scene.wind.configure({ speed: windSpeedMps, gust: windSpeedMps * 0.3 });
    applyAerialFog();
    if (renderer) {
      renderer.setAmbientOcclusionSettings({ ...renderer.ambientOcclusionSettings, enabled: true });
      renderer.setVsmSettings({ alphaTestedShadowMaxDistance: 240 });
    }
  } else {
    // AAA Alpine Default: Volumetric cumulus clouds + drifting cloud shadows, diagonal cross-light, XeGTAO, 3D grass/ferns!
    fogActive = true;
    fogDensityScale = 0.90;
    groundCoverEnabled = true;
    windEnabled = true;
    windSpeedMps = 2.4;
    aoEnabled = true;
    scene.weather.configure({
      timeSpeed: 0,
      cloudsEnabled: allowClouds,
      cloudQuality: "balanced",
      cloudCoverage: 0.42,
      fogEnabled: true,
      froxelEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      syncFoliageWind: true,
      windSpeed: windSpeedMps
    });
    scene.weather.setPreset("fairCumulus", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(15.65);
    scene.wind.configure({ speed: windSpeedMps, gust: windSpeedMps * 0.32 });
    applyAerialFog();
    if (renderer) {
      renderer.setAmbientOcclusionSettings({ ...renderer.ambientOcclusionSettings, enabled: true });
      renderer.setVsmSettings({ alphaTestedShadowMaxDistance: 240 });
    }
  }

  syncGroundCover();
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
  return {
    scene: "foliage-lab",
    scaleTier: activeScaleTier,
    preset: selectedPreset,
    foliageMode,
    impostorDebugOverlay: scene.impostorDebugOverlay,
    viewpoint: selectedViewpoint,
    settled,
    firstFrameMs: firstFrameMs === null ? null : Math.round(firstFrameMs),
    settledMs: settledMs === null ? null : Math.round(settledMs),
    fps: Number(smoothedFps.toFixed(1)),
    frameCount: renderer?.frame_count ?? 0,
    resolution: res
      ? { render: `${res.internal[0]}x${res.internal[1]}`, output: `${res.output[0]}x${res.output[1]}`, scale: res.renderScale }
      : null,
    vegetation: {
      tierVegetationCount: activeTierMeta?.vegetationCount ?? 0,
      speciesCount: labMeta?.speciesCount ?? 0,
      impostorSpeciesCount: labMeta?.impostorSpeciesCount ?? 0,
      impostorSwitchPixels: scene.impostorSwitchPixels,
      impostorHysteresis: scene.impostorHysteresis,
      alphaTestedShadowMaxDistance: renderer?.vsmSettings.alphaTestedShadowMaxDistance ?? null,
      groundCoverEnabled,
      groundCoverMaxDist,
      windEnabled,
      windSpeedMps,
      fogActive,
      aoEnabled: renderer?.ambientOcclusionSettings.enabled ?? aoEnabled
    },
    refinementPhase: refinement?.phase ?? null,
    initEvidence: initEv ? { bootstrapShading: initEv.bootstrapShading, streaming: initEv.streaming } : null,
    textureResidency: texRes
      ? { residentTextureCount: texRes.residentTextureCount, pendingTextureCount: texRes.pendingTextureCount }
      : null,
    failed: failedMessage
  };
}

function setupLabPanel(): void {
  const labFolder = panel.group("场景", "植被实验室 · 展区 / 对比 / 压测", true);

  panel.bind(labFolder, {
    label: "1. 展区机位 (1–7)",
    read: () => selectedViewpoint,
    write: (v) => setViewpoint(v as ViewpointId),
    options: { options: Object.fromEntries(VIEWPOINTS.map((vp) => [vp.label, vp.id])) }
  });

  panel.bind(labFolder, {
    label: "2. 效果预设（现状 vs AAA）",
    read: () => selectedPreset,
    write: (v) => applyLabPreset(v as LabPresetId),
    options: {
      options: {
        "AAA 四层写实生态（默认）": "aaa-ecological",
        "大都会旧现状对照（无雾/无草/1m影）": "legacy-baseline",
        "黄金逆光透射（SSS 特写）": "golden-backlit",
        "柔和阴天（纯 Albedo/AO 校准）": "overcast-diffused"
      }
    }
  });

  panel.bind(labFolder, {
    label: "3. 植被规模压测档位",
    read: () => activeScaleTier,
    write: (v) => {
      if (v !== activeScaleTier) {
        const u = new URL(location.href);
        u.searchParams.set("scale", String(v));
        u.searchParams.set("preset", selectedPreset);
        location.href = u.href;
      }
    },
    options: {
      options: {
        "10,000 株（基础调试）": "10k",
        "35,000 株（默认生态展厅）": "35k",
        "75,000 株（高密林海）": "75k",
        "100,000 株（极限压测）": "100k"
      }
    }
  });

  panel.bind(labFolder, {
    label: "4. 3D / 八面体瞬切模式",
    read: () => foliageMode,
    write: (v) => applyFoliageMode(v as FoliageModeId),
    options: {
      options: {
        "自动混合（按像素阈值）": "auto",
        "强制 100% 3D 网格": "3d-only",
        "强制 100% 八面体 Impostor": "impostor-only"
      }
    }
  });

  panel.bind(labFolder, {
    label: "八面体切换边界热力（青蓝=Impostor）",
    read: () => scene.impostorDebugOverlay,
    write: (v) => {
      scene.impostorDebugOverlay = Boolean(v);
      renderer?.invalidateTemporalHistory();
    }
  });

  panel.bind(labFolder, {
    label: "八面体切换阈值 (px)",
    read: () => savedAutoSwitchPx,
    write: (v) => {
      savedAutoSwitchPx = Number(v);
      if (foliageMode === "auto") {
        scene.impostorSwitchPixels = savedAutoSwitchPx;
        renderer?.invalidateTemporalHistory();
      }
    },
    options: { min: 16, max: 180, step: 2 }
  });

  panel.bind(labFolder, {
    label: "3D 树叶阴影距离 (m)",
    read: () => renderer?.vsmSettings.alphaTestedShadowMaxDistance ?? 220,
    write: (v) => {
      renderer?.setVsmSettings({ alphaTestedShadowMaxDistance: Number(v) });
      renderer?.invalidateTemporalHistory();
    },
    options: { min: 0, max: 400, step: 10 }
  });

  panel.bind(labFolder, {
    label: "GPU 3D 草海 (GroundCover)",
    read: () => groundCoverEnabled,
    write: (v) => {
      groundCoverEnabled = Boolean(v);
      syncGroundCover();
    }
  });

  panel.bind(labFolder, {
    label: "草海渲染视距 (m)",
    read: () => groundCoverMaxDist,
    write: (v) => {
      groundCoverMaxDist = Number(v);
      syncGroundCover();
    },
    options: { min: 24, max: 200, step: 4 }
  });

  panel.bind(labFolder, {
    label: "风场微动 (Wind WPO)",
    read: () => windEnabled,
    write: (v) => {
      windEnabled = Boolean(v);
      scene.wind.configure(windEnabled ? { speed: windSpeedMps, gust: windSpeedMps * 0.32 } : { speed: 0, gust: 0 });
      scene.weather.configure({ syncFoliageWind: windEnabled, windSpeed: windEnabled ? windSpeedMps : 0 });
    }
  });

  panel.bind(labFolder, {
    label: "风速强度 (m/s)",
    read: () => windSpeedMps,
    write: (v) => {
      windSpeedMps = Number(v);
      if (windEnabled) {
        scene.wind.configure({ speed: windSpeedMps, gust: windSpeedMps * 0.32 });
        scene.weather.configure({ windSpeed: windSpeedMps });
      }
    },
    options: { min: 0, max: 12, step: 0.2 }
  });

  panel.bind(labFolder, {
    label: "空气透视高度雾",
    read: () => fogActive,
    write: (v) => {
      fogActive = Boolean(v);
      scene.weather.configure({ fogEnabled: fogActive });
      applyAerialFog();
      renderer?.invalidateTemporalHistory();
    }
  });

  panel.bind(labFolder, {
    label: "空气雾浓度倍率",
    read: () => fogDensityScale,
    write: (v) => {
      fogDensityScale = Number(v);
      applyAerialFog();
      renderer?.invalidateTemporalHistory();
    },
    options: { min: 0.1, max: 3.0, step: 0.05 }
  });

  panel.bind(labFolder, {
    label: "操控模式 (M)",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "第一人称飞行 (WASD)": "walk", "环绕鸟瞰 (Orbit)": "orbit" } }
  });

  const diagFolder = panel.group("诊断", "植被账本与实时参数", false);
  statusPre = document.createElement("pre");
  statusPre.className = "fl-status-pre";
  statusPre.textContent = "等待 Foliage Lab 植被资产就绪…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => { if (statusPre) statusPre.textContent = JSON.stringify(report(), null, 2); },
    { folder: diagFolder, intervalMs: 1000 }
  );
}

function setupSpeciesMuseumJumpPanel(): void {
  if (!labMeta?.speciesCatalog.length) return;
  const folder = panel.group("场景", "12 精选 AAA 物种陈列廊直达（左 3D / 右八面体）", false);
  panel.bind(folder, {
    label: "选择物种并飞抵同框机位",
    read: () => selectedSpecies,
    write: (v) => focusSpecies(String(v)),
    options: {
      options: Object.fromEntries(
        labMeta.speciesCatalog.map((s) => [
          `${String(s.index + 1).padStart(2, "0")} · [${s.category}] ${s.label}${s.hasImpostor ? "" : " (纯3D)"}`,
          s.name
        ])
      )
    }
  });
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
  setupLabPanel();
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("浏览器不支持 WebGPU，请使用新版 Chrome / Edge");

  const rawScale = Number(query.get("renderScale") ?? "0.85");
  const initialRenderScale = Number.isFinite(rawScale) && rawScale > 0.4 && rawScale <= 1 ? rawScale : 0.85;
  const initialFsr3 = query.get("fsr3") !== "0";

  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "ecological-valley";
  camera.aspect = Math.max(1, Math.round(window.innerWidth)) / Math.max(1, Math.round(window.innerHeight));
  setViewpoint(VIEWPOINTS.some((v) => v.id === initialCamera) ? initialCamera : "ecological-valley");

  const fetchJson = async <T>(url: string): Promise<T> => {
    const res = await fetch(url, { signal: abort.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} 加载失败 (${url})，请先执行 npm --prefix examples run prepare:foliage-lab`);
    return (await res.json()) as T;
  };

  const assetsPromise = Promise.all([
    fetchJson<FoliageLabMeta>(new URL("foliage-lab-meta.json", COOKED_BASE).href),
    fetchJson<PrebakedImpostorAtlasMeta>(new URL("impostors-meta.json", IMPOSTOR_BASE).href),
    fetchGzipArrayBuffer(new URL("impostors-atlas.bin.gz", IMPOSTOR_BASE).href, abort.signal),
    fetchJson<BakedGroundCoverMeta>(new URL("ground-cover-baked.json", COOKED_BASE).href),
    fetchGzipArrayBuffer(new URL("ground-cover-baked.bin.gz", COOKED_BASE).href, abort.signal)
  ]).then(([meta, impostorMeta, impostorBuf, gcMeta, gcBuf]) => ({ meta, impostorMeta, impostorBuf, gcMeta, gcBuf }));
  void assetsPromise.catch(() => undefined);

  const tierReleaseBase = new URL(`tier-${activeScaleTier}/`, COOKED_BASE).href;
  const preloadedRelease = loadAssetRelease(new URL("release.json", tierReleaseBase).href, abort.signal, undefined, {
    rangeConcurrency: 8
  });
  void preloadedRelease.catch(() => undefined);

  renderer = new Renderer({
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    renderScale: initialRenderScale,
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
      enabled: aoEnabled,
      strength: 0.90,
      radiusMeters: 1.8
    },
    screenSpaceReflections: { enabled: false, strength: 0.5, maxRoughness: 0.45 },
    globalIllumination: globalIlluminationSettings(
      giEnabled ? { enabled: true, profile: "performance" } : { enabled: false }
    ),
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  await loader.initialize(renderer, { context });
  if (closed) return;
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  void renderer.device.lost.then((info) => {
    if (!closed) fail(new Error(`WebGPU 设备丢失：${info.message}`));
  });

  updateViewportSize();
  scene.postProcess.applyPreset("default");
  scene.postProcess.set({
    colorGrading: {
      toneMapping: "engine",
      exposureOffsetEv: 0.0,
      temperature: 0.0,
      tint: 0.0,
      power: [1.0, 1.0, 1.0],
      contrast: 1.02,
      vibrance: 0.96,
      saturation: 0.94
    },
    filmFinish: { rcasSharpness: 0.22, vignetteIntensity: 0.0, dithering: true },
    localExposure: { enabled: false },
    lensFlare: { enabled: false },
    bloom: { enabled: false }
  });
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = false;
  renderer.lens_flare_enabled = false;
  renderer.shadowVisibilityEnabled = true;
  renderer.setVsmSettings({
    dirtyPageBudget: 64,
    shadowLodErrorTexels: 2.0,
    clipSelectionBias: 1.2,
    separateStaticDynamicCache: true,
    alphaTestedShadowMaxDistance: 220,
    alphaTestedLodErrorScale: 3.5,
    localShadowsEnabled: false
  });
  renderer.packed_visibility_sse_threshold = 2.6;
  renderer.packed_visibility_motion_sse_scale = 1.3;

  disposeDevTools = await mountDemoDevTools(renderer);
  if (closed) return;

  const loaded = await loader.task("assets", "加载 12 精选 AAA 物种元数据、8×8@256px 八面体图集与 3D 植物草海", () => assetsPromise);
  tAssetsMs = Math.round(performance.now() - bootStartedAt);
  if (closed) return;

  labMeta = loaded.meta;
  activeTierMeta = loaded.meta.tiers[activeScaleTier] ?? loaded.meta.tiers["35k"];
  setupSpeciesMuseumJumpPanel();

  await loader.task("materials", "上传 12 物种 8×8@256px SSAA 八面体图集与真实 3D 扫描草簇/蕨类", () => {
    const defaultPlaneBytes = loaded.impostorMeta.planeBytes ?? (loaded.impostorMeta.atlasSize * loaded.impostorMeta.atlasSize * 4);
    const layers: PrebakedOctahedralImpostorLayer[] = loaded.impostorMeta.layers.map((l) => {
      const pBytes = l.planeBytes ?? defaultPlaneBytes;
      const nOff = l.normalDepthOffset ?? l.normalOffset ?? 0;
      const oOff = l.ormSssOffset ?? l.ormOffset ?? 0;
      return {
        center: l.center,
        radius: l.radius,
        alphaCutoff: l.alphaCutoff,
        subsurfaceColor: l.subsurfaceColor,
        subsurfaceWeight: l.subsurfaceWeight,
        subsurfacePower: l.subsurfacePower,
        subsurfaceThickness: l.subsurfaceThickness,
        depthScale: l.depthScale,
        albedoAlphaMip0: new Uint8Array(loaded.impostorBuf, l.albedoOffset, pBytes),
        normalDepthMip0: new Uint8Array(loaded.impostorBuf, nOff, pBytes),
        ormSssMip0: new Uint8Array(loaded.impostorBuf, oOff, pBytes),
        ...(l.canopyVisOffset !== undefined
          ? { canopyVisMip0: new Uint8Array(loaded.impostorBuf, l.canopyVisOffset, pBytes) }
          : {}),
        ...(l.canopyVolumeOffset !== undefined && l.canopyVolumeBytes !== undefined
          ? { canopyVolumeWords: new Uint32Array(loaded.impostorBuf, l.canopyVolumeOffset, l.canopyVolumeBytes / 4) }
          : {})
      };
    });
    renderer!.uploadPrebakedOctahedralImpostors({
      gridSize: loaded.impostorMeta.gridSize,
      cellSize: loaded.impostorMeta.cellSize,
      layers
    });

    // Mount 2.4 km Alpine GPU GroundCover: Ghost-of-Tsushima slender curved blades + 4 Real 3D Photogrammetry Mesh layers!
    const t = loaded.gcMeta.terrain;
    const rawAlb = new Uint8Array(loaded.gcBuf, t.albedoOffset, t.albedoBytes);
    const albRgba = new Uint8Array(t.albedoWidth * t.albedoHeight * 4);
    for (let i = 0, n = t.albedoWidth * t.albedoHeight; i < n; i++) {
      albRgba[i * 4] = rawAlb[i * 3]!;
      albRgba[i * 4 + 1] = rawAlb[i * 3 + 1]!;
      albRgba[i * 4 + 2] = rawAlb[i * 3 + 2]!;
      albRgba[i * 4 + 3] = 255;
    }
    scene.groundCoverSurface = GroundCoverSurface.fromHeightfield({
      originX: t.originX,
      originZ: t.originZ,
      sizeX: t.sizeX,
      sizeZ: t.sizeZ,
      width: t.gridRes,
      height: t.gridRes,
      worldHeights: new Float32Array(loaded.gcBuf, t.heightOffset, t.heightBytes / 4),
      densityMap: {
        width: t.densityWidth,
        height: t.densityHeight,
        data: new Uint8Array(loaded.gcBuf, t.densityOffset, t.densityBytes)
      },
      albedoMap: { width: t.albedoWidth, height: t.albedoHeight, data: albRgba },
      flatGroundColor: [0.042, 0.068, 0.022]
    });

    // Layer 0 (Channel R): Slender sweeping Ghost-of-Tsushima curved meadow grass carpet (silky continuity to 150m!)
    scene.addGroundCoverLayer(
      new GroundCoverLayer({
        name: "alpine_meadow_blades",
        enabled: groundCoverEnabled,
        densityChannel: 0,
        cellSize: 0.24,
        bladesPerCell: 4,
        maxDistance: groundCoverMaxDist,
        fadeStartDistance: groundCoverMaxDist * 0.70,
        lodDistance: 28,
        bladeWidth: 0.024,
        bladeHeight: 0.44,
        heightRandomness: 0.50,
        leanMin: 0.16,
        leanMax: 0.54,
        curveFactor: 0.74,
        clumpScale: 2.2,
        clumpStrength: 0.68,
        distanceWidening: 2.10,
        minSlopeCos: 0.50,
        minDensity: 0.04,
        seed: 101,
        baseColor: [0.016, 0.032, 0.008],
        tipColor: [0.088, 0.128, 0.026],
        clumpColor: [0.185, 0.152, 0.046],
        subsurfaceColor: [0.34, 0.54, 0.08],
        subsurfaceWeight: 0.48,
        subsurfacePower: 7.0,
        subsurfaceThickness: 0.28,
        roughness: 0.54,
        windStrength: 0.11,
        windFlutter: 0.22,
        rootAo: 0.24,
        rootColorBlend: 0.44,
        rootNormalBlend: 0.58
      })
    );

    // Real PolyHaven 3D Photogrammetry Mesh Prototypes (Grass Tufts + Golden Seed Heads + Woodland Ferns!)
    const meshByKey = new Map((loaded.gcMeta.meshes ?? []).map((m) => [m.key, m]));
    const addMeshLayer = (
      key: string,
      opts: {
        readonly densityChannel: 0 | 1 | 2 | 3;
        readonly cellSize: number;
        readonly maxDistance: number;
        readonly scale: number;
        readonly minDensity: number;
        readonly seed: number;
        readonly roughness: number;
        readonly sssWeight: number;
        readonly sssColor: readonly [number, number, number];
        readonly slopeAlign: number;
        readonly baseTint?: readonly [number, number, number];
      }
    ) => {
      const gm = meshByKey.get(key);
      if (!gm) return;
      const albMips: CoverageMipLevel[] = gm.albedoMips.map((m) => ({
        width: m.width,
        height: m.height,
        data: new Uint8Array(loaded.gcBuf, m.offset, m.bytes)
      }));
      const normMips: CoverageMipLevel[] | undefined = gm.normalMips
        ? gm.normalMips.map((m) => ({
            width: m.width,
            height: m.height,
            data: new Uint8Array(loaded.gcBuf, m.offset, m.bytes)
          }))
        : undefined;
      const proto: GroundCoverMeshPrototype = {
        name: gm.name,
        positions: new Float32Array(loaded.gcBuf, gm.posOffset, gm.posBytes / 4),
        normals: new Float32Array(loaded.gcBuf, gm.normOffset, gm.normBytes / 4),
        uvs: new Float32Array(loaded.gcBuf, gm.uvOffset, gm.uvBytes / 4),
        indices: new Uint32Array(loaded.gcBuf, gm.idxOffset, gm.idxBytes / 4),
        albedoMap: { width: gm.albedoWidth, height: gm.albedoHeight, data: albMips[0]!.data, mips: albMips },
        normalMap: normMips
          ? { width: normMips[0]!.width, height: normMips[0]!.height, data: normMips[0]!.data, mips: normMips }
          : undefined,
        alphaCutoff: gm.alphaCutoff,
        baseScale: opts.scale,
        slopeAlign: opts.slopeAlign
      };
      scene.addGroundCoverLayer(
        new GroundCoverLayer({
          name: `mesh_${gm.key}`,
          mesh: proto,
          enabled: groundCoverEnabled,
          densityChannel: opts.densityChannel,
          cellSize: opts.cellSize,
          bladesPerCell: 1,
          maxDistance: opts.maxDistance,
          fadeStartDistance: opts.maxDistance * 0.72,
          heightRandomness: 0.44,
          minSlopeCos: 0.42,
          minDensity: opts.minDensity,
          seed: opts.seed,
          baseColor: opts.baseTint ?? [1, 1, 1],
          subsurfaceColor: opts.sssColor,
          subsurfaceWeight: opts.sssWeight,
          subsurfacePower: 7.5,
          subsurfaceThickness: 0.30,
          roughness: opts.roughness,
          windStrength: 0.09,
          windFlutter: 0.16,
          rootAo: 0.28,
          rootColorBlend: 0.38,
          rootNormalBlend: 0.46,
          slopeAlign: opts.slopeAlign
        })
      );
    };

    // Real 3D Photogrammetry Tall Meadow Grass Clumps (near/mid visual richness!)
    addMeshLayer("grass_tall_a", {
      densityChannel: 0, cellSize: 0.72, maxDistance: 56, scale: 1.55, minDensity: 0.08, seed: 211,
      roughness: 0.56, sssWeight: 0.42, sssColor: [0.34, 0.54, 0.08], slopeAlign: 0.35
    });
    addMeshLayer("grass_tall_b", {
      densityChannel: 0, cellSize: 0.92, maxDistance: 48, scale: 1.48, minDensity: 0.12, seed: 307,
      roughness: 0.58, sssWeight: 0.40, sssColor: [0.42, 0.48, 0.10], slopeAlign: 0.35
    });
    // Real 3D Golden Dry-Grass / Seed Clumps in Sunlit Glades (Channel B)
    addMeshLayer("grass_seed_c", {
      densityChannel: 2, cellSize: 0.85, maxDistance: 46, scale: 1.45, minDensity: 0.10, seed: 419,
      roughness: 0.62, sssWeight: 0.36, sssColor: [0.48, 0.46, 0.12], slopeAlign: 0.38
    });
    // Real 3D Photogrammetry Woodland Ferns along Forest Floor & Creek Banks (Channel G)
    addMeshLayer("fern_woodland", {
      densityChannel: 1, cellSize: 1.05, maxDistance: 64, scale: 1.65, minDensity: 0.10, seed: 523,
      roughness: 0.58, sssWeight: 0.46, sssColor: [0.28, 0.50, 0.10], slopeAlign: 0.40
    });

    scene.impostorSwitchPixels = savedAutoSwitchPx;
    scene.impostorHysteresis = 0.15;
    scene.minInstancePixels = 5.0;
    scene.contactShadows.enabled = false;
    scene.contactShadows.maxLocalLights = 0;
  });
  tImpostorUploadMs = Math.round(performance.now() - bootStartedAt);
  if (closed) return;

  applyLabPreset(selectedPreset);

  mountLibraryPanel({
    id: "foliage-lab",
    panel,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => (navMode === "walk" ? walk : orbit),
    canvas,
    modules: ["vsm", "ao", "sssr", "gi"],
    physicalSky: true,
    nativeBaseline: false,
    toneMapping: "engine",
    cameraPresets: {
      label: "展区机位 (1–7)",
      choices: VIEWPOINTS.map((vp) => ({ value: vp.id, label: vp.label })),
      read: () => selectedViewpoint,
      write: (value) => setViewpoint(value as ViewpointId)
    },
    postProcess: {
      onPostProcessChange: () => {
        if (renderer) {
          renderer.bloom_enabled = scene.postProcess.bloom.enabled;
          renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
          renderer.invalidateTemporalHistory();
        }
      }
    },
    weather: {
      onWeatherChange: () => { renderer?.invalidateTemporalHistory(); },
      onControllerReady: (ctrl) => { weatherPanelCtrl = ctrl; }
    },
    resetCamera: () => setViewpoint(selectedViewpoint),
    release: close,
    report,
    framing: () => ({ center: [0, 35, 0], radius: 1300 })
  });
  panel.open(panel.directory("场景"));

  const foliageSet = new Set<number>(activeTierMeta.foliageMaterialIndices);
  const tMats = activeTierMeta.terrainMaterialIndices ?? {};
  const capturedTerrainMats: {
    main?: StandardMaterial;
    detailMeadow?: StandardMaterial;
    detailForest?: StandardMaterial;
    detailRock?: StandardMaterial;
  } = {};
  const impostorByModel = new Map<number, CookedModelImpostorBinding>(
    Object.entries(activeTierMeta.impostorByModel).map(([k, v]) => [Number(k), v])
  );

  cooked = await loadCookedScene(
    renderer,
    scene,
    tierReleaseBase,
    abort.signal,
    () => {},
    256 * 1024 * 1024,
    (materials, materialIndex) => {
      if (materialIndex === undefined) return;
      if (foliageSet.has(materialIndex)) {
        for (const mat of materials) {
          // Exact 1:1 botanical SSS parity with v3 8x8@256px baker
          mat.translucency_color.set(0.76, 0.94, 0.22, 1);
          mat.translucency_weight = 0.50;
          mat.subsurface_power = 5.0;
          mat.subsurface_thickness = 0.26;
        }
      }
      if (materialIndex === tMats.main && materials[0]) capturedTerrainMats.main = materials[0];
      else if (materialIndex === tMats.detailMeadow && materials[0]) capturedTerrainMats.detailMeadow = materials[0];
      else if (materialIndex === tMats.detailForest && materials[0]) capturedTerrainMats.detailForest = materials[0];
      else if (materialIndex === tMats.detailRock && materials[0]) capturedTerrainMats.detailRock = materials[0];
    },
    undefined,
    camera,
    impostorByModel,
    undefined,
    preloadedRelease
  );
  if (closed) return;

  // Wire 3-layer Height-Modulated 1K PolyHaven Photogrammetry Detail PBR Terrain via native AppearanceGraph!
  if (
    capturedTerrainMats.main &&
    capturedTerrainMats.detailMeadow &&
    capturedTerrainMats.detailForest &&
    capturedTerrainMats.detailRock
  ) {
    const ok = applyTerrainDetailSplatGraph(
      capturedTerrainMats.main,
      capturedTerrainMats.detailMeadow,
      capturedTerrainMats.detailForest,
      capturedTerrainMats.detailRock,
      labMeta?.terrainDetailMeans
    );
    if (ok) {
      renderer.invalidateTemporalHistory();
    }
  }

  tLoadCookedMs = Math.round(performance.now() - bootStartedAt);
  panel.setEnabled(true);
  panel.invalidate();

  const perfCapture = createPerformanceCapture({
    getRenderer: () => renderer,
    isReady: () => Boolean(renderer && renderer.frame_count > 5 && !renderer.sceneUsesBootstrapShading(scene)),
    isDisposed: () => closed,
    hasFailed: () => failedMessage !== null,
    report,
    isPlaying: () => windEnabled,
    timeSeconds: () => (performance.now() - bootStartedAt) / 1000,
    cloudsEnabled: () => Boolean(scene.weather.snapshot().controls.cloudsEnabled)
  });

  pacing = new ExampleFramePacing(
    query.get("perf") === "1" ? "max-throughput" : "interactive",
    (delta) => {
      weatherPanelCtrl?.tick(delta);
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
    __foliageLab: {
      report,
      capturePerformance: (frames = 45, mode: "full" | "work" | "span" | "off" = "full") =>
        perfCapture.capture(frames, mode),
      setViewpoint,
      focusSpecies,
      setLabPreset: applyLabPreset,
      setFoliageMode: applyFoliageMode,
      setImpostorDebugOverlay: (on: boolean) => {
        scene.impostorDebugOverlay = Boolean(on);
        renderer?.invalidateTemporalHistory();
      },
      setCamera: setCameraPose,
      setHudHidden: (hidden: boolean) => document.body.classList.toggle("fl-hud-hidden", hidden),
      setPanelCollapsed: (collapsed: boolean) => {
        const btn = document.querySelector(".example-rail-toggle") as HTMLButtonElement | null;
        const el = document.querySelector(".example-debug-panel");
        const isCollapsed = el?.classList.contains("is-collapsed") ?? false;
        if (btn && isCollapsed !== collapsed) btn.click();
      },
      setGeometryTuning: (opts: { impostorSwitchPixels?: number; minInstancePixels?: number; sseThreshold?: number }) => {
        if (opts.impostorSwitchPixels !== undefined) scene.impostorSwitchPixels = opts.impostorSwitchPixels;
        if (opts.minInstancePixels !== undefined) scene.minInstancePixels = opts.minInstancePixels;
        if (renderer && opts.sseThreshold !== undefined) renderer.packed_visibility_sse_threshold = opts.sseThreshold;
        renderer?.invalidateTemporalHistory();
      },
      setVsmSettings: (patch: Parameters<Renderer["setVsmSettings"]>[0]) => {
        renderer?.setVsmSettings(patch);
        renderer?.invalidateTemporalHistory();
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
      readVsmGpuStats: async () => {
        if (!renderer?.device) return null;
        const diag = renderer.vsmDiagnostics();
        if (!diag) return null;
        const dev = renderer.device;
        const readU32 = async (buf: GPUBuffer, offset: number, count: number): Promise<number[]> => {
          const byteLen = Math.max(4, Math.ceil((count * 4) / 4) * 4);
          const alignedOff = Math.floor(offset / 4) * 4;
          const staging = dev.createBuffer({ size: byteLen, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const enc = dev.createCommandEncoder();
          enc.copyBufferToBuffer(buf, alignedOff, staging, 0, byteLen);
          dev.queue.submit([enc.finish()]);
          await staging.mapAsync(GPUMapMode.READ);
          const out = Array.from(new Uint32Array(staging.getMappedRange().slice(0)));
          staging.unmap();
          staging.destroy();
          return out;
        };
        const [allocHdr, telemetry, rasterWords] = await Promise.all([
          readU32(diag.dirtyPages.buffer, 0, 4),
          readU32(diag.allocationFailure.buffer, 0, 8),
          readU32(diag.rasterWork.buffer, 0, 20)
        ]);
        return {
          dirtyAttempted: allocHdr[0],
          dirtyWritten: allocHdr[1],
          dirtyOverflow: allocHdr[2],
          allocFailureFine: telemetry[0],
          allocFailureCoarse: telemetry[3],
          dirtyBacklog: telemetry[7],
          staticDirtyPages: rasterWords[14],
          dynamicOnlyPages: rasterWords[15],
          triangles: rasterWords[8]
        };
      },
      getDiagnostics: () => ({
        startupTimingsMs: {
          assetsMs: tAssetsMs,
          impostorUploadMs: tImpostorUploadMs,
          loadCookedMs: tLoadCookedMs,
          firstFrameMs: firstFrameMs === null ? null : Math.round(firstFrameMs),
          settledMs: settledMs === null ? null : Math.round(settledMs)
        },
        speciesCatalog: labMeta?.speciesCatalog ?? [],
        tier: activeTierMeta,
        vsm: renderer ? { settings: renderer.vsmSettings, capabilities: renderer.vsmCapabilities } : null,
        streaming: renderer?.geometryStreamingEvidence(scene) ?? null,
        textureResidency: renderer?.graphics.texture_residency_if_created?.evidence() ?? null,
        refinement: renderer?.sceneRefinementEvidence(scene) ?? null,
        renderer: renderer ? { frameCount: renderer.frame_count, impostorSwitchPixels: scene.impostorSwitchPixels } : null
      })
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
    if (e.key >= "1" && e.key <= "7") {
      const vp = VIEWPOINTS[Number(e.key) - 1];
      if (vp) setViewpoint(vp.id);
    } else if (e.key === "m" || e.key === "M") {
      setNavMode(navMode === "walk" ? "orbit" : "walk");
    } else if (e.key === "h" || e.key === "H") {
      document.body.classList.toggle("fl-hud-hidden");
    }
  });
  window.addEventListener("resize", updateViewportSize);
  window.addEventListener("beforeunload", () => { void close(); });
}

void start().catch(fail);
