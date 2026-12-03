import {
  DataType,
  DrawSide,
  FirstPersonControls,
  Geometry,
  GroundCoverLayer,
  type GroundCoverMeshPrototype,
  GroundCoverSurface,
  load_environment_map,
  Mesh,
  OrbitControls,
  PerspectiveCamera,
  ProjectionMappingType,
  Renderer,
  Scene,
  StandardMaterial,
  Texture,
  TextureImage,
  TransparencyMode
} from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";

interface PackMaterial {
  readonly alphaMode: string;
  readonly alphaCutoff: number;
  readonly alphaInvert?: boolean;
  readonly doubleSided: boolean;
  readonly baseColor: string | null;
  readonly baseColorLayers?: readonly string[];
  readonly alpha: string | null;
  readonly normal: string | null;
  readonly normalLayers?: readonly string[];
  readonly roughness: string | null;
}

interface PackPrototype {
  readonly id: number;
  readonly name: string;
  readonly category: string;
  readonly material: string;
  readonly isFoliage: boolean;
  readonly hasImpostor: boolean;
  readonly posOff: number;
  readonly posBytes: number;
  readonly normOff: number;
  readonly normBytes: number;
  readonly uvOff: number;
  readonly uvBytes: number;
  readonly idxOff: number;
  readonly idxBytes: number;
}

interface PackGroundCoverMesh {
  readonly id: string;
  readonly object: string;
  readonly material: string;
  readonly densityChannel: 0 | 1 | 2 | 3;
  readonly authoredScale: number;
  readonly localHeightM: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly posOff: number;
  readonly posBytes: number;
  readonly normOff: number;
  readonly normBytes: number;
  readonly uvOff: number;
  readonly uvBytes: number;
  readonly idxOff: number;
  readonly idxBytes: number;
}

interface PackRiverWater {
  readonly file?: string;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly posOff: number;
  readonly posBytes: number;
  readonly normOff: number;
  readonly normBytes: number;
  readonly uvOff: number;
  readonly uvBytes: number;
  readonly idxOff: number;
  readonly idxBytes: number;
}

interface ForestPackManifest {
  readonly schema: string;
  readonly sourceBlend: string;
  readonly skyHdr?: string | null;
  readonly riverWater?: PackRiverWater | null;
  readonly terrain: {
    readonly width: number;
    readonly height: number;
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
    readonly hasSplat?: boolean;
    readonly densityRgbaWidth?: number;
    readonly densityRgbaHeight?: number;
  };
  readonly stats: {
    readonly prototypeCount: number;
    readonly totalUniqueTriangles: number;
    readonly macroInstanceCount: number;
    readonly groundCoverMeshCount?: number;
    readonly authoredGroundCoverPlacements?: number;
  };
  readonly materials: Readonly<Record<string, PackMaterial>>;
  readonly prototypes: readonly PackPrototype[];
  readonly groundCoverMeshes?: readonly PackGroundCoverMesh[];
}

type ViewpointId = "dense-forest" | "terrain-far" | "needle-backlight" | "ruins-clearing";
type WeatherId = "evening" | "daylight" | "golden" | "mist";
type NavMode = "orbit" | "walk";
type ContactShadowMode = "auto" | "on" | "off";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

const VIEWPOINTS: readonly ViewpointSpec[] = Object.freeze([
  {
    id: "dense-forest",
    label: "1 · 溪流松林 (Blender 原机位)",
    eye: [23.155, 0.922, 47.56],
    target: [13.334, 2.183, 46.163],
    fov: 44.1
  },
  {
    id: "terrain-far",
    label: "2 · 森林全景 (Terrain Far)",
    eye: [40.0, 35.0, 60.0],
    target: [-15.0, 8.0, 18.0],
    fov: 44.1
  },
  {
    id: "needle-backlight",
    label: "3 · 林间近景 (Trunk & Ferns)",
    eye: [18.385, 1.488, 44.338],
    target: [10.117, 2.153, 38.753],
    fov: 35.0
  },
  {
    id: "ruins-clearing",
    label: "4 · Montaigle 遗迹 (VSM 静动共页)",
    eye: [-29.0, 12.2, 18.0],
    target: [-48.5, 7.2, 32.0],
    fov: 48
  }
]);

interface WeatherPreset {
  readonly id: WeatherId;
  readonly label: string;
  readonly envSource: "authored" | "physical";
  readonly elevationDeg: number;
  readonly azimuthDeg: number;
  readonly sunStrength: number;
  readonly sunColor: readonly [number, number, number];
  readonly skyLuminanceScale: number;
  readonly skyIblScale: number;
  readonly exposure: number;
  readonly fogEnabled: boolean;
  readonly fogDensity: number;
  readonly fogColor: readonly [number, number, number];
  readonly fogG: number;
}

const WEATHER_PRESETS: Readonly<Record<WeatherId, WeatherPreset>> = Object.freeze({
  evening: {
    id: "evening",
    label: "原版暮光 (HDRI + 丁达尔雾)",
    envSource: "authored",
    elevationDeg: 30.85,
    azimuthDeg: -161.47,
    sunStrength: 10.5,
    sunColor: [1.0, 0.80, 0.42],
    skyLuminanceScale: 0.88,
    skyIblScale: 0.36,
    exposure: 1.15,
    fogEnabled: true,
    fogDensity: 0.0030,
    fogColor: [1.0, 0.74, 0.38],
    fogG: 0.80
  },
  daylight: {
    id: "daylight",
    label: "晴朗物理天空 (Physical Sky)",
    envSource: "physical",
    elevationDeg: 37.5,
    azimuthDeg: -158.0,
    sunStrength: 10.5,
    sunColor: [1.0, 0.94, 0.85],
    skyLuminanceScale: 1.65,
    skyIblScale: 0.62,
    exposure: 1.55,
    fogEnabled: false,
    fogDensity: 0.0006,
    fogColor: [0.92, 0.95, 1.0],
    fogG: 0.45
  },
  golden: {
    id: "golden",
    label: "金色低阳",
    envSource: "authored",
    elevationDeg: 17.5,
    azimuthDeg: -158.0,
    sunStrength: 11.5,
    sunColor: [1.0, 0.70, 0.38],
    skyLuminanceScale: 0.92,
    skyIblScale: 0.38,
    exposure: 1.32,
    fogEnabled: true,
    fogDensity: 0.0052,
    fogColor: [1.0, 0.72, 0.40],
    fogG: 0.80
  },
  mist: {
    id: "mist",
    label: "浓雾清晨",
    envSource: "authored",
    elevationDeg: 24.0,
    azimuthDeg: -161.5,
    sunStrength: 8.0,
    sunColor: [0.96, 0.90, 0.80],
    skyLuminanceScale: 1.0,
    skyIblScale: 0.52,
    exposure: 1.38,
    fogEnabled: true,
    fogDensity: 0.0085,
    fogColor: [0.95, 0.90, 0.82],
    fogG: 0.68
  }
});

const PACK_URL = "/__veg-forest";
const TEX_URL = "/__veg-forest-tex";

const canvasElement = document.querySelector<HTMLCanvasElement>("#viewport");
if (!canvasElement) throw new Error("Missing #viewport canvas");
const canvas: HTMLCanvasElement = canvasElement;
const hintElement = document.querySelector<HTMLElement>("#hint");
const query = new URLSearchParams(location.search);

const scene = new Scene();
const camera = new PerspectiveCamera({ fovDegrees: 46, near: 0.2, far: 450, aspect: 16 / 9 });
const orbit = new OrbitControls(camera, canvas);
const walk = new FirstPersonControls(camera, canvas);
orbit.minDistance = 0.25;
orbit.maxDistance = 320;
walk.enabled = false;
walk.movementSpeed = 5.0;
walk.enableSpeedWheel = true;

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "raw",
  scene: () => scene
});

const panel = new ExampleDebugPanel({
  title: "Vegetation Forest",
  subtitle: "双通道 AAA 植被 · M1–M4"
});

const abort = new AbortController();
const errors: string[] = [];
const foliageMaterials: StandardMaterial[] = [];

type GroundCoverGroupKey = "grass" | "fern" | "moss" | "litter";

interface GroundCoverGroupEntry {
  readonly layer: GroundCoverLayer;
  readonly baseCellSize: number;
  readonly baseMaxDistance: number;
  readonly baseFadeStart: number;
}

let renderer: Renderer | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
const gcGroups: Record<GroundCoverGroupKey, GroundCoverGroupEntry[]> = {
  grass: [],
  fern: [],
  moss: [],
  litter: []
};
let frameId = 0;
let startedAt = performance.now();
let ready = false;
let closed = false;
let failure: string | null = null;
let bakedImpostorCount = 0;
let bakeImpostorsMs = 0;
let macroInstanceCount = 0;
let uniqueTriangles = 0;

