import {
  type CookedModelImpostorBinding,
  type CoverageMipLevel,
  FirstPersonControls,
  GroundCoverLayer,
  type GroundCoverMeshPrototype,
  GroundCoverSurface,
  load_environment_map,
  OrbitControls,
  PerspectiveCamera,
  type PrebakedOctahedralImpostorLayer,
  ProjectionMappingType,
  Renderer,
  Scene,
  type StandardMaterial,
  type Texture
} from "../../../engine/src/index.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";

interface ForestOfflineMeta {
  readonly schema: string;
  readonly sourceSchema: string;
  readonly releaseId: string;
  readonly skyHdr: string | null;
  readonly stats: {
    readonly prototypeCount: number;
    readonly macroMeshCount: number;
    readonly macroInstanceCount: number;
    readonly totalUniqueTriangles: number;
    readonly impostorLayerCount: number;
    readonly groundCoverMeshCount: number;
  };
  readonly foliageMaterialIndices: readonly number[];
  readonly materialNamesByIndex: Readonly<Record<string, string>>;
  readonly impostorByModel: Readonly<Record<string, CookedModelImpostorBinding>>;
}

interface PrebakedImpostorMetaLayer {
  readonly layerIndex: number;
  readonly protoId: number;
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
  readonly planeBytes: number;
}

interface PrebakedImpostorAtlasMeta {
  readonly schema: string;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly atlasSize: number;
  readonly planeBytes: number;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly layers: readonly PrebakedImpostorMetaLayer[];
}

interface BakedMipSlice {
  readonly width: number;
  readonly height: number;
  readonly offset: number;
  readonly bytes: number;
}

interface BakedGroundCoverMeshMeta {
  readonly id: string;
  readonly object: string;
  readonly material: string;
  readonly densityChannel: 0 | 1 | 2 | 3;
  readonly authoredScale: number;
  readonly localHeightM: number;
  readonly alphaCutoff: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly posOffset: number;
  readonly posBytes: number;
  readonly normOffset: number;
  readonly normBytes: number;
  readonly uvOffset: number;
  readonly uvBytes: number;
  readonly idxOffset: number;
  readonly idxBytes: number;
  readonly albedoMips: readonly BakedMipSlice[];
  readonly normalMips: readonly BakedMipSlice[] | null;
}

interface BakedGroundCoverMeta {
  readonly schema: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly terrain: {
    readonly width: number;
    readonly height: number;
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
    readonly densityWidth: number;
    readonly densityHeight: number;
    readonly heightsOffset: number;
    readonly heightsBytes: number;
    readonly densityOffset: number;
    readonly densityBytes: number;
    readonly albedoWidth?: number;
    readonly albedoHeight?: number;
    readonly albedoOffset?: number;
    readonly albedoBytes?: number;
  };
  readonly meshes: readonly BakedGroundCoverMeshMeta[];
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

const COOKED_BASE = new URL("/__veg-forest-cooked/", location.href).href;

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
  mode: "cooked",
  scene: () => scene
});

const panel = new ExampleDebugPanel({
  title: "Vegetation Forest",
  subtitle: "离线烘焙 · 双通道 AAA 植被 · M1–M4"
});

const abort = new AbortController();
const errors: string[] = [];
const foliageMaterials = new Set<StandardMaterial>();

type GroundCoverGroupKey = "grass" | "fern" | "moss" | "litter";

interface GroundCoverGroupEntry {
  readonly layer: GroundCoverLayer;
  readonly baseCellSize: number;
  readonly baseMaxDistance: number;
  readonly baseFadeStart: number;
}

let renderer: Renderer | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
const gcGroups: Record<GroundCoverGroupKey, GroundCoverGroupEntry[]> = {
  grass: [],
  fern: [],
  moss: [],
  litter: []
};
let frameId = 0;
const startedAt = performance.now();
let bootMs: number | null = null;
let ready = false;
let closed = false;
let failure: string | null = null;
let bakedImpostorCount = 0;
let impostorUploadMs = 0;
let groundCoverSetupMs = 0;
let releaseId: string | null = null;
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
let needleTranslucencyWeight = 0.42;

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

/** Fetches a `.bin.gz` asset and transparently decompresses it with native DecompressionStream. */
async function fetchGzipArrayBuffer(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`读取离线烘焙资产失败 ${url} (HTTP ${res.status})，请先运行 npm --prefix examples run prepare:vegetation-forest`);
  }
  const raw = await res.arrayBuffer();
  const view = new Uint8Array(raw);
  // Handle gzip magic header (0x1f 0x8b); if a proxy already decoded it, return directly.
  if (view.byteLength >= 2 && view[0] === 0x1f && view[1] === 0x8b) {
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).arrayBuffer();
  }
  return raw;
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

