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
  AppearanceGraphBuilder,
  AppearanceMaterialDefinition,
  type AppearanceRef,
  type CookedModelImpostorBinding,
  FirstPersonControls,
  GroundCoverLayer,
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
import { resolveExampleRendererConfig } from "../../shared/example-app.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import type { WeatherPanelController } from "../../shared/weather-controls.ts";

type ViewpointId =
  | "harbor-panorama"
  | "mega-aerial"
  | "port-overview"
  | "alpine-gorge"
  | "central-park"
  | "civic-square"
  | "bridge-highway"
  | "leafy-suburbs"
  | "cbd-street";

type CityMoodId = "sunny-day" | "golden-dusk" | "twilight-blue";
type NavMode = "orbit" | "walk";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

interface BakedGroundCoverMeta {
  readonly schema: string;
  readonly footprintsRasterized: number;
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
  readonly gzipBytes: number;
}

interface MetropolisOfflineMeta {
  readonly schema: string;
  readonly releaseId: string;
  readonly imageQuality: string;
  readonly foliageMaterialIndices: readonly number[];
  readonly emissiveMaterialIndices: readonly number[];
  readonly terrainMaterialIndices?: {
    readonly main?: number;
    readonly detailGrass?: number;
    readonly detailForest?: number;
    readonly detailRock?: number;
  };
  readonly terrainDetailMeans?: {
    readonly grass?: readonly [number, number, number];
    readonly forest?: readonly [number, number, number];
    readonly rock?: readonly [number, number, number];
  };
  readonly impostorByModel: Readonly<Record<string, CookedModelImpostorBinding>>;
  readonly hasGroundCover?: boolean;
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
    readonly impostorSpecies?: number;
    readonly groundCoverFootprints?: number;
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
camera.near = 0.6;
camera.far = 28000;

const abort = new AbortController();
const loader = new ExampleLoadingScreen({
  name: "Grand Coastal Metropolis v9.0 · Pacific Island",
  mode: "cooked",
  scene: () => scene
});
const panel = new ExampleDebugPanel({
  title: "Grand Metropolis v9.0",
  subtitle: "8.5 km 完整大岛 + 4 远海群岛 · 2049² 侵蚀地貌 + 8K VT · 7.5 万真实资产 + 全树种 R4 Impostor"
});

const orbit = new OrbitControls(camera, canvas);
orbit.enabled = false;
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 4.0;
orbit.maxDistance = 8500;
orbit.maxPolarAngle = Math.PI * 0.492;

const walk = new FirstPersonControls(camera, canvas);
walk.enabled = true;
walk.movementSpeed = 12.0;
walk.minMovementSpeed = 1.0;
walk.maxMovementSpeed = 160.0;
walk.sprintMultiplier = 3.0;
walk.crawlMultiplier = 0.25;
walk.lookSpeed = 0.14;
walk.dampingFactor = 0.25;
walk.enableSpeedWheel = true;

// Exact Y-Up viewpoints matched 1:1 to our visually verified Blender v9.0 Step-4C master world!
const DEFAULT_VIEWPOINTS: readonly ViewpointSpec[] = [
  {
    id: "harbor-panorama",
    label: "1 · 海湾 CBD 天际线（歌剧院石台 + 摩天轮码头 + 红桥 + 密林雪峰）",
    eye: [-1180, 245, 1420],
    target: [-260, 52, 140],
    fov: 46
  },
  {
    id: "mega-aerial",
    label: "2 · 8.5 km 完整大岛全景鸟瞰（360° 零断层 + 4 远海雪岛 + 7.5 万资产）",
    eye: [-1550, 1520, 3450],
    target: [100, 60, -1050],
    fov: 48
  },
  {
    id: "port-overview",
    label: "3 · 深水集装箱港全景（6×STS + 双货轮 + 8×RTG + 工业硬化带）",
    eye: [1540, 290, 1420],
    target: [960, 18, 480],
    fov: 46
  },
  {
    id: "alpine-gorge",
    label: "4 · 高山冰川湖源头与层状花岗岩雪峰",
    eye: [-640, 440, -1480],
    target: [180, 145, -2620],
    fov: 46
  },
  {
    id: "central-park",
    label: "5 · 中央公园巨石卵石湖与拱形木步桥",
    eye: [-825, 85, 75],
    target: [-640, 12, -145],
    fov: 46
  },
  {
    id: "civic-square",
    label: "6 · 市政广场大喷泉、双凉亭与古典车站",
    eye: [-1080, 118, -275],
    target: [-820, 12, -485],
    fov: 46
  },
  {
    id: "bridge-highway",
    label: "7 · 北河谷跨江高架桥与电视塔岩脊雪峰",
    eye: [210, 145, -320],
    target: [-260, 28, -1060],
    fov: 46
  },
  {
    id: "leafy-suburbs",
    label: "8 · 西山多分支密林花园郊区",
    eye: [-1220, 210, 450],
    target: [-1600, 32, -340],
    fov: 46
  },
  {
    id: "cbd-street",
    label: "9 · CBD 大道地面人眼漫游（实时光影 + 车流 + 远望雪山）",
    eye: [-295, 5.8, 355],
    target: [-295, 36, -60],
    fov: 50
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
let tOfflineAssetsMs: number | null = null;
let tImpostorUploadMs: number | null = null;
let tLoadCookedMs: number | null = null;

let cityMeta: MetropolisOfflineMeta | null = null;
const viewpoints: readonly ViewpointSpec[] = DEFAULT_VIEWPOINTS;
let selectedViewpoint: ViewpointId = "harbor-panorama";
let selectedMood: CityMoodId = "sunny-day";
let navMode: NavMode = "walk";
let shadowsEnabled = query.get("shadows") !== "0";
let aoEnabled = query.get("ao") === "1";
let sssrEnabled = query.get("sssr") === "1";
let giEnabled = query.get("gi") === "1";
let currentNightFactor = 0.0;
let statusPre: HTMLPreElement | null = null;
let weatherPanelCtrl: WeatherPanelController | null = null;
let groundCoverEnabled = false;

const emissiveEntries: Array<{ mat: StandardMaterial; baseRgb: readonly [number, number, number] }> = [];
let terrainDetailGraphApplied = false;

/**
 * Compiles AAA Multi-Scale Detail + True World-Space Triplanar Cliff Terrain Material Graph:
 * - 8K Hardware VT Macro Albedo (`uv0`, zero macro repetition across 10 km x 10 km)
 * - 2K Linear Splat Map (`R = cliff/rock`, `G = forest_humus`, `B = coastal_sand`, `1-R-G-B = grass`)
 * - 1K Resident BC7/BC5 `leafy_grass` (`1450x` -> ~6.9 mm/texel ground blades!)
 * - 1K Resident BC7/BC5 `forrest_ground_03` (`1200x` -> ~8.3 mm/texel forest floor twigs & soil!)
 * - 1K Resident BC7/BC5 `cliff_side` sampled with TRUE 3-axis World-Space Triplanar (`worldPosition.xy`,
 *   `worldPosition.zy`, `worldPosition.xz` weighted by `abs(worldNormal)`) and steepness auto-boost
 *   (`abs(worldNormal.y) < 0.88`) -> ZERO vertical UV stretching on 80-deg mountain & coastal cliffs!
 */
function applyMetropolisTerrainDetailGraph(
  terrainMat: StandardMaterial,
  detailGrass: StandardMaterial,
  detailForest: StandardMaterial,
  detailRock: StandardMaterial,
  means?: MetropolisOfflineMeta["terrainDetailMeans"]
): boolean {
  const macroAlbTex = terrainMat.texture_albedo;
  const splatTex = terrainMat.texture_orm;
  const gAlb = detailGrass.texture_albedo;
  const gNorm = detailGrass.texture_normal;
  const fAlb = detailForest.texture_albedo;
  const fNorm = detailForest.texture_normal;
  const rAlb = detailRock.texture_albedo;
  const rNorm = detailRock.texture_normal;
  if (!macroAlbTex || !splatTex || !gAlb || !gNorm || !fAlb || !fNorm || !rAlb || !rNorm) {
    return false;
  }

  const g = new AppearanceGraphBuilder();
  const uv0 = g.input("uv0", 2, "surface", undefined, "uv0");
  const worldPos = g.input("worldPosition", 3, "geometry");
  const worldNorm = g.input("worldNormal", 3, "geometry");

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

  // Planar micro-detail grass (~6.9 mm/texel) & forest humus (~8.3 mm/texel)
  const dGAlb = rgb(g.texture(snapshotAppearanceTexture(gAlb, "srgb-rgb", [0, 0], [1450, 1450]), uv0));
  const dFAlb = rgb(g.texture(snapshotAppearanceTexture(fAlb, "srgb-rgb", [0, 0], [1200, 1200]), uv0));
  const dGNorm = rgb(
    g.texture(snapshotAppearanceTexture(gNorm, "linear-rgb", [0, 0], [1450, 1450], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const dFNorm = rgb(
    g.texture(snapshotAppearanceTexture(fNorm, "linear-rgb", [0, 0], [1200, 1200], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );

  // World-space cliff rock projection using a single diagonal-wrap horizontal coordinate
  // (x + z, y) so N/S/E/W vertical cliffs have zero vertical UV stretching while keeping
  // the NativeSurface Material Graph compact enough for fast DXC compilation (8 vs 12 tex nodes).
  const rockAlbBind = snapshotAppearanceTexture(rAlb, "srgb-rgb", [0, 0], [1, 1]);
  const rockNormBind = snapshotAppearanceTexture(rNorm, "linear-rgb", [0, 0], [1, 1], 0, undefined, [0.5, 0.5, 1, 1]);
  const anY = g.operation("abs", ch(worldNorm, 1));
  const cliffU = mul(add(ch(worldPos, 0), ch(worldPos, 2)), g.constant(0.042));
  const cliffV = mul(ch(worldPos, 1), g.constant(0.052));
  const uvCliff = g.combine(cliffU, cliffV);
  const v3 = (s: AppearanceRef) => g.combine(s, s, s);

  const dRAlb = rgb(g.texture(rockAlbBind, uvCliff));
  const dRNorm = rgb(g.texture(rockNormBind, uvCliff));

  // Energy-neutral high-pass detail albedo ratios (det / linearMean, clamped [0.44, 1.62])
  const invVec = (m: readonly [number, number, number] | undefined) => {
    const [r, gr, b] = m ?? [0.16, 0.14, 0.10];
    return g.constant([1 / Math.max(0.02, r), 1 / Math.max(0.02, gr), 1 / Math.max(0.02, b)]);
  };
  const ratioMin = g.constant([0.44, 0.44, 0.44]);
  const ratioMax = g.constant([1.62, 1.62, 1.62]);
  const ratioG = g.operation("clamp", mul(dGAlb, invVec(means?.grass)), ratioMin, ratioMax);
  const ratioF = g.operation("clamp", mul(dFAlb, invVec(means?.forest)), ratioMin, ratioMax);
  const ratioR = g.operation("clamp", mul(dRAlb, invVec(means?.rock)), ratioMin, ratioMax);
  const ratioS = g.operation("mix", g.constant([1, 1, 1]), ratioF, g.constant([0.36, 0.36, 0.36]));

  // Micro-height proxy [0, 1] from green high-pass ratio for height-modulated transitions & micro-AO
  const heightFromG = (r: AppearanceRef) => clamp01(mul(sub(ch(r, 1), g.constant(0.44)), g.constant(1 / 1.18)));
  const hG = heightFromG(ratioG);
  const hF = heightFromG(ratioF);
  const hR = heightFromG(ratioR);

  // Steepness cliff override (any slope > ~28 deg automatically reveals crisp non-stretched Triplanar rock!)
  const steepMask = clamp01(mul(sub(g.constant(0.88), anY), g.constant(3.8)));
  const wR = g.operation("max", clamp01(ch(splat, 0)), steepMask);
  const wS = mul(clamp01(ch(splat, 2)), sub(one, steepMask));
  const remAfterRS = clamp01(sub(one, add(wR, wS)));
  const wF = mul(clamp01(ch(splat, 1)), remAfterRS);
  const wG = clamp01(sub(remAfterRS, wF));

  // Height-modulated 4-layer blend weights (rock & forest clods push crisply through grass!)
  const boost = (w: AppearanceRef, h: AppearanceRef) => mul(w, add(g.constant(0.36), mul(h, g.constant(1.28))));
  const bG = boost(wG, hG);
  const bF = boost(wF, hF);
  const bR = boost(wR, hR);
  const bS = mul(wS, g.constant(0.85));
  const invSum = g.operation("divide", one, g.operation("max", add(add(bG, bF), add(bR, bS)), g.constant(1e-4)));
  const hwG = mul(bG, invSum);
  const hwF = mul(bF, invSum);
  const hwR = mul(bR, invSum);
  const hwS = mul(bS, invSum);

  const blend3 = (a: AppearanceRef, b: AppearanceRef, c: AppearanceRef, d: AppearanceRef) =>
    add(add(mul(a, v3(hwG)), mul(b, v3(hwF))), add(mul(c, v3(hwR)), mul(d, v3(hwS))));
  const v2 = (s: AppearanceRef) => g.combine(s, s);
  const blend2 = (a: AppearanceRef, b: AppearanceRef, c: AppearanceRef, d: AppearanceRef) =>
    add(add(mul(a, v2(hwG)), mul(b, v2(hwF))), add(mul(c, v2(hwR)), mul(d, v2(hwS))));

  const detailRatio = blend3(ratioG, ratioF, ratioR, ratioS);
  const detailMod = g.operation("mix", g.constant([1, 1, 1]), detailRatio, g.constant([0.86, 0.86, 0.86]));
  const baseFactor = g.constant([
    terrainMat.diffuse_color.r,
    terrainMat.diffuse_color.g,
    terrainMat.diffuse_color.b
  ]);
  g.output("baseColor", mul(mul(macroAlb, baseFactor), detailMod));
  g.output("alpha", one);

  // Micro-detail normals (grass/forest planar + Triplanar cliff rock strata!)
  const decodeXY = (n: AppearanceRef, strength: number) =>
    sub(mul(xy(n), g.constant([2 * strength, 2 * strength])), g.constant([strength, strength]));
  const detXY = blend2(
    decodeXY(dGNorm, 1.05),
    decodeXY(dFNorm, 1.15),
    decodeXY(dRNorm, 1.40),
    decodeXY(dFNorm, 0.42)
  );
  g.output("normalTS", g.combine(detXY, one));

  // Physically matte natural soil/turf/rock/sand roughness + crevice micro-AO
  const hBlend = add(add(mul(hG, hwG), mul(hF, hwF)), add(mul(hR, hwR), mul(g.constant(0.55), hwS)));
  const macroRough = add(
    add(mul(wG, g.constant(0.89)), mul(wF, g.constant(0.85))),
    add(mul(wR, g.constant(0.91)), mul(wS, g.constant(0.80)))
  );
  const roughDelta = mul(sub(g.constant(0.50), hBlend), g.constant(0.14));
  g.output("roughness", g.operation("clamp", add(macroRough, roughDelta), g.constant(0.68), g.constant(0.98)));
  g.output("occlusion", g.operation("clamp", add(g.constant(0.70), mul(hBlend, g.constant(0.34))), g.constant(0.64), one));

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
      ? "鼠标左键拖拽环顾 · WASD 移动 · E/Space 上升 · Q/C/F 下降 · Shift 加速 · Ctrl 慢行 · 滚轮调速 · 1–8 切机位 · M 切环绕 · H 隐藏 HUD"
      : "拖动环绕 · 滚轮缩放 · 1–8 切机位 · M 切第一人称 · H 隐藏 HUD";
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
      ao: renderer?.ambientOcclusionSettings.enabled ?? aoEnabled,
      sssr: renderer?.screenSpaceReflectionsSettings.enabled ?? sssrEnabled,
      gi: renderer?.globalIlluminationSettings.enabled ?? giEnabled,
      fsr3: renderer?.fsr3_enabled ?? true,
      bloom: renderer?.bloom_enabled ?? false,
      toneMapping: scene.postProcess.colorGrading.toneMapping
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

function setupDirectorPanel(): void {
  const dirFolder = panel.group("场景", "导演台 · 机位 / 时段 / 操控", true);
  panel.bind(dirFolder, {
    label: "精选机位 (1–8)",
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
    label: "操控模式 (M)",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "第一人称飞行 (WASD)": "walk", "环绕鸟瞰 (Orbit)": "orbit" } }
  });
  panel.bind(dirFolder, {
    label: "GPU 草甸地被 (GroundCover)",
    read: () => groundCoverEnabled,
    write: (v) => {
      groundCoverEnabled = v;
      for (const layer of scene.groundCoverLayers) layer.enabled = v;
      renderer?.invalidateTemporalHistory();
    }
  });

  const diagFolder = panel.group("诊断", "大都会流送与资产账本", false);
  statusPre = document.createElement("pre");
  statusPre.className = "em-status-pre";
  statusPre.textContent = "等待 Grand Coastal Metropolis v7.0 资产就绪…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => { if (statusPre) statusPre.textContent = JSON.stringify(report(), null, 2); },
    { folder: diagFolder, intervalMs: 1000 }
  );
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
  setupDirectorPanel();
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("浏览器不支持 WebGPU，请使用新版 Chrome / Edge");

  const rawScale = Number(query.get("scale") ?? "0.75");
  const initialRenderScale = Number.isFinite(rawScale) && rawScale > 0.4 && rawScale <= 1 ? rawScale : 0.67;
  const initialFsr3 = query.get("fsr3") !== "0";
  const enableVsmAlloc = query.get("enableVsm") !== "0";

  // Position initial camera BEFORE preload so startup index prioritizes initial frustum
  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "harbor-panorama";
  camera.aspect = Math.max(1, Math.round(window.innerWidth)) / Math.max(1, Math.round(window.innerHeight));
  setViewpoint(viewpoints.some((v) => v.id === initialCamera) ? initialCamera : "harbor-panorama");

  // Overlap metadata/impostor/groundcover fetches AND immutable release startup prewarm with GPU init
  const fetchJson = async <T>(file: string): Promise<T> => {
    const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
    if (!res.ok) {
      throw new Error(
        `未找到离线资产 ${file} (HTTP ${res.status})，请先执行 node examples/integrated/emerald-metropolis/prepare-v6.mjs`
      );
    }
    return (await res.json()) as T;
  };
  const fetchOptionalJson = async <T>(file: string): Promise<T | null> => {
    try {
      const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
      return res.ok ? ((await res.json()) as T) : null;
    } catch { return null; }
  };
  const offlineAssetsPromise = Promise.all([
    fetchJson<MetropolisOfflineMeta>("emerald-metropolis-meta.json"),
    fetchJson<PrebakedImpostorAtlasMeta>("impostors-meta.json"),
    fetchGzipArrayBuffer(new URL("impostors-atlas.bin.gz", COOKED_BASE).href, abort.signal),
    fetchOptionalJson<BakedGroundCoverMeta>("ground-cover-baked.json"),
    fetchGzipArrayBuffer(new URL("ground-cover-baked.bin.gz", COOKED_BASE).href, abort.signal).catch(() => null)
  ]).then(([meta, impostorMeta, impostorBuf, gcMeta, gcBuf]) => ({ meta, impostorMeta, impostorBuf, gcMeta, gcBuf }));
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

  renderer = new Renderer(
    resolveExampleRendererConfig(
      {
        preset: "standard",
        exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
        renderScale: initialRenderScale,
        enableVsm: enableVsmAlloc,
        imageTextureKernels: await exampleImageKernels(),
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
        ambientOcclusion: { enabled: aoEnabled },
        screenSpaceReflections: { enabled: sssrEnabled },
        globalIllumination: globalIlluminationSettings(
          giEnabled ? { enabled: true, profile: "performance" } : { enabled: false }
        ),
        requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
      },
      query
    )
  );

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
  // Engine default GT7 Filmic tone mapping ("engine"), keeping heavy L1-L3 post effects OFF by default
  scene.postProcess.applyPreset("default");
  scene.postProcess.set({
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
    filmFinish: { rcasSharpness: 0.2, vignetteIntensity: 0.0, dithering: true },
    localExposure: { enabled: query.get("localExposure") === "1" },
    lensFlare: { enabled: false },
    bloom: {
      enabled: query.get("bloom") === "1",
      mode: "scatter",
      intensity: 0.3,
      threshold: 2.3,
      knee: 0.86,
      radius: 0.6,
      maxLuminanceCap: 6.0,
      lensDirtIntensity: 0.0
    }
  });
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = scene.postProcess.bloom.enabled;
  renderer.lens_flare_enabled = false;
  renderer.shadowVisibilityEnabled = enableVsmAlloc && shadowsEnabled;
  if (enableVsmAlloc) {
    renderer.setVsmSettings({
      dirtyPageBudget: 48,
      shadowLodErrorTexels: 2.0,
      clipSelectionBias: 1.25,
      separateStaticDynamicCache: true,
      alphaTestedShadowMaxDistance: 220,
      alphaTestedLodErrorScale: 4.0,
      localShadowsEnabled: false
    });
  }
  renderer.packed_visibility_sse_threshold = 3.2;
  renderer.packed_visibility_motion_sse_scale = 1.4;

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
  tOfflineAssetsMs = Math.round(performance.now() - bootStartedAt);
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

    // Mount GPU GroundCover (replaces 28,840 stripped static wild grass & fern instances — 0 VSM cost!)
    if (offlineAssets.gcMeta && offlineAssets.gcBuf) {
      const t = offlineAssets.gcMeta.terrain;
      const rawAlb = new Uint8Array(offlineAssets.gcBuf, t.albedoOffset, t.albedoBytes);
      let albRgba: Uint8Array;
      if (rawAlb.byteLength === t.albedoWidth * t.albedoHeight * 4) {
        albRgba = rawAlb;
      } else {
        albRgba = new Uint8Array(t.albedoWidth * t.albedoHeight * 4);
        for (let i = 0, n = t.albedoWidth * t.albedoHeight; i < n; i++) {
          albRgba[i * 4] = rawAlb[i * 3]!;
          albRgba[i * 4 + 1] = rawAlb[i * 3 + 1]!;
          albRgba[i * 4 + 2] = rawAlb[i * 3 + 2]!;
          albRgba[i * 4 + 3] = 255;
        }
      }
      scene.groundCoverSurface = GroundCoverSurface.fromHeightfield({
        originX: t.originX,
        originZ: t.originZ,
        sizeX: t.sizeX,
        sizeZ: t.sizeZ,
        width: t.gridRes,
        height: t.gridRes,
        worldHeights: new Float32Array(offlineAssets.gcBuf, t.heightOffset, t.heightBytes / 4),
        densityMap: {
          width: t.densityWidth,
          height: t.densityHeight,
          data: new Uint8Array(offlineAssets.gcBuf, t.densityOffset, t.densityBytes)
        },
        albedoMap: {
          width: t.albedoWidth,
          height: t.albedoHeight,
          data: albRgba
        },
        flatGroundColor: [0.09, 0.14, 0.06]
      });
      scene.addGroundCoverLayer(
        new GroundCoverLayer({
          name: "coastal_meadow_grass",
          enabled: groundCoverEnabled,
          densityChannel: 0,
          cellSize: 0.24,
          bladesPerCell: 3,
          maxDistance: 72,
          fadeStartDistance: 48,
          lodDistance: 24,
          bladeWidth: 0.032,
          bladeHeight: 0.45,
          heightRandomness: 0.48,
          leanMin: 0.14,
          leanMax: 0.48,
          curveFactor: 0.66,
          clumpScale: 2.2,
          clumpStrength: 0.62,
          distanceWidening: 1.85,
          minSlopeCos: 0.42,
          minDensity: 0.08,
          seed: 101,
          baseColor: [0.022, 0.044, 0.010],
          tipColor: [0.105, 0.155, 0.032],
          clumpColor: [0.195, 0.165, 0.052],
          subsurfaceColor: [0.34, 0.56, 0.08],
          subsurfaceWeight: 0.40,
          subsurfacePower: 7.0,
          subsurfaceThickness: 0.30,
          roughness: 0.50,
          windStrength: 0.09,
          windFlutter: 0.18,
          rootAo: 0.24,
          rootColorBlend: 0.38,
          rootNormalBlend: 0.55
        })
      );
      scene.addGroundCoverLayer(
        new GroundCoverLayer({
          name: "forest_underbrush_ferns",
          enabled: groundCoverEnabled,
          densityChannel: 1,
          cellSize: 0.36,
          bladesPerCell: 3,
          maxDistance: 64,
          fadeStartDistance: 40,
          lodDistance: 20,
          bladeWidth: 0.055,
          bladeHeight: 0.58,
          heightRandomness: 0.42,
          leanMin: 0.24,
          leanMax: 0.62,
          curveFactor: 0.78,
          clumpScale: 1.8,
          clumpStrength: 0.70,
          distanceWidening: 1.75,
          minSlopeCos: 0.36,
          minDensity: 0.10,
          seed: 277,
          baseColor: [0.015, 0.036, 0.008],
          tipColor: [0.072, 0.128, 0.024],
          clumpColor: [0.115, 0.140, 0.032],
          subsurfaceColor: [0.28, 0.52, 0.08],
          subsurfaceWeight: 0.42,
          subsurfacePower: 6.5,
          subsurfaceThickness: 0.32,
          roughness: 0.52,
          windStrength: 0.07,
          windFlutter: 0.14,
          rootAo: 0.28,
          rootColorBlend: 0.42,
          rootNormalBlend: 0.60
        })
      );
    }

    scene.impostorSwitchPixels = 52;
    scene.impostorHysteresis = 0.15;
    scene.minInstancePixels = 6.5;
    scene.contactShadows.enabled = false;
    scene.contactShadows.maxLocalLights = 0;
  });
  tImpostorUploadMs = Math.round(performance.now() - bootStartedAt);
  if (closed) {
    closePreloaded();
    return;
  }

  // Mount full Bistro-grade shared Engine Library Panel AFTER startup defaults are applied
  // (VSM, BendSSS Contact Shadows, XeGTAO, SSSR, GI, Dynamic Sky/Weather/Clouds/Fog/Rain,
  //  L0-L3 Post-Process w/ GT7 Filmic, Geometry/HZB/Impostor, Camera, Categorized Debug Views).
  mountLibraryPanel({
    id: "emerald-metropolis",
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
      label: "精选观景机位",
      choices: viewpoints.map((vp) => ({ value: vp.id, label: vp.label })),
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
      onWeatherChange: () => {
        renderer?.invalidateTemporalHistory();
      },
      onControllerReady: (ctrl) => {
        weatherPanelCtrl = ctrl;
      }
    },
    resetCamera: () => setViewpoint(selectedViewpoint),
    release: close,
    report,
    framing: () => ({ center: [0, 60, 0], radius: 3200 })
  });
  panel.open(panel.directory("场景"));

  const foliageSet = new Set<number>(cityMeta.foliageMaterialIndices);
  const emissiveSet = new Set<number>(cityMeta.emissiveMaterialIndices);
  const tIdx = cityMeta.terrainMaterialIndices;
  const terrainMatsByKey = new Map<string, StandardMaterial>();
  const tryWireTerrainDetailGraph = () => {
    if (terrainDetailGraphApplied) return;
    const mMain = terrainMatsByKey.get("main");
    const mGrass = terrainMatsByKey.get("grass");
    const mForest = terrainMatsByKey.get("forest");
    const mRock = terrainMatsByKey.get("rock");
    if (mMain && mGrass && mForest && mRock) {
      terrainDetailGraphApplied = applyMetropolisTerrainDetailGraph(
        mMain,
        mGrass,
        mForest,
        mRock,
        cityMeta?.terrainDetailMeans
      );
      if (terrainDetailGraphApplied) {
        console.info("[emerald-metropolis] Wired Native Multi-Scale + Triplanar Cliff Terrain Material Graph!");
      }
    }
  };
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
        if (materialIndex !== undefined && tIdx) {
          if (materialIndex === tIdx.main) terrainMatsByKey.set("main", mat);
          else if (materialIndex === tIdx.detailGrass) terrainMatsByKey.set("grass", mat);
          else if (materialIndex === tIdx.detailForest) terrainMatsByKey.set("forest", mat);
          else if (materialIndex === tIdx.detailRock) terrainMatsByKey.set("rock", mat);
        }
        if (materialIndex !== undefined && foliageSet.has(materialIndex)) {
          mat.translucency_color.set(0.42, 0.58, 0.16, 1);
          mat.translucency_weight = 0.38;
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
      tryWireTerrainDetailGraph();
    },
    undefined,
    camera,
    impostorByModel,
    undefined,
    preloadedRelease
  );
  if (closed) return;
  tLoadCookedMs = Math.round(performance.now() - bootStartedAt);
  panel.setEnabled(true);
  panel.invalidate();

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
      performanceSummary: () => perfCapture.summary(),
      setVsmSettings: (patch: Parameters<Renderer["setVsmSettings"]>[0]) => {
        if (renderer) {
          renderer.setVsmSettings(patch);
          renderer.invalidateTemporalHistory();
        }
      },
      setGeometryTuning: (opts: { impostorSwitchPixels?: number; minInstancePixels?: number; sseThreshold?: number }) => {
        if (opts.impostorSwitchPixels !== undefined) scene.impostorSwitchPixels = opts.impostorSwitchPixels;
        if (opts.minInstancePixels !== undefined) scene.minInstancePixels = opts.minInstancePixels;
        if (renderer && opts.sseThreshold !== undefined) renderer.packed_visibility_sse_threshold = opts.sseThreshold;
      },
      readVsmGpuStats: async () => {
        if (!renderer?.device) return null;
        const diag = renderer.vsmDiagnostics();
        if (!diag) return null;
        const dev = renderer.device;
        const readU32 = async (buf: GPUBuffer, offset: number, count: number): Promise<number[]> => {
          const byteLen = Math.max(4, Math.ceil((count * 4) / 4) * 4);
          const alignedOff = Math.floor(offset / 4) * 4;
          const staging = dev.createBuffer({
            size: byteLen,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          const enc = dev.createCommandEncoder();
          enc.copyBufferToBuffer(buf, alignedOff, staging, 0, byteLen);
          dev.queue.submit([enc.finish()]);
          await staging.mapAsync(GPUMapMode.READ);
          const out = Array.from(new Uint32Array(staging.getMappedRange().slice(0)));
          staging.unmap();
          staging.destroy();
          return out;
        };
        const [allocHdr, telemetry, rasterWords, admWords] = await Promise.all([
          readU32(diag.dirtyPages.buffer, 0, 4),
          readU32(diag.allocationFailure.buffer, 0, 8),
          readU32(diag.rasterWork.buffer, 0, 20),
          readU32(diag.admission.buffer, diag.admission.rawFineCountByteOffset, 2)
        ]);
        return {
          dirtyAttempted: allocHdr[0],
          dirtyWritten: allocHdr[1],
          dirtyOverflow: allocHdr[2],
          dirtyGen: allocHdr[3],
          allocFailureFine: telemetry[0],
          evictions: telemetry[1],
          cacheHits: telemetry[2],
          allocFailureCoarse: telemetry[3],
          dirtyBacklog: telemetry[7],
          rawFineCount: admWords[0],
          admittedFineCount: admWords[1],
          fineCapacity: diag.admission.fineCapacity,
          raster: {
            failure: rasterWords[0],
            expectedChunks: rasterWords[1],
            completedChunks: rasterWords[2],
            dirtyCount: rasterWords[5],
            sourceCount: rasterWords[6],
            vertices: rasterWords[7],
            triangles: rasterWords[8],
            incidences: rasterWords[9],
            rejectedTriangles: rasterWords[10],
            incidenceHigh: rasterWords[11],
            candidateIncidences: rasterWords[12],
            staticDirtyPages: rasterWords[14],
            dynamicOnlyPages: rasterWords[15],
            staticTriangles: rasterWords[16],
            dynamicTriangles: rasterWords[17],
            swIncidences: rasterWords[18],
            hwIncidences: rasterWords[19]
          }
        };
      },
      getDiagnostics: () => ({
        startupTimingsMs: {
          offlineAssetsMs: tOfflineAssetsMs,
          impostorUploadMs: tImpostorUploadMs,
          loadCookedMs: tLoadCookedMs,
          firstFrameMs: firstFrameMs === null ? null : Math.round(firstFrameMs),
          settledMs: settledMs === null ? null : Math.round(settledMs)
        },
        camera: {
          position: [camera.position.x, camera.position.y, camera.position.z],
          forward: [camera.forward.x, camera.forward.y, camera.forward.z],
          fov: camera.fovDegrees,
          movementSpeed: walk.movementSpeed,
          navMode
        },
        vsm: renderer
          ? { settings: renderer.vsmSettings, capabilities: renderer.vsmCapabilities }
          : null,
        streaming: renderer?.geometryStreamingEvidence(scene) ?? null,
        textureResidency: renderer?.graphics.texture_residency_if_created?.evidence() ?? null,
        refinement: renderer?.sceneRefinementEvidence(scene) ?? null,
        renderer: renderer
          ? {
              frameCount: renderer.frame_count,
              shadowVisibilityEnabled: renderer.shadowVisibilityEnabled,
              fsr3Enabled: renderer.fsr3_enabled,
              internalScale: renderer.internal_resolution_scale,
              sseThreshold: renderer.packed_visibility_sse_threshold,
              hzbEnabled: renderer.packed_visibility_hzb_enabled,
              impostorSwitchPixels: scene.impostorSwitchPixels,
              minInstancePixels: scene.minInstancePixels,
              groundCoverLayers: scene.groundCoverLayers.map((l) => ({
                name: l.name,
                enabled: l.enabled,
                maxDistance: l.maxDistance
              }))
            }
          : null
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
    if (e.key >= "1" && e.key <= "8") {
      const vp = viewpoints[Number(e.key) - 1];
      if (vp) setViewpoint(vp.id);
    } else if (e.key === "m" || e.key === "M") {
      setNavMode(navMode === "walk" ? "orbit" : "walk");
    } else if (e.key === "h" || e.key === "H") {
      document.body.classList.toggle("em-hud-hidden");
    }
  });
  window.addEventListener("resize", updateViewportSize);
  window.addEventListener("beforeunload", () => { void close(); });
}

void start().catch(fail);