let selectedViewpoint: ViewpointId = "dense-forest";
let selectedWeather: WeatherId = "evening";
let navMode: NavMode = "orbit";
let envSourceMode: "authored" | "physical" = WEATHER_PRESETS.evening.envSource;
let hasAuthoredSky = false;
let sunElevationDeg = WEATHER_PRESETS.evening.elevationDeg;
let sunAzimuthDeg = WEATHER_PRESETS.evening.azimuthDeg;
let sunStrength = WEATHER_PRESETS.evening.sunStrength;
let sunColor: readonly [number, number, number] = WEATHER_PRESETS.evening.sunColor;
let skyLuminanceScale = WEATHER_PRESETS.evening.skyLuminanceScale;
let skyIblScale = WEATHER_PRESETS.evening.skyIblScale;
let fogEnabled = WEATHER_PRESETS.evening.fogEnabled;
let fogDensity = WEATHER_PRESETS.evening.fogDensity;
let fogColor: readonly [number, number, number] = WEATHER_PRESETS.evening.fogColor;
let fogG = WEATHER_PRESETS.evening.fogG;
let fixedExposure = WEATHER_PRESETS.evening.exposure;

let windEnabled = true;
let windPlaying = true;
let windSpeed = 4.5;
let windGust = 1.3;
let windTimeSeconds = 0;
let needleTranslucencyWeight = 0.52;

let gcDistanceScale = 1.0;
let gcDensityScale = 1.0;
let smoothedFps = 0;
let lastFrameAt = 0;
let statusPre: HTMLPreElement | null = null;

function fail(error: unknown): void {
  if (closed) return;
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  if (!failure) failure = message;
  errors.push(message.split("\n")[0] ?? message);
  loader.fail(error);
  panel.showError(error);
  console.error(error);
}