function mountPrebakedGroundCover(gcMeta: BakedGroundCoverMeta, gcBuf: ArrayBuffer): void {
  const { terrain } = gcMeta;
  const hfHeights = new Float32Array(gcBuf, terrain.heightsOffset, terrain.heightsBytes / 4);
  const densRgba = new Uint8Array(gcBuf, terrain.densityOffset, terrain.densityBytes);
  const surfaceAlbedo =
    terrain.albedoOffset !== undefined &&
    terrain.albedoBytes !== undefined &&
    terrain.albedoWidth !== undefined &&
    terrain.albedoHeight !== undefined
      ? {
          width: terrain.albedoWidth,
          height: terrain.albedoHeight,
          data: new Uint8Array(gcBuf, terrain.albedoOffset, terrain.albedoBytes)
        }
      : undefined;

  const gcSurface = GroundCoverSurface.fromHeightfield({
    originX: terrain.originX,
    originZ: terrain.originZ,
    sizeX: terrain.sizeX,
    sizeZ: terrain.sizeZ,
    width: terrain.width,
    height: terrain.height,
    worldHeights: hfHeights,
    densityMap: { width: terrain.densityWidth, height: terrain.densityHeight, data: densRgba },
    ...(surfaceAlbedo ? { albedoMap: surfaceAlbedo } : {}),
    flatGroundColor: [0.038, 0.03, 0.016]
  });
  scene.setGroundCoverSurface(gcSurface);
  scene.groundCoverMaxInstances = 262_144;

  const gcMeshProtos = new Map<string, GroundCoverMeshPrototype>();
  const toMipLevels = (slices: readonly BakedMipSlice[]): CoverageMipLevel[] =>
    slices.map((s) => ({
      width: s.width,
      height: s.height,
      data: new Uint8Array(gcBuf, s.offset, s.bytes)
    }));

  for (const m of gcMeta.meshes) {
    const albedoMips = toMipLevels(m.albedoMips);
    const mip0 = albedoMips[0]!;
    const normalMips = m.normalMips ? toMipLevels(m.normalMips) : undefined;
    const normalMip0 = normalMips?.[0];
    gcMeshProtos.set(m.id, {
      positions: new Float32Array(gcBuf, m.posOffset, m.posBytes / 4),
      normals: new Float32Array(gcBuf, m.normOffset, m.normBytes / 4),
      uvs: new Float32Array(gcBuf, m.uvOffset, m.uvBytes / 4),
      indices: new Uint32Array(gcBuf, m.idxOffset, m.idxBytes / 4),
      albedoMap: { width: mip0.width, height: mip0.height, data: mip0.data, mips: albedoMips },
      normalMap: normalMip0
        ? { width: normalMip0.width, height: normalMip0.height, data: normalMip0.data, mips: normalMips }
        : undefined,
      alphaCutoff: m.alphaCutoff
    });
  }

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

  // Channel R (0): Authentic PolyHaven woodland grass clumps
  addMeshSpec("grass_small", "grass", {
    densityChannel: 0, cellSize: 0.38, bladesPerCell: 2, maxDistance: 36, fadeStartDistance: 26,
    scale: 1.72, heightRandomness: 0.34, slopeAlign: 0.35, minDensity: 0.04, seed: 11,
    roughness: 0.72, sssWeight: 0.72, sssColor: [0.44, 0.64, 0.14],
    windStrength: 0.62, windFlutter: 0.45, rootAo: 0.34, rootColorBlend: 0.28, rootNormalBlend: 0.32,
    baseTint: [0.78, 0.86, 0.58]
  });
  addMeshSpec("grass_mid", "grass", {
    densityChannel: 0, cellSize: 0.46, bladesPerCell: 1, maxDistance: 32, fadeStartDistance: 24,
    scale: 1.72, heightRandomness: 0.36, slopeAlign: 0.35, minDensity: 0.05, seed: 107,
    roughness: 0.72, sssWeight: 0.72, sssColor: [0.44, 0.64, 0.14],
    windStrength: 0.68, windFlutter: 0.48, rootAo: 0.34, rootColorBlend: 0.28, rootNormalBlend: 0.32,
    baseTint: [0.78, 0.86, 0.58]
  });

  // Channel G (1): Continuous lush PolyHaven feathered sword fern banks
  addMeshSpec("fern_b", "fern", {
    densityChannel: 1, cellSize: 0.42, bladesPerCell: 2, maxDistance: 42, fadeStartDistance: 30,
    scale: 2.35, heightRandomness: 0.36, slopeAlign: 0.28, minDensity: 0.06, seed: 211,
    roughness: 0.70, sssWeight: 0.76, sssColor: [0.42, 0.70, 0.14],
    windStrength: 0.50, windFlutter: 0.38, rootAo: 0.30, rootColorBlend: 0.24, rootNormalBlend: 0.26,
    baseTint: [0.76, 0.86, 0.62]
  });
  addMeshSpec("fern_a", "fern", {
    densityChannel: 1, cellSize: 0.46, bladesPerCell: 2, maxDistance: 38, fadeStartDistance: 28,
    scale: 2.25, heightRandomness: 0.36, slopeAlign: 0.28, minDensity: 0.08, seed: 317,
    roughness: 0.70, sssWeight: 0.76, sssColor: [0.42, 0.70, 0.14],
    windStrength: 0.50, windFlutter: 0.38, rootAo: 0.30, rootColorBlend: 0.24, rootNormalBlend: 0.26,
    baseTint: [0.76, 0.86, 0.62]
  });

  // Channel B (2): Dense velvety emerald PolyHaven moss carpets
  addMeshSpec("moss_01", "moss", {
    densityChannel: 2, cellSize: 0.28, bladesPerCell: 1, maxDistance: 30, fadeStartDistance: 21,
    scale: 1.72, heightRandomness: 0.36, slopeAlign: 0.92, minDensity: 0.06, seed: 421,
    roughness: 0.86, sssWeight: 0.34, sssColor: [0.32, 0.58, 0.10],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.42, rootColorBlend: 0.26, rootNormalBlend: 0.52,
    baseTint: [0.68, 0.80, 0.48]
  });
  addMeshSpec("moss_03", "moss", {
    densityChannel: 2, cellSize: 0.32, bladesPerCell: 1, maxDistance: 28, fadeStartDistance: 19,
    scale: 1.72, heightRandomness: 0.36, slopeAlign: 0.92, minDensity: 0.08, seed: 523,
    roughness: 0.86, sssWeight: 0.34, sssColor: [0.32, 0.58, 0.10],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.42, rootColorBlend: 0.26, rootNormalBlend: 0.52,
    baseTint: [0.68, 0.80, 0.48]
  });

  // Channel A (3): Authentic PolyHaven pine-needle litter carpets & dry fallen branches
  addMeshSpec("pine_cover", "litter", {
    densityChannel: 3, cellSize: 0.38, bladesPerCell: 1, maxDistance: 26, fadeStartDistance: 18,
    scale: 1.65, heightRandomness: 0.35, slopeAlign: 0.95, minDensity: 0.09, seed: 631,
    roughness: 0.90, sssWeight: 0.06, sssColor: [0.30, 0.22, 0.12],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.48, rootColorBlend: 0.26, rootNormalBlend: 0.65,
    baseTint: [1.15, 1.05, 0.92]
  });
  addMeshSpec("dry_branches", "litter", {
    densityChannel: 3, cellSize: 1.45, bladesPerCell: 1, maxDistance: 36, fadeStartDistance: 26,
    scale: 0.62, heightRandomness: 0.42, slopeAlign: 0.88, minDensity: 0.14, seed: 739,
    roughness: 0.90, sssWeight: 0.0, sssColor: [0.20, 0.15, 0.10],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.52, rootColorBlend: 0.16, rootNormalBlend: 0.35
  });
}