function updateViewportSize(): void {
  if (!renderer || closed) return;
  const fixed1080 = query.get("res") === "1080p";
  const width = fixed1080 ? 1920 : Math.max(320, Math.min(1920, Math.round(window.innerWidth)));
  const height = fixed1080 ? 1080 : Math.max(240, Math.min(1080, Math.round(window.innerHeight)));
  renderer.pixel_ratio = 1;
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function applySunAndFog(): void {
  const elevRad = (sunElevationDeg * Math.PI) / 180;
  const azimRad = (sunAzimuthDeg * Math.PI) / 180;
  const cosElev = Math.cos(elevRad);
  const dx = Math.sin(azimRad) * cosElev;
  const dy = Math.sin(elevRad);
  const dz = Math.cos(azimRad) * cosElev;
  const len = Math.hypot(dx, dy, dz) || 1;
  scene.physical_environment.setSource(envSourceMode === "authored" && hasAuthoredSky ? "authored" : "physical");
  scene.physical_environment.setSolarEnabled(true);
  scene.physical_environment.setSun(
    [dx / len, dy / len, dz / len],
    [sunColor[0] * sunStrength, sunColor[1] * sunStrength, sunColor[2] * sunStrength]
  );
  scene.physical_environment.setSkyLuminanceScale(skyLuminanceScale);
  scene.physical_environment.setSkyIblScale(skyIblScale);
  scene.physical_environment.weather.configure({ enabled: false });
  scene.volumetrics.configureHeight({
    enabled: fogEnabled,
    scattering: [fogDensity * fogColor[0], fogDensity * fogColor[1], fogDensity * fogColor[2]],
    extinction: [fogDensity * 1.12, fogDensity * 1.08, fogDensity * 1.02],
    baseHeight: -3.0,
    heightFalloff: 0.045,
    maxDistance: 240,
    g: fogG,
    solarLighting: true,
    localLighting: false,
    shadows: true
  });
  renderer?.invalidateTemporalHistory();
}

function applyWind(): void {
  scene.wind.configure({
    direction: [0.85, 0.52],
    speed: windEnabled ? windSpeed : 0,
    gust: windEnabled ? windGust : 0,
    timeSeconds: windTimeSeconds
  });
}

function setViewpoint(id: ViewpointId): void {
  const spec = VIEWPOINTS.find((v) => v.id === id) ?? VIEWPOINTS[0]!;
  selectedViewpoint = spec.id;
  camera.fovDegrees = spec.fov;
  camera.position.set(spec.eye[0], spec.eye[1], spec.eye[2]);
  orbit.target.set(spec.target[0], spec.target[1], spec.target[2]);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  walk.lookAt(orbit.target);
  walk.stop();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function setWeather(id: WeatherId): void {
  const preset = WEATHER_PRESETS[id] ?? WEATHER_PRESETS.evening;
  selectedWeather = preset.id;
  envSourceMode = preset.envSource;
  sunElevationDeg = preset.elevationDeg;
  sunAzimuthDeg = preset.azimuthDeg;
  sunStrength = preset.sunStrength;
  sunColor = preset.sunColor;
  skyLuminanceScale = preset.skyLuminanceScale;
  skyIblScale = preset.skyIblScale;
  fogEnabled = preset.fogEnabled;
  fogDensity = preset.fogDensity;
  fogColor = preset.fogColor;
  fogG = preset.fogG;
  fixedExposure = preset.exposure;
  renderer?.setFixedExposure(fixedExposure);
  applySunAndFog();
  panel.invalidate();
}

function setNavMode(mode: NavMode): void {
  navMode = mode;
  walk.enabled = mode === "walk";
  orbit.enabled = !walk.enabled;
  if (walk.enabled) {
    walk.lookAt(orbit.target);
  } else {
    walk.stop();
    orbit.reset();
  }
  if (hintElement) {
    hintElement.textContent = walk.enabled
      ? "点击画面捕获鼠标 · WASD 移动 · Q/E 升降 · Shift 加速 · Esc 释放 · 1–4 切机位"
      : "拖动环绕 · 滚轮缩放 · 1–4 切机位 · Space 暂停风场 · H 隐藏 HUD";
  }
  panel.invalidate();
}

function getContactShadowMode(): ContactShadowMode {
  const value = scene.contactShadows.enabled;
  if (value === "auto") return "auto";
  return value ? "on" : "off";
}

function setContactShadowMode(mode: ContactShadowMode): void {
  scene.contactShadows.enabled = mode === "auto" ? "auto" : mode === "on";
  renderer?.invalidateTemporalHistory();
}

function createTerrainMesh(
  manifest: ForestPackManifest,
  hfHeights: Float32Array,
  albedoTex: Texture | undefined,
  normalTex: Texture | undefined,
  worldMappedUv: boolean
): Mesh {
  const { width: w, height: h, originX, originZ, sizeX, sizeZ } = manifest.terrain;
  const pos = new Float32Array(w * h * 3);
  const norm = new Float32Array(w * h * 3);
  const uv = new Float32Array(w * h * 2);
  const idx = new Uint32Array((w - 1) * (h - 1) * 6);
  const dx = sizeX / (w - 1);
  const dz = sizeZ / (h - 1);
  const getH = (ix: number, iz: number): number =>
    hfHeights[Math.min(h - 1, Math.max(0, iz)) * w + Math.min(w - 1, Math.max(0, ix))]!;

  const uvScale = worldMappedUv ? 1 : 42;
  for (let iz = 0; iz < h; iz++) {
    for (let ix = 0; ix < w; ix++) {
      const i = iz * w + ix;
      pos[i * 3] = originX + ix * dx;
      pos[i * 3 + 1] = getH(ix, iz);
      pos[i * 3 + 2] = originZ + iz * dz;
      const nx = -(getH(ix + 1, iz) - getH(ix - 1, iz)) / (2 * dx);
      const nz = -(getH(ix, iz + 1) - getH(ix, iz - 1)) / (2 * dz);
      const inv = 1 / Math.hypot(nx, 1, nz);
      norm[i * 3] = nx * inv;
      norm[i * 3 + 1] = inv;
      norm[i * 3 + 2] = nz * inv;
      uv[i * 2] = (ix / (w - 1)) * uvScale;
      uv[i * 2 + 1] = (iz / (h - 1)) * uvScale;
    }
  }
  let ptr = 0;
  for (let iz = 0; iz < h - 1; iz++) {
    for (let ix = 0; ix < w - 1; ix++) {
      const a = iz * w + ix;
      idx[ptr++] = a;
      idx[ptr++] = a + w;
      idx[ptr++] = a + 1;
      idx[ptr++] = a + 1;
      idx[ptr++] = a + w;
      idx[ptr++] = a + w + 1;
    }
  }

  const builder = new GeometryBuilder();
  builder.name = "PolyHavenTerrainMain";
  builder.index = Attribute.from(idx, 1, "index");
  builder.addAttribute(Attribute.from(pos, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(norm, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uv, 2, GeometryAttribute.Uv0));
  builder.computeTangents();

  const geom = new Geometry(builder.toSourceGeometry({ sourceId: "polyhaven-terrain-main" }));
  const mat = new StandardMaterial();
  mat.name = "main_terrain";
  if (albedoTex) mat.texture_albedo = albedoTex;
  if (normalTex) mat.texture_normal = normalTex;
  mat.diffuse_color.set(worldMappedUv ? 0.76 : 0.56, worldMappedUv ? 0.75 : 0.54, worldMappedUv ? 0.70 : 0.44, 1);
  mat.roughness_factor = 0.92;

  const mesh = new Mesh(geom, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/** Synthesize organic multi-scale flowing forest-stream ripples (non-grid prime harmonics). */
function createWaterRippleNormalTexture(size = 512): Texture {
  const h = new Float32Array(size * size);
  const tau = Math.PI * 2;
  const waves: readonly [number, number, number, number, number][] = [
    [2, 5, 0.24, 0.7, 0.0],
    [-3, 7, 0.19, 1.9, 0.8],
    [5, -9, 0.14, 3.1, 1.6],
    [-7, 13, 0.11, 4.7, 2.5],
    [11, -15, 0.08, 0.4, 3.8],
    [-13, 21, 0.06, 2.6, 5.1],
    [19, 17, 0.045, 5.2, 1.7],
    [-23, -29, 0.035, 1.1, 4.4],
    [31, 23, 0.025, 2.9, 0.9]
  ];
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const warpA = Math.sin(tau * (u * 2 + v * 3) + 0.4) * 0.28 + Math.cos(tau * (u * 3 - v * 2) + 1.7) * 0.18;
      let val = 0;
      for (const [fx, fy, amp, ph, warp] of waves) {
        val += Math.sin(tau * (u * fx + v * fy) + ph + warpA * (0.7 + warp * 0.12)) * amp;
      }
      h[y * size + x] = val;
    }
  }
  const rgba = new Uint8Array(size * size * 4);
  const strength = 0.40;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (h[y * size + xp]! - h[y * size + xm]!) * strength;
      const dy = (h[yp * size + x]! - h[ym * size + x]!) * strength;
      const inv = 1 / Math.hypot(-dx, -dy, 1.0);
      const o = (y * size + x) * 4;
      rgba[o] = Math.round(((-dx * inv) * 0.5 + 0.5) * 255);
      rgba[o + 1] = Math.round(((-dy * inv) * 0.5 + 0.5) * 255);
      rgba[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      rgba[o + 3] = 255;
    }
  }
  const img = TextureImage.fromArrayBuffer(rgba.buffer, 4, DataType.Uint8, size, size, 1);
  img.normalized = true;
  img.color_space = 0;
  const tex = Texture.from(img);
  tex.label = "river-ripple-normal";
  return tex;
}

function createRiverWaterMesh(rwMeta: PackRiverWater, rwBuf: ArrayBuffer): Mesh {
  const pos = new Float32Array(rwBuf, rwMeta.posOff, rwMeta.posBytes / 4);
  const norm = new Float32Array(rwBuf, rwMeta.normOff, rwMeta.normBytes / 4);
  const uvSrc = new Float32Array(rwBuf, rwMeta.uvOff, rwMeta.uvBytes / 4);
  const uv = new Float32Array(uvSrc.length);
  // Crisp mountain-creek ripple frequency without far-view grid repetition
  for (let i = 0; i < uvSrc.length; i += 2) {
    uv[i] = uvSrc[i]! * 2.6;
    uv[i + 1] = uvSrc[i + 1]! * 1.7;
  }
  const idx = new Uint32Array(rwBuf, rwMeta.idxOff, rwMeta.idxBytes / 4);
  const builder = new GeometryBuilder();
  builder.name = "PolyHavenRiverWater";
  builder.index = Attribute.from(idx, 1, "index");
  builder.addAttribute(Attribute.from(pos, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(norm, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uv, 2, GeometryAttribute.Uv0));
  builder.computeTangents();

  const geom = new Geometry(builder.toSourceGeometry({ sourceId: "polyhaven-river-water" }));
  const mat = new StandardMaterial();
  mat.name = "river_flow";
  mat.diffuse_color.set(0.004, 0.008, 0.005, 1);
  mat.roughness_factor = 0.020;
  mat.metallic_factor = 0.0;
  mat.draw_side = DrawSide.Double;
  mat.texture_normal = createWaterRippleNormalTexture(512);

  const mesh = new Mesh(geom, mat);
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  return mesh;
}

function report(): Record<string, unknown> {
  const vsm = renderer?.vsmSettings;
  const activeLayers = scene.groundCoverLayers.filter((l) => l.enabled).length;
  return {
    schema: "vegetation-forest-demo-v1",
    ready,
    closed,
    failure,
    errors: [...errors],
    elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
    fps: Number(smoothedFps.toFixed(1)),
    frameCount: renderer?.frame_count ?? 0,
    viewpoint: selectedViewpoint,
    weather: selectedWeather,
    navigation: navMode,
    macroInstances: macroInstanceCount,
    uniqueTriangles,
    bakedImpostors: bakedImpostorCount,
    bakeImpostorsMs: Number(bakeImpostorsMs.toFixed(1)),
    impostorSwitchPixels: scene.impostorSwitchPixels,
    groundCoverActiveLayers: activeLayers,
    contactShadows: getContactShadowMode(),
    wind: {
      enabled: windEnabled,
      playing: windPlaying,
      speed: windSpeed,
      gust: windGust,
      timeSeconds: Number(windTimeSeconds.toFixed(2))
    },
    vsm: vsm
      ? {
          separateStaticDynamicCache: vsm.separateStaticDynamicCache,
          wpoDisableDistance: vsm.wpoDisableDistance,
          dirtyPageBudget: vsm.dirtyPageBudget,
          staticAtlasBytes: renderer?.vsmDiagnostics()?.staticAtlasBytes ?? 0
        }
      : null
  };
}

const performanceCapture = createPerformanceCapture({
  getRenderer: () => renderer,
  isReady: () => ready,
  isDisposed: () => closed,
  hasFailed: () => failure !== null,
  report,
  isPlaying: () => windPlaying,
  timeSeconds: () => windTimeSeconds,
  cloudsEnabled: () => false
});

function setupPanel(): void {
  panel.metric("FPS", () => (smoothedFps > 0 ? smoothedFps.toFixed(1) : "—"));
  panel.metric("宏观实例", () => String(macroInstanceCount));
  panel.metric("Impostor", () => `${bakedImpostorCount} 树种`);
  panel.metric("VSM WPO", () => {
    const d = renderer?.vsmSettings.wpoDisableDistance ?? 0;
    return d > 0 ? `${d} m` : "刚体档";
  });

  panel.headerAction("截图 PNG", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `vegetation-forest-${selectedViewpoint}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
  });
  panel.headerAction("60FPS 档", () => {
    renderer?.setVsmSettings({ wpoDisableDistance: 0, separateStaticDynamicCache: true });
    panel.invalidate();
  });
  panel.headerAction("风影档", () => {
    renderer?.setVsmSettings({ wpoDisableDistance: 12, separateStaticDynamicCache: true });
    panel.invalidate();
  });

  // 相机
  const camFolder = panel.group("相机", "导航与机位", true);
  panel.bind(camFolder, {
    label: "预设机位",
    read: () => selectedViewpoint,
    write: (v) => setViewpoint(v as ViewpointId),
    options: {
      options: Object.fromEntries(VIEWPOINTS.map((vp) => [vp.label, vp.id]))
    }
  });
  panel.bind(camFolder, {
    label: "导航模式",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "环绕 (Orbit)": "orbit", "自由行走 (WASD)": "walk" } }
  });
  panel.bind(camFolder, {
    label: "行走速度",
    read: () => walk.movementSpeed,
    write: (v) => {
      walk.movementSpeed = v;
    },
    disabled: () => navMode !== "walk",
    options: { min: 1, max: 25, step: 0.5 }
  });
  panel.bind(camFolder, {
    label: "视野角 FOV",
    read: () => camera.fovDegrees,
    write: (v) => {
      camera.fovDegrees = v;
      camera.update();
    },
    options: { min: 25, max: 80, step: 1 }
  });

  // 场景：M1 风场 + 次表面
  const windFolder = panel.group("场景", "M1 风场与次表面", true);
  panel.bind(windFolder, {
    label: "启用风场",
    read: () => windEnabled,
    write: (v) => {
      windEnabled = v;
      applyWind();
    }
  });
  panel.bind(windFolder, {
    label: "播放动画",
    read: () => windPlaying,
    write: (v) => {
      windPlaying = v;
    },
    disabled: () => !windEnabled
  });
  panel.bind(windFolder, {
    label: "风速 (m/s)",
    read: () => windSpeed,
    write: (v) => {
      windSpeed = v;
      applyWind();
    },
    disabled: () => !windEnabled,
    options: { min: 0, max: 15, step: 0.25 }
  });
  panel.bind(windFolder, {
    label: "阵风强度",
    read: () => windGust,
    write: (v) => {
      windGust = v;
      applyWind();
    },
    disabled: () => !windEnabled,
    options: { min: 0, max: 4, step: 0.1 }
  });
  panel.bind(windFolder, {
    label: "针叶次表面",
    read: () => needleTranslucencyWeight,
    write: (v) => {
      needleTranslucencyWeight = v;
      for (const m of foliageMaterials) {
        m.translucency_weight = v;
      }
    },
    options: { min: 0, max: 1, step: 0.05 }
  });

  // 场景：M3 通道 B 真实 PBR 3D 地被
  const gcFolder = panel.group("场景", "M3 通道 B 真实地被", true);
  const bindGroupToggle = (label: string, key: GroundCoverGroupKey) => {
    panel.bind(gcFolder, {
      label,
      read: () => gcGroups[key].some((e) => e.layer.enabled),
      write: (v) => {
        for (const e of gcGroups[key]) e.layer.enabled = v;
      }
    });
  };
  bindGroupToggle("羽状蕨类 (Ferns)", "fern");
  bindGroupToggle("林地苔藓 (Moss)", "moss");
  bindGroupToggle("林下草丛 (Grass)", "grass");
  bindGroupToggle("落叶枯枝 (Litter)", "litter");
  panel.bind(gcFolder, {
    label: "地被视距倍率",
    read: () => gcDistanceScale,
    write: (v) => {
      gcDistanceScale = v;
      for (const entries of Object.values(gcGroups)) {
        for (const e of entries) {
          e.layer.maxDistance = Math.max(8, e.baseMaxDistance * v);
          e.layer.fadeStartDistance = Math.max(5, e.baseFadeStart * v);
        }
      }
    },
    options: { min: 0.4, max: 1.6, step: 0.05 }
  });
  panel.bind(gcFolder, {
    label: "地被密度倍率",
    read: () => gcDensityScale,
    write: (v) => {
      gcDensityScale = v;
      const invSqrt = 1 / Math.sqrt(Math.max(0.25, v));
      for (const entries of Object.values(gcGroups)) {
        for (const e of entries) {
          e.layer.cellSize = Math.max(0.14, e.baseCellSize * invSqrt);
        }
      }
    },
    options: { min: 0.5, max: 1.8, step: 0.05 }
  });

  // 几何与可见性：M2 Impostor
  const impFolder = panel.group("几何与可见性", "M2 远景 Impostor", false);
  panel.bind(impFolder, {
    label: "切换像素阈值",
    read: () => scene.impostorSwitchPixels,
    write: (v) => {
      scene.impostorSwitchPixels = v;
    },
    options: { min: 0, max: 400, step: 5 }
  });
  panel.bind(impFolder, {
    label: "滞回比例",
    read: () => scene.impostorHysteresis,
    write: (v) => {
      scene.impostorHysteresis = v;
    },
    options: { min: 0, max: 0.4, step: 0.02 }
  });

  // 渲染效果：M3 Bend SSS + M4 VSM 静动分离
  const fxFolder = panel.group("渲染效果", "M3 Bend SSS · M4 VSM", true);
  panel.bind(fxFolder, {
    label: "Bend SSS 接触影",
    read: () => getContactShadowMode(),
    write: (v) => setContactShadowMode(v as ContactShadowMode),
    options: { options: { 自动: "auto", 开启: "on", 关闭: "off" } }
  });
  panel.bind(fxFolder, {
    label: "VSM 静动分离",
    read: () => renderer?.vsmSettings.separateStaticDynamicCache ?? true,
    write: (v) => renderer?.setVsmSettings({ separateStaticDynamicCache: v })
  });
  panel.bind(fxFolder, {
    label: "WPO 截断 (m)",
    read: () => renderer?.vsmSettings.wpoDisableDistance ?? 0,
    write: (v) => renderer?.setVsmSettings({ wpoDisableDistance: v }),
    options: { min: 0, max: 80, step: 1 }
  });
  panel.bind(fxFolder, {
    label: "VSM 静态脏页预算",
    read: () => renderer?.vsmSettings.dirtyPageBudget ?? 48,
    write: (v) => renderer?.setVsmSettings({ dirtyPageBudget: Math.round(v) }),
    options: { min: 16, max: 128, step: 8 }
  });
  panel.action(fxFolder, "高帧率刚体档 (D_wpo = 0 m)", () => {
    renderer?.setVsmSettings({ wpoDisableDistance: 0, separateStaticDynamicCache: true });
  });
  panel.action(fxFolder, "动态风影档 (D_wpo = 12 m)", () => {
    renderer?.setVsmSettings({ wpoDisableDistance: 12, separateStaticDynamicCache: true });
  });
  panel.action(fxFolder, "远距风影档 (D_wpo = 35 m)", () => {
    renderer?.setVsmSettings({ wpoDisableDistance: 35, separateStaticDynamicCache: true });
  });

  // 光照与环境
  const lightFolder = panel.group("光照与环境", "太阳与天空", false);
  panel.bind(lightFolder, {
    label: "光照预设",
    read: () => selectedWeather,
    write: (v) => setWeather(v as WeatherId),
    options: {
      options: {
        "原版暮光 (HDRI)": "evening",
        "晴朗物理天空": "daylight",
        "金色低阳": "golden",
        "浓雾清晨": "mist"
      }
    }
  });
  panel.bind(lightFolder, {
    label: "太阳高度角",
    read: () => sunElevationDeg,
    write: (v) => {
      sunElevationDeg = v;
      applySunAndFog();
    },
    options: { min: 5, max: 85, step: 0.5 }
  });
  panel.bind(lightFolder, {
    label: "太阳方位角",
    read: () => sunAzimuthDeg,
    write: (v) => {
      sunAzimuthDeg = v;
      applySunAndFog();
    },
    options: { min: -180, max: 180, step: 1 }
  });
  panel.bind(lightFolder, {
    label: "太阳强度",
    read: () => sunStrength,
    write: (v) => {
      sunStrength = v;
      applySunAndFog();
    },
    options: { min: 2, max: 18, step: 0.5 }
  });
  panel.bind(lightFolder, {
    label: "林间高度雾",
    read: () => fogEnabled,
    write: (v) => {
      fogEnabled = v;
      applySunAndFog();
    }
  });

  // 画面输出
  const outFolder = panel.group("画面输出", "曝光与后处理", false);
  panel.bind(outFolder, {
    label: "固定曝光",
    read: () => fixedExposure,
    write: (v) => {
      fixedExposure = v;
      renderer?.setFixedExposure(v);
    },
    options: { min: 0.5, max: 6, step: 0.05 }
  });
  panel.bind(outFolder, {
    label: "FSR3 / TAA",
    read: () => renderer?.fsr3_enabled ?? false,
    write: (v) => {
      if (!renderer) return;
      renderer.fsr3_enabled = v;
      renderer.temporal_jitter_enabled = v;
      renderer.invalidateTemporalHistory();
    }
  });
  panel.bind(outFolder, {
    label: "Bloom 辉光",
    read: () => renderer?.bloom_enabled ?? false,
    write: (v) => {
      if (renderer) renderer.bloom_enabled = v;
    }
  });

  // 诊断与资源
  const diagFolder = panel.group("诊断与资源", "运行报告", false);
  statusPre = document.createElement("pre");
  statusPre.className = "vf-status-pre";
  statusPre.textContent = "等待场景就绪…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => {
      if (statusPre) {
        statusPre.textContent = JSON.stringify(report(), null, 2);
      }
    },
    { folder: diagFolder, intervalMs: 1000 }
  );
  panel.action(diagFolder, "导出诊断 JSON", () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" })
    );
    link.download = "vegetation-forest-diagnostics.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });

  panel.open(panel.directory("场景"));
  panel.open(panel.directory("相机"));
  panel.open(panel.directory("渲染效果"));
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

  const initialWpo = Number(query.get("wpo") ?? "0");
  const wpoDisableDistance = Number.isFinite(initialWpo) && initialWpo >= 0 && initialWpo <= 512 ? initialWpo : 0;

  renderer = new Renderer({
    autoExposure: false,
    fixedExposure,
    enableVsm: true,
    imageTextureKernels: await exampleImageKernels(),
    enablePhysicalEnvironment: true,
    geometryResidency: {
      maxResidentBytes: 256 * 1024 * 1024,
      maxUploadBytes: 64 * 1024 * 1024
    },
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: true },
    globalIllumination: { enabled: false }
  });

  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (event) => {
    fail(event.error);
  });
  void renderer.device.lost.then((info) => {
    if (!closed) fail(new Error(`WebGPU 设备丢失：${info.message}`));
  });

  updateViewportSize();
  renderer.setToneMapping("aces");
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.setVsmSettings({
    dirtyPageBudget: 32,
    shadowLodErrorTexels: 2.5,
    wpoDisableDistance,
    separateStaticDynamicCache: true
  });

  disposeDevTools = await mountDemoDevTools(renderer);

  // 1) Fetch offline high-fidelity PolyHaven forest pack + HDRI sky + river water + splat & density maps
  const packData = await loader.task("assets", "读取原版 PolyHaven 森林高密树冠、溪流、HDRI 天空与 3D 地被原型", async () => {
    const manifestRes = await fetch(`${PACK_URL}/scene-manifest.json`, { signal: abort.signal });
    if (!manifestRes.ok) {
      throw new Error(
        `未找到森林整株资产包（HTTP ${manifestRes.status}），请确认 .local/assets/vegetation-forest/ 已准备或设置 VEGETATION_FOREST_PACK_DIR`
      );
    }
    const manifest = (await manifestRes.json()) as ForestPackManifest;
    const hasHifiGc = (manifest.groundCoverMeshes?.length ?? 0) > 0 && manifest.terrain.densityRgbaWidth != null;
    const [geomBuf, instBuf, hfBuf, densBuf, gcMeshBuf, splatBuf, riverBuf, skyEnvTex] = await Promise.all([
      fetch(`${PACK_URL}/geometries.bin`, { signal: abort.signal }).then((r) => {
        if (!r.ok) throw new Error(`读取 geometries.bin 失败 (HTTP ${r.status})`);
        return r.arrayBuffer();
      }),
      fetch(`${PACK_URL}/instances.bin`, { signal: abort.signal }).then((r) => {
        if (!r.ok) throw new Error(`读取 instances.bin 失败 (HTTP ${r.status})`);
        return r.arrayBuffer();
      }),
      fetch(`${PACK_URL}/terrain-heightfield.f32`, { signal: abort.signal }).then((r) => {
        if (!r.ok) throw new Error(`读取 terrain-heightfield.f32 失败 (HTTP ${r.status})`);
        return r.arrayBuffer();
      }),
      fetch(`${PACK_URL}/${hasHifiGc ? "terrain-density-rgba.u8" : "terrain-density.u8"}`, {
        signal: abort.signal
      }).then((r) => {
        if (!r.ok) throw new Error(`读取生态密度图失败 (HTTP ${r.status})`);
        return r.arrayBuffer();
      }),
      hasHifiGc
        ? fetch(`${PACK_URL}/ground-cover-meshes.bin`, { signal: abort.signal }).then((r) => {
            if (!r.ok) throw new Error(`读取 ground-cover-meshes.bin 失败 (HTTP ${r.status})`);
            return r.arrayBuffer();
          })
        : Promise.resolve<ArrayBuffer | null>(null),
      manifest.terrain.hasSplat
        ? fetch(`${PACK_URL}/terrain-splat.u8`, { signal: abort.signal }).then((r) => (r.ok ? r.arrayBuffer() : null))
        : Promise.resolve<ArrayBuffer | null>(null),
      manifest.riverWater
        ? fetch(`${PACK_URL}/${manifest.riverWater.file ?? "river-water.bin"}`, { signal: abort.signal }).then((r) =>
            r.ok ? r.arrayBuffer() : null
          )
        : Promise.resolve<ArrayBuffer | null>(null),
      manifest.skyHdr
        ? load_environment_map(`${PACK_URL}/${manifest.skyHdr}`, ProjectionMappingType.Equirectangular, abort.signal).catch(
            () => null
          )
        : Promise.resolve<Texture | null>(null)
    ]);
    return {
      manifest,
      geomBuf,
      instBuf,
      hfHeights: new Float32Array(hfBuf),
      densBytes: new Uint8Array(densBuf),
      gcMeshBuf,
      splatBytes: splatBuf ? new Uint8Array(splatBuf) : null,
      riverBuf,
      skyEnvTex,
      hasHifiGc
    };
  });

  const { manifest, geomBuf, instBuf, hfHeights, densBytes, gcMeshBuf, splatBytes, riverBuf, skyEnvTex, hasHifiGc } =
    packData;
  if (skyEnvTex) {
    scene.lights.environment = skyEnvTex;
    hasAuthoredSky = true;
  }
  uniqueTriangles = manifest.stats.totalUniqueTriangles;

  // 2) Load authentic PolyHaven PBR textures (with mip-0 alpha-bleed dilation for crisp zero-halo cutouts)
  const bitmapCache = new Map<string, ImageBitmap>();
  const loadBitmap = async (uri: string | null | undefined): Promise<ImageBitmap | null> => {
    if (!uri) return null;
    const cached = bitmapCache.get(uri);
    if (cached) return cached;
    const res = await fetch(`${TEX_URL}/${uri}`, { signal: abort.signal });
    if (!res.ok) throw new Error(`读取原版贴图失败 ${uri} (HTTP ${res.status})`);
    const bmp = await createImageBitmap(await res.blob());
    bitmapCache.set(uri, bmp);
    return bmp;
  };

  /** Dilate RGB from opaque texels into nearby transparent pixels to prevent mip-0 bilinear dark/white halos. */
  const dilateAlphaBleed = (rgba: Uint8Array, w: number, h: number, passes = 3): void => {
    const tmp = new Uint8Array(rgba.length);
    let mask = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) mask[i] = rgba[i * 4 + 3]! >= 24 ? 1 : 0;
    for (let pass = 0; pass < passes; pass++) {
      tmp.set(rgba);
      const nextMask = new Uint8Array(mask);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          if (mask[p]) continue;
          let sr = 0;
          let sg = 0;
          let sb = 0;
          let cnt = 0;
          if (x > 0 && mask[p - 1]) {
            const o = (p - 1) * 4;
            sr += rgba[o]!; sg += rgba[o + 1]!; sb += rgba[o + 2]!; cnt++;
          }
          if (x + 1 < w && mask[p + 1]) {
            const o = (p + 1) * 4;
            sr += rgba[o]!; sg += rgba[o + 1]!; sb += rgba[o + 2]!; cnt++;
          }
          if (y > 0 && mask[p - w]) {
            const o = (p - w) * 4;
            sr += rgba[o]!; sg += rgba[o + 1]!; sb += rgba[o + 2]!; cnt++;
          }
          if (y + 1 < h && mask[p + w]) {
            const o = (p + w) * 4;
            sr += rgba[o]!; sg += rgba[o + 1]!; sb += rgba[o + 2]!; cnt++;
          }
          if (cnt > 0) {
            const o = p * 4;
            tmp[o] = Math.round(sr / cnt);
            tmp[o + 1] = Math.round(sg / cnt);
            tmp[o + 2] = Math.round(sb / cnt);
            nextMask[p] = 1;
          }
        }
      }
      rgba.set(tmp);
      mask = nextMask;
    }
  };

  const rgbaCache = new Map<string, Uint8Array>();
  const loadRgbaPixels = async (
    uri: string | null | undefined,
    opts: { alphaUri?: string | null; alphaInvert?: boolean; size?: number; bleed?: boolean } = {}
  ): Promise<Uint8Array | null> => {
    if (!uri) return null;
    const size = opts.size ?? 512;
    const alphaUri = opts.alphaUri ?? null;
    const alphaInvert = opts.alphaInvert ?? false;
    const bleed = opts.bleed ?? Boolean(alphaUri);
    const key = `${uri}|${alphaUri ?? ""}|${alphaInvert ? 1 : 0}|${size}|${bleed ? 1 : 0}`;
    const cached = rgbaCache.get(key);
    if (cached) return cached;

    const bmp = await loadBitmap(uri);
    if (!bmp) return null;
    const off = new OffscreenCanvas(size, size);
    const c = off.getContext("2d", { willReadFrequently: true })!;
    c.drawImage(bmp, 0, 0, size, size);
    const rgba = new Uint8Array(c.getImageData(0, 0, size, size).data.buffer);

    if (alphaUri) {
      const aBmp = await loadBitmap(alphaUri);
      if (aBmp) {
        const ac = new OffscreenCanvas(size, size);
        const ax = ac.getContext("2d", { willReadFrequently: true })!;
        ax.drawImage(aBmp, 0, 0, size, size);
        const aData = ax.getImageData(0, 0, size, size).data;
        let aMin = 255;
        let aMax = 0;
        for (let i = 3; i < aData.length; i += 4) {
          const a = aData[i]!;
          if (a < aMin) aMin = a;
          if (a > aMax) aMax = a;
        }
        const useAlphaCh = aMax - aMin > 20;
        for (let i = 0; i < rgba.length; i += 4) {
          const rawA = useAlphaCh ? aData[i + 3]! : aData[i]!;
          rgba[i + 3] = alphaInvert ? 255 - rawA : rawA;
        }
      }
      if (bleed) dilateAlphaBleed(rgba, size, size, 4);
    }

    rgbaCache.set(key, rgba);
    return rgba;
  };

  const texCache = new Map<string, Texture>();
  const makeTexture = async (
    uri: string | null | undefined,
    opts: { alphaUri?: string | null; alphaInvert?: boolean; isSrgb?: boolean; size?: number } = {}
  ): Promise<Texture | undefined> => {
    if (!uri) return undefined;
    const size = opts.size ?? 512;
    const isSrgb = opts.isSrgb ?? true;
    const alphaUri = opts.alphaUri ?? null;
    const alphaInvert = opts.alphaInvert ?? false;
    const key = `${uri}|${alphaUri ?? ""}|${alphaInvert ? 1 : 0}|${size}|${isSrgb ? 1 : 0}`;
    const cached = texCache.get(key);
    if (cached) return cached;

    const rgba = await loadRgbaPixels(uri, { alphaUri, alphaInvert, size, bleed: Boolean(alphaUri) });
    if (!rgba) return undefined;

    const img = TextureImage.fromArrayBuffer(rgba.slice().buffer, 4, DataType.Uint8, size, size, 1);
    img.normalized = true;
    img.color_space = isSrgb ? 1 : 0;
    const tex = Texture.from(img);
    tex.label = uri.slice(7, 19);
    texCache.set(key, tex);
    return tex;
  };

  const matMap = new Map<string, StandardMaterial>();
  const getMaterial = async (matName: string, isFoliage: boolean): Promise<StandardMaterial> => {
    const key = `${matName}:${isFoliage ? 1 : 0}`;
    const existing = matMap.get(key);
    if (existing) return existing;

    const info = manifest.materials[matName];
    const mat = new StandardMaterial();
    mat.name = matName;
    const isHeroDetail =
      isFoliage || matName.startsWith("montaigle_ruins") || matName.startsWith("pine_trunk") || matName.startsWith("fir_trunk");
    const albedoTex = await makeTexture(info?.baseColor, {
      alphaUri: isFoliage ? info?.alpha : null,
      alphaInvert: info?.alphaInvert,
      isSrgb: true,
      size: isHeroDetail ? 1024 : 512
    });
    if (albedoTex) mat.texture_albedo = albedoTex;
    const normalTex = await makeTexture(info?.normal, { isSrgb: false, size: 512 });
    if (normalTex) mat.texture_normal = normalTex;

    if (isFoliage) {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_method = "threshold";
      mat.alpha_cutoff = 0.28;
      mat.draw_side = DrawSide.Double;
      if (matName === "fir_twig") {
        // Match Blender fir_twig shader: HSV(V=0.8) x Mix(MULTIPLY, [0.086, 0.138, 0.026], fac=0.55)
        mat.diffuse_color.set(0.38, 0.46, 0.28, 1);
      } else {
        // Rich deep olive-conifer tone matching Blender Cycles pine_twig
        mat.diffuse_color.set(0.68, 0.74, 0.56, 1);
      }
      mat.roughness_factor = 0.62;
      mat.translucency_color.set(0.38, 0.62, 0.12, 1);
      mat.translucency_weight = needleTranslucencyWeight;
      mat.subsurface_power = 6.5;
      mat.subsurface_thickness = 0.32;
      mat.wind_strength = 0.62;
      mat.wind_flutter = 0.4;
      foliageMaterials.push(mat);
    } else {
      mat.roughness_factor = matName.startsWith("rock_moss") ? 0.78 : 0.88;
      mat.metallic_factor = 0.0;
    }
    matMap.set(key, mat);
    return mat;
  };

  // 3) Terrain + Material construction + GPU baking of 46 lush Octahedral Impostors + Ground-Cover PBR textures
  const protoGeoms: Geometry[] = [];
  const protoMats: StandardMaterial[] = [];
  const gcMeshProtos = new Map<string, GroundCoverMeshPrototype>();

  await loader.task("materials", "解码原版 PBR 贴图、三层地形融合与地被贴图，并烘焙 46 树种 Impostor", async () => {
    const tMatInfo = manifest.materials.main_terrain;
    let tAlbedo: Texture | undefined;
    let tNormal: Texture | undefined;
    let worldMappedTerrain = false;

    const layerUris = tMatInfo?.baseColorLayers;
    if (splatBytes && layerUris && layerUris.length >= 3) {
      // Composite Blender's exact 3-layer main_terrain shader:
      // mix(mix(forest_dirt, dark_pebbles, splat0), light_gravel_path_and_riverbank, splat1)
      // plus subtle mossy conifer earth shading where Blender's 654k moss cushions blanket the slopes!
      const tileSz = 256;
      const outSz = 1024;
      const [l0, l1, l2, normRaw] = await Promise.all([
        loadRgbaPixels(layerUris[0], { size: tileSz, bleed: false }),
        loadRgbaPixels(layerUris[1], { size: tileSz, bleed: false }),
        loadRgbaPixels(layerUris[2], { size: tileSz, bleed: false }),
        makeTexture(tMatInfo?.normal, { isSrgb: false, size: 512 })
      ]);
      tNormal = normRaw;
      if (l0 && l1 && l2) {
        const out = new Uint8Array(outSz * outSz * 4);
        const sW = manifest.terrain.width;
        const sH = manifest.terrain.height;
        const dW = manifest.terrain.densityRgbaWidth ?? sW;
        const dH = manifest.terrain.densityRgbaHeight ?? sH;
        const hasDens4 = hasHifiGc && densBytes.length === dW * dH * 4;
        const tiles = 42;
        for (let y = 0; y < outSz; y++) {
          const v = y / (outSz - 1);
          const sy = Math.min(sH - 1, Math.round(v * (sH - 1)));
          const dy = Math.min(dH - 1, Math.round(v * (dH - 1)));
          const ty = Math.floor(((v * tiles) % 1) * tileSz) & (tileSz - 1);
          for (let x = 0; x < outSz; x++) {
            const u = x / (outSz - 1);
            const sx = Math.min(sW - 1, Math.round(u * (sW - 1)));
            const dx = Math.min(dW - 1, Math.round(u * (dW - 1)));
            const tx = Math.floor(((u * tiles) % 1) * tileSz) & (tileSz - 1);
            const tOff = (ty * tileSz + tx) * 4;
            const sOff = (sy * sW + sx) * 2;
            const wPebble = splatBytes[sOff]! / 255;
            const wGravel = splatBytes[sOff + 1]! / 255;
            // Subtle mossy woodland earth infusion where Blender scatters 654k moss patches (outside gravel path)
            const mossD = hasDens4 ? densBytes[(dy * dW + dx) * 4 + 2]! / 255 : 0;
            const fernD = hasDens4 ? densBytes[(dy * dW + dx) * 4 + 1]! / 255 : 0;
            const forestFloorGreen = Math.max(mossD, fernD * 0.8) * (1 - Math.min(1, wGravel * 1.6));

            // Layer 0 (forest dirt) toned down from terracotta toward cool damp pine humus
            let r = l0[tOff]! * 0.62;
            let g = l0[tOff + 1]! * 0.68;
            let b = l0[tOff + 2]! * 0.56;
            // Mix Layer 1 (dark woodland pebble/soil)
            r = r * (1 - wPebble) + l1[tOff]! * 0.88 * wPebble;
            g = g * (1 - wPebble) + l1[tOff + 1]! * 0.9 * wPebble;
            b = b * (1 - wPebble) + l1[tOff + 2]! * 0.86 * wPebble;
            // Blend deep mossy olive undertone onto shaded woodland soil so ferns & moss fuse seamlessly
            const mossMix = forestFloorGreen * 0.58;
            r = r * (1 - mossMix) + 52 * mossMix;
            g = g * (1 - mossMix) + 68 * mossMix;
            b = b * (1 - mossMix) + 32 * mossMix;
            // Mix Layer 2 (natural damp grey-beige gravel trail & riverbank beach)
            const gBoost = Math.min(1, Math.pow(wGravel, 0.76) * 1.08);
            r = r * (1 - gBoost) + l2[tOff]! * 0.82 * gBoost;
            g = g * (1 - gBoost) + l2[tOff + 1]! * 0.82 * gBoost;
            b = b * (1 - gBoost) + l2[tOff + 2]! * 0.78 * gBoost;

            const o = (y * outSz + x) * 4;
            out[o] = Math.min(255, Math.max(0, Math.round(r)));
            out[o + 1] = Math.min(255, Math.max(0, Math.round(g)));
            out[o + 2] = Math.min(255, Math.max(0, Math.round(b)));
            out[o + 3] = 255;
          }
        }
        const img = TextureImage.fromArrayBuffer(out.buffer, 4, DataType.Uint8, outSz, outSz, 1);
        img.normalized = true;
        img.color_space = 1;
        tAlbedo = Texture.from(img);
        tAlbedo.label = "main_terrain_splat_2k";
        worldMappedTerrain = true;
      }
    }
    if (!tAlbedo) {
      const [fbAlbedo, fbNormal] = await Promise.all([
        makeTexture(tMatInfo?.baseColor, { isSrgb: true, size: 1024 }),
        makeTexture(tMatInfo?.normal, { isSrgb: false, size: 512 })
      ]);
      tAlbedo = fbAlbedo;
      tNormal = fbNormal;
    }
    scene.add(createTerrainMesh(manifest, hfHeights, tAlbedo, tNormal, worldMappedTerrain));
    if (manifest.riverWater && riverBuf) {
      scene.add(createRiverWaterMesh(manifest.riverWater, riverBuf));
    }

    const tBake0 = performance.now();
    for (const p of manifest.prototypes) {
      const pos = new Float32Array(geomBuf, p.posOff, p.posBytes / 4);
      const norm = new Float32Array(geomBuf, p.normOff, p.normBytes / 4);
      const uv = new Float32Array(geomBuf, p.uvOff, p.uvBytes / 4);
      const idx = new Uint32Array(geomBuf, p.idxOff, p.idxBytes / 4);
      const builder = new GeometryBuilder();
      builder.name = p.name;
      builder.index = Attribute.from(idx, 1, "index");
      builder.addAttribute(Attribute.from(pos, 3, GeometryAttribute.Position));
      builder.addAttribute(Attribute.from(norm, 3, GeometryAttribute.Normal));
      builder.addAttribute(Attribute.from(uv, 2, GeometryAttribute.Uv0));
      builder.computeTangents();
      const geom = new Geometry(builder.toSourceGeometry({ sourceId: `vf-polyhaven:${p.name}` }));
      const mat = await getMaterial(p.material, p.isFoliage);

      if (p.hasImpostor && renderer) {
        const tmpMesh = new Mesh(geom, mat);
        geom.impostor = renderer.bakeOctahedralImpostor(tmpMesh, {
          gridSize: 8,
          cellSize: 64,
          alphaCutoff: p.isFoliage ? 0.28 : 0.5
        });
        bakedImpostorCount++;
      }
      protoGeoms.push(geom);
      protoMats.push(mat);
    }
    bakeImpostorsMs = performance.now() - tBake0;

    // Build authentic 3D PBR mesh prototypes for Channel B GroundCover (0 GpuScene instances!)
    if (hasHifiGc && gcMeshBuf && manifest.groundCoverMeshes) {
      const gcAlphaCutoffs: Record<string, number> = {
        grass_small: 0.36,
        grass_mid: 0.36,
        fern_b: 0.36,
        fern_a: 0.36,
        moss_01: 0.22,
        moss_03: 0.22,
        pine_cover: 0.30,
        dry_branches: 0.0
      };
      for (const gcm of manifest.groundCoverMeshes) {
        const matInfo = manifest.materials[gcm.material];
        const texSize = gcm.id.startsWith("moss") || gcm.id.startsWith("fern") ? 512 : 512;
        const albedoRgba = await loadRgbaPixels(matInfo?.baseColor, {
          alphaUri: matInfo?.alphaMode === "MASK" ? matInfo.alpha : null,
          alphaInvert: matInfo?.alphaInvert,
          size: texSize,
          bleed: matInfo?.alphaMode === "MASK"
        });
        if (!albedoRgba) continue;
        const normalRgba = matInfo?.normal
          ? await loadRgbaPixels(matInfo.normal, { size: 512, bleed: false })
          : null;
        gcMeshProtos.set(gcm.id, {
          positions: new Float32Array(gcMeshBuf, gcm.posOff, gcm.posBytes / 4),
          normals: new Float32Array(gcMeshBuf, gcm.normOff, gcm.normBytes / 4),
          uvs: new Float32Array(gcMeshBuf, gcm.uvOff, gcm.uvBytes / 4),
          indices: new Uint32Array(gcMeshBuf, gcm.idxOff, gcm.idxBytes / 4),
          albedoMap: { width: texSize, height: texSize, data: albedoRgba },
          normalMap: normalRgba ? { width: 512, height: 512, data: normalRgba } : undefined,
          alphaCutoff: gcAlphaCutoffs[gcm.id] ?? 0.35
        });
      }
    }

    for (const bmp of bitmapCache.values()) bmp.close();
    bitmapCache.clear();
    rgbaCache.clear();
  });

  // 4) Instantiate Channel A macro instances + Channel B authentic 3D PBR ground cover + Bend SSS
  await loader.task("geometry", "挂载宏观乔木遗迹实例与通道 B 真实 3D PBR 地被生态层", () => {
    scene.impostorSwitchPixels = 160;
    const instView = new DataView(instBuf);
    const instCount = instBuf.byteLength / 44;
    for (let i = 0; i < instCount; i++) {
      const base = i * 44;
      const pid = instView.getUint32(base, true);
      const mesh = new Mesh(protoGeoms[pid]!, protoMats[pid]!);
      mesh.position.set(
        instView.getFloat32(base + 4, true),
        instView.getFloat32(base + 8, true),
        instView.getFloat32(base + 12, true)
      );
      mesh.quaternion.set(
        instView.getFloat32(base + 16, true),
        instView.getFloat32(base + 20, true),
        instView.getFloat32(base + 24, true),
        instView.getFloat32(base + 28, true)
      );
      mesh.scale.set(
        instView.getFloat32(base + 32, true),
        instView.getFloat32(base + 36, true),
        instView.getFloat32(base + 40, true)
      );
      const protoMeta = manifest.prototypes[pid]!;
      mesh.castShadow = protoMeta.category !== "sapling_canopy";
      mesh.receiveShadow = true;
      scene.add(mesh);
    }
    macroInstanceCount = scene.instances.nodes.length;

    const { width, height, originX, originZ, sizeX, sizeZ } = manifest.terrain;
    const densW = manifest.terrain.densityRgbaWidth ?? width;
    const densH = manifest.terrain.densityRgbaHeight ?? height;
    let densRgba: Uint8Array;
    if (hasHifiGc && densBytes.length === densW * densH * 4) {
      densRgba = densBytes;
    } else {
      densRgba = new Uint8Array(width * height * 4);
      for (let i = 0; i < densBytes.length; i++) {
        const d = densBytes[i]!;
        densRgba[i * 4] = d;
        densRgba[i * 4 + 1] = d;
        densRgba[i * 4 + 2] = d;
        densRgba[i * 4 + 3] = 255;
      }
    }
    const gcSurface = GroundCoverSurface.fromHeightfield({
      originX,
      originZ,
      sizeX,
      sizeZ,
      width,
      height,
      worldHeights: hfHeights,
      densityMap: { width: densW, height: densH, data: densRgba },
      flatGroundColor: [0.038, 0.03, 0.016]
    });
    scene.setGroundCoverSurface(gcSurface);
    scene.groundCoverMaxInstances = 262_144;

    const registerGcLayer = (
      group: GroundCoverGroupKey,
      opts: ConstructorParameters<typeof GroundCoverLayer>[0]
    ) => {
      const layer = new GroundCoverLayer(opts);
      scene.addGroundCoverLayer(layer);
      gcGroups[group].push({
        layer,
        baseCellSize: layer.cellSize,
        baseMaxDistance: layer.maxDistance,
        baseFadeStart: layer.fadeStartDistance
      });
    };

    if (gcMeshProtos.size > 0) {
      const addMeshSpec = (
        id: string,
        group: GroundCoverGroupKey,
        cfg: {
          densityChannel: 0 | 1 | 2 | 3;
          cellSize: number;
          bladesPerCell?: number;
          maxDistance: number;
          fadeStartDistance: number;
          scale: number;
          heightRandomness: number;
          slopeAlign: number;
          minDensity: number;
          seed: number;
          roughness: number;
          sssWeight: number;
          sssColor: [number, number, number];
          windStrength: number;
          windFlutter: number;
          rootAo: number;
          rootColorBlend: number;
          rootNormalBlend: number;
          baseTint?: [number, number, number];
        }
      ) => {
        const proto = gcMeshProtos.get(id);
        if (!proto) return;
        registerGcLayer(group, {
          name: `polyhaven-${id}`,
          mesh: proto,
          densityChannel: cfg.densityChannel,
          cellSize: cfg.cellSize,
          bladesPerCell: cfg.bladesPerCell ?? 1,
          maxDistance: cfg.maxDistance,
          fadeStartDistance: cfg.fadeStartDistance,
          bladeHeight: cfg.scale,
          heightRandomness: cfg.heightRandomness,
          slopeAlign: cfg.slopeAlign,
          minDensity: cfg.minDensity,
          minSlopeCos: 0.62,
          clumpScale: 3.2,
          clumpStrength: 0.55,
          seed: cfg.seed,
          baseColor: cfg.baseTint ?? [1.0, 1.0, 1.0],
          clumpColor: [0.42, 0.42, 0.40],
          roughness: cfg.roughness,
          subsurfaceColor: cfg.sssColor,
          subsurfaceWeight: cfg.sssWeight,
          subsurfacePower: 7.5,
          subsurfaceThickness: 0.28,
          windStrength: cfg.windStrength,
          windFlutter: cfg.windFlutter,
          rootAo: cfg.rootAo,
          rootColorBlend: cfg.rootColorBlend,
          rootNormalBlend: cfg.rootNormalBlend
        });
      };

      // Channel R (0): Authentic PolyHaven woodland grass clumps (clearings & path edges)
      addMeshSpec("grass_small", "grass", {
        densityChannel: 0, cellSize: 0.38, bladesPerCell: 2, maxDistance: 36, fadeStartDistance: 26,
        scale: 1.72, heightRandomness: 0.34, slopeAlign: 0.35, minDensity: 0.04, seed: 11,
        roughness: 0.60, sssWeight: 0.72, sssColor: [0.44, 0.64, 0.14],
        windStrength: 0.62, windFlutter: 0.45, rootAo: 0.38, rootColorBlend: 0.18, rootNormalBlend: 0.28,
        baseTint: [0.78, 0.86, 0.58]
      });
      addMeshSpec("grass_mid", "grass", {
        densityChannel: 0, cellSize: 0.46, bladesPerCell: 1, maxDistance: 32, fadeStartDistance: 24,
        scale: 1.72, heightRandomness: 0.36, slopeAlign: 0.35, minDensity: 0.05, seed: 107,
        roughness: 0.60, sssWeight: 0.72, sssColor: [0.44, 0.64, 0.14],
        windStrength: 0.68, windFlutter: 0.48, rootAo: 0.38, rootColorBlend: 0.18, rootNormalBlend: 0.28,
        baseTint: [0.78, 0.86, 0.58]
      });

      // Channel G (1): Continuous lush PolyHaven feathered sword fern banks (dense Blender match!)
      addMeshSpec("fern_b", "fern", {
        densityChannel: 1, cellSize: 0.42, bladesPerCell: 2, maxDistance: 42, fadeStartDistance: 30,
        scale: 2.35, heightRandomness: 0.36, slopeAlign: 0.28, minDensity: 0.06, seed: 211,
        roughness: 0.56, sssWeight: 0.80, sssColor: [0.42, 0.70, 0.14],
        windStrength: 0.50, windFlutter: 0.38, rootAo: 0.34, rootColorBlend: 0.14, rootNormalBlend: 0.22,
        baseTint: [0.76, 0.86, 0.62]
      });
      addMeshSpec("fern_a", "fern", {
        densityChannel: 1, cellSize: 0.46, bladesPerCell: 2, maxDistance: 38, fadeStartDistance: 28,
        scale: 2.25, heightRandomness: 0.36, slopeAlign: 0.28, minDensity: 0.08, seed: 317,
        roughness: 0.56, sssWeight: 0.80, sssColor: [0.42, 0.70, 0.14],
        windStrength: 0.50, windFlutter: 0.38, rootAo: 0.34, rootColorBlend: 0.14, rootNormalBlend: 0.22,
        baseTint: [0.76, 0.86, 0.62]
      });

      // Channel B (2): Dense velvety emerald PolyHaven moss carpets (654k Blender scatter!)
      addMeshSpec("moss_01", "moss", {
        densityChannel: 2, cellSize: 0.28, bladesPerCell: 1, maxDistance: 30, fadeStartDistance: 21,
        scale: 1.72, heightRandomness: 0.36, slopeAlign: 0.92, minDensity: 0.06, seed: 421,
        roughness: 0.82, sssWeight: 0.38, sssColor: [0.32, 0.58, 0.10],
        windStrength: 0.0, windFlutter: 0.0, rootAo: 0.45, rootColorBlend: 0.15, rootNormalBlend: 0.48,
        baseTint: [0.68, 0.80, 0.48]
      });
      addMeshSpec("moss_03", "moss", {
        densityChannel: 2, cellSize: 0.32, bladesPerCell: 1, maxDistance: 28, fadeStartDistance: 19,
        scale: 1.72, heightRandomness: 0.36, slopeAlign: 0.92, minDensity: 0.08, seed: 523,
        roughness: 0.82, sssWeight: 0.38, sssColor: [0.32, 0.58, 0.10],
        windStrength: 0.0, windFlutter: 0.0, rootAo: 0.45, rootColorBlend: 0.15, rootNormalBlend: 0.48,
        baseTint: [0.68, 0.80, 0.48]
      });

      // Channel A (3): Authentic PolyHaven pine-needle litter carpets & dry fallen branches
      addMeshSpec("pine_cover", "litter", {
        densityChannel: 3, cellSize: 0.38, bladesPerCell: 1, maxDistance: 26, fadeStartDistance: 18,
        scale: 1.65, heightRandomness: 0.35, slopeAlign: 0.95, minDensity: 0.09, seed: 631,
        roughness: 0.88, sssWeight: 0.08, sssColor: [0.30, 0.22, 0.12],
        windStrength: 0.0, windFlutter: 0.0, rootAo: 0.52, rootColorBlend: 0.20, rootNormalBlend: 0.65,
        baseTint: [1.15, 1.05, 0.92]
      });
      addMeshSpec("dry_branches", "litter", {
        densityChannel: 3, cellSize: 1.45, bladesPerCell: 1, maxDistance: 36, fadeStartDistance: 26,
        scale: 0.62, heightRandomness: 0.42, slopeAlign: 0.88, minDensity: 0.14, seed: 739,
        roughness: 0.88, sssWeight: 0.0, sssColor: [0.20, 0.15, 0.10],
        windStrength: 0.0, windFlutter: 0.0, rootAo: 0.55, rootColorBlend: 0.12, rootNormalBlend: 0.35
      });
    } else {
      // Fallback if running against legacy M5 pack without ground-cover-meshes.bin
      registerGcLayer("grass", {
        name: "polyhaven-woodland-grass",
        cellSize: 0.18,
        bladesPerCell: 2,
        maxDistance: 48,
        fadeStartDistance: 36,
        lodDistance: 15,
        bladeWidth: 0.022,
        bladeHeight: 0.22,
        heightRandomness: 0.45
      });
    }
    scene.contactShadows.enabled = "auto";
    applyWind();
  });

  const initialWeather = (query.get("weather") as WeatherId | null) ?? "evening";
  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "dense-forest";
  setWeather(initialWeather in WEATHER_PRESETS ? initialWeather : "evening");
  setViewpoint(VIEWPOINTS.some((v) => v.id === initialCamera) ? initialCamera : "dense-forest");

  await loader.prepare(renderer, scene);
  panel.setEnabled(true);

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (walk.enabled) walk.update(delta);
      else orbit.update(delta);
      camera.update();
      if (windEnabled && windPlaying) {
        windTimeSeconds += delta;
        scene.wind.timeSeconds = windTimeSeconds;
      }
    },
    (now, delta) => {
      if (!renderer || closed || failure) return false;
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
    } catch (error) {
      fail(error);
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
    if (!ready && renderer?.sceneRefinementEvidence(scene)?.firstCompletedAtMs != null) {
      ready = true;
      panel.invalidate();
    }
  });

  const animate = (now: number) => {
    if (closed) return;
    try {
      pacing?.raf(now);
    } catch (error) {
      fail(error);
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
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    if (event.key === "1") setViewpoint("dense-forest");
    else if (event.key === "2") setViewpoint("terrain-far");
    else if (event.key === "3") setViewpoint("needle-backlight");
    else if (event.key === "4") setViewpoint("ruins-clearing");
    else if (event.code === "Space") {
      event.preventDefault();
      windPlaying = !windPlaying;
      panel.invalidate();
    } else if (event.key === "h" || event.key === "H") {
      document.body.classList.toggle("vf-hud-hidden");
    }
  },
  { signal: abort.signal }
);
window.addEventListener(
  "pagehide",
  () => {
    void close().catch(console.error);
  },
  { signal: abort.signal }
);

Object.assign(window, {
  __vegetationForest: {
    report,
    setViewpoint,
    setWeather,
    setNavMode,
    setVsm: (patch: Parameters<Renderer["setVsmSettings"]>[0]) => renderer?.setVsmSettings(patch),
    capturePerformance: performanceCapture.capture,
    close
  }
});

void start().catch(fail);