function report(): Record<string, unknown> {
  const vsm = renderer?.vsmSettings;
  const activeLayers = scene.groundCoverLayers.filter((l) => l.enabled).length;
  return {
    schema: "vegetation-forest-demo-v2-offline",
    mode: "offline-cooked",
    releaseId,
    ready,
    closed,
    failure,
    errors: [...errors],
    elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
    bootMs: bootMs !== null ? Number(bootMs.toFixed(1)) : null,
    impostorUploadMs: Number(impostorUploadMs.toFixed(1)),
    groundCoverSetupMs: Number(groundCoverSetupMs.toFixed(1)),
    runtimeGeometryCook: 0,
    fps: Number(smoothedFps.toFixed(1)),
    frameCount: renderer?.frame_count ?? 0,
    viewpoint: selectedViewpoint,
    weather: selectedWeather,
    navigation: navMode,
    macroInstances: macroInstanceCount,
    uniqueTriangles,
    bakedImpostors: bakedImpostorCount,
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

  // 几何与可见性：M2 Impostor + 远距碎石剔除
  const impFolder = panel.group("几何与可见性", "M2 远景 Impostor · 细节剔除", false);
  panel.bind(impFolder, {
    label: "切换像素阈值",
    read: () => scene.impostorSwitchPixels,
    write: (v) => {
      scene.impostorSwitchPixels = v;
    },
    options: { min: 0, max: 520, step: 10 }
  });
  panel.bind(impFolder, {
    label: "滞回比例",
    read: () => scene.impostorHysteresis,
    write: (v) => {
      scene.impostorHysteresis = v;
    },
    options: { min: 0, max: 0.4, step: 0.02 }
  });
  panel.bind(impFolder, {
    label: "碎石剔除 (px)",
    read: () => scene.minInstancePixels,
    write: (v) => {
      scene.minInstancePixels = v;
    },
    options: { min: 0, max: 16, step: 0.5 }
  });

  // 渲染效果：XeGTAO + M3 Bend SSS + M4 VSM 静动分离
  const fxFolder = panel.group("渲染效果", "XeGTAO · Bend SSS · VSM", true);
  panel.bind(fxFolder, {
    label: "XeGTAO 环境遮蔽",
    read: () => renderer?.ambientOcclusionSettings.enabled ?? true,
    write: (v) => {
      renderer?.setAmbientOcclusionSettings({ enabled: v });
    }
  });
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
    read: () => String(renderer?.resolutionEvidence().renderScale ?? 0.77),
    write: (v) => {
      const s = Number(v);
      if (renderer && Number.isFinite(s) && s > 0 && s <= 1) {
        renderer.setResolutionScale(s);
      }
    },
    options: {
      options: {
        "FSR3 画质 (0.77)": "0.77",
        "原生 AA (1.0)": "1",
        "FSR3 平衡 (0.67)": "0.67"
      }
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
  statusPre.textContent = "等待离线烘焙场景就绪…";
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
  try {
    await cooked?.dispose();
  } catch {}
  cooked = undefined;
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
  const rawScale = Number(query.get("scale") ?? "0.77");
  const initialRenderScale = Number.isFinite(rawScale) && rawScale > 0.4 && rawScale <= 1 ? rawScale : 0.77;
  const initialFsr3 = query.get("fsr3") !== "0";
  const initialAo = query.get("ao") !== "0";

  renderer = new Renderer({
    autoExposure: false,
    fixedExposure,
    renderScale: initialRenderScale,
    enableVsm: true,
    imageTextureKernels: await exampleImageKernels(),
    enablePhysicalEnvironment: true,
    geometryResidency: {
      maxResidentBytes: 256 * 1024 * 1024,
      maxUploadBytes: 64 * 1024 * 1024
    },
    ambientOcclusion: {
      ...AO_DEMO_PRESET,
      enabled: initialAo,
      strength: 1.0,
      radiusMeters: 1.2
    },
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
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = false;
  renderer.setVsmSettings({
    dirtyPageBudget: 48,
    shadowLodErrorTexels: 3.5,
    clipSelectionBias: 1.5,
    wpoDisableDistance,
    separateStaticDynamicCache: true
  });

  disposeDevTools = await mountDemoDevTools(renderer);

  // 1) Parallel fetch of offline metadata, pre-baked Impostors, pre-baked Channel B GroundCover, and sky HDR
  const offlineAssets = await loader.task(
    "assets",
    "拉取离线烘焙元数据、23 树种整树 Impostor 图集与通道 B 地被包",
    async () => {
      const fetchJson = async <T>(file: string): Promise<T> => {
        const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
        if (!res.ok) {
          throw new Error(
            `未找到离线烘焙资产 ${file} (HTTP ${res.status})，请先执行 npm --prefix examples run prepare:vegetation-forest`
          );
        }
        return (await res.json()) as T;
      };

      const [forestMeta, impostorMeta, impostorBuf, gcMeta, gcBuf] = await Promise.all([
        fetchJson<ForestOfflineMeta>("forest-offline-meta.json"),
        fetchJson<PrebakedImpostorAtlasMeta>("impostors-meta.json"),
        fetchGzipArrayBuffer(new URL("impostors-atlas.bin.gz", COOKED_BASE).href, abort.signal),
        fetchJson<BakedGroundCoverMeta>("ground-cover-baked.json"),
        fetchGzipArrayBuffer(new URL("ground-cover-baked.bin.gz", COOKED_BASE).href, abort.signal)
      ]);

      const skyEnvTex: Texture | null = forestMeta.skyHdr
        ? await load_environment_map(
            new URL(forestMeta.skyHdr, COOKED_BASE).href,
            ProjectionMappingType.Equirectangular,
            abort.signal
          ).catch(() => null)
        : null;

      return { forestMeta, impostorMeta, impostorBuf, gcMeta, gcBuf, skyEnvTex };
    }
  );
  if (closed) return;

  const { forestMeta, impostorMeta, impostorBuf, gcMeta, gcBuf, skyEnvTex } = offlineAssets;
  if (skyEnvTex) {
    scene.lights.environment = skyEnvTex;
    hasAuthoredSky = true;
  }
  uniqueTriangles = forestMeta.stats.totalUniqueTriangles;
  releaseId = forestMeta.releaseId;

  // Apply initial weather & camera BEFORE attaching cooked AssetRelease so initial view demand is exact
  const initialWeather = (query.get("weather") as WeatherId | null) ?? "evening";
  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "dense-forest";
  setWeather(initialWeather in WEATHER_PRESETS ? initialWeather : "evening");
  setViewpoint(VIEWPOINTS.some((v) => v.id === initialCamera) ? initialCamera : "dense-forest");

  // 2) Upload offline pre-baked 23 unified whole-tree Octahedral Impostor mip-0 planes & build GPU mipmaps (~2 ms)
  await loader.task("materials", "上传 23 树种整树预烘焙半八面体 Impostor 图集并配置通道 B 地被", () => {
    const tImp0 = performance.now();
    const layers: PrebakedOctahedralImpostorLayer[] = impostorMeta.layers.map((l) => ({
      center: l.center,
      radius: l.radius,
      alphaCutoff: l.alphaCutoff,
      subsurfaceColor: l.subsurfaceColor,
      subsurfaceWeight: l.subsurfaceWeight,
      subsurfacePower: l.subsurfacePower,
      subsurfaceThickness: l.subsurfaceThickness,
      depthScale: l.depthScale,
      albedoAlphaMip0: new Uint8Array(impostorBuf, l.albedoOffset, l.planeBytes),
      normalDepthMip0: new Uint8Array(impostorBuf, l.normalDepthOffset, l.planeBytes),
      ormSssMip0: new Uint8Array(impostorBuf, l.ormSssOffset, l.planeBytes)
    }));
    const handles = renderer!.uploadPrebakedOctahedralImpostors({
      gridSize: impostorMeta.gridSize,
      cellSize: impostorMeta.cellSize,
      layers
    });
    bakedImpostorCount = handles.length;
    impostorUploadMs = performance.now() - tImp0;

    const tGc0 = performance.now();
    mountPrebakedGroundCover(gcMeta, gcBuf);
    groundCoverSetupMs = performance.now() - tGc0;

    scene.impostorSwitchPixels = 260;
    scene.minInstancePixels = 5.0;
    scene.contactShadows.enabled = "auto";
    applyWind();
  });
  if (closed) return;

  // 3) Attach immutable offline-cooked AssetRelease (OEGPACK V5 + Resident BC7/BC5/R8)
  const foliageMatSet = new Set<number>(forestMeta.foliageMaterialIndices);
  const impostorByModel = new Map<number, CookedModelImpostorBinding>(
    Object.entries(forestMeta.impostorByModel).map(([modelIdx, binding]) => [Number(modelIdx), binding])
  );

  cooked = await loadCookedScene(
    renderer,
    scene,
    COOKED_BASE,
    abort.signal,
    () => {},
    256 * 1024 * 1024,
    (materials, materialIndex) => {
      if (materialIndex === undefined || !foliageMatSet.has(materialIndex)) return;
      for (const mat of materials) {
        mat.translucency_color.set(0.30, 0.52, 0.11, 1);
        mat.translucency_weight = needleTranslucencyWeight;
        mat.subsurface_power = 6.5;
        mat.subsurface_thickness = 0.32;
        mat.wind_strength = 0.62;
        mat.wind_flutter = 0.4;
        foliageMaterials.add(mat);
      }
    },
    undefined,
    camera,
    impostorByModel
  );
  if (closed) {
    await cooked.dispose();
    return;
  }
  macroInstanceCount = cooked.manifest.placements;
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
      bootMs = now - startedAt;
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
