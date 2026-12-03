import {
  DataType,
  DrawSide,
  FirstPersonControls,
  Geometry,
  GroundCoverLayer,
  GroundCoverSurface,
  Mesh,
  OrbitControls,
  PerspectiveCamera,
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
  readonly doubleSided: boolean;
  readonly baseColor: string | null;
  readonly alpha: string | null;
  readonly normal: string | null;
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

interface ForestPackManifest {
  readonly schema: string;
  readonly sourceBlend: string;
  readonly terrain: {
    readonly width: number;
    readonly height: number;
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
  };
  readonly stats: {
    readonly prototypeCount: number;
    readonly totalUniqueTriangles: number;
    readonly macroInstanceCount: number;
    readonly legacyPartSplitPlacements: number;
  };
  readonly materials: Readonly<Record<string, PackMaterial>>;
  readonly prototypes: readonly PackPrototype[];
}

type ViewpointId = "dense-forest" | "terrain-far" | "needle-backlight" | "ruins-clearing";
type WeatherId = "daylight" | "golden" | "mist" | "backlight";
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
    label: "1 · 林间小径 (Dense Forest)",
    eye: [23.16, 1.35, 47.56],
    target: [13.33, 2.18, 46.16],
    fov: 46
  },
  {
    id: "terrain-far",
    label: "2 · 森林全景 (Terrain Far)",
    eye: [40, 35, 60],
    target: [-20, 4, 15],
    fov: 45
  },
  {
    id: "needle-backlight",
    label: "3 · 针叶逆光 (Filament SSS)",
    eye: [11.5, 2.5, 48.0],
    target: [21.5, 13.5, 36.5],
    fov: 38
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
  readonly elevationDeg: number;
  readonly azimuthDeg: number;
  readonly sunStrength: number;
  readonly sunColor: readonly [number, number, number];
  readonly exposure: number;
  readonly fogEnabled: boolean;
  readonly fogDensity: number;
}

const WEATHER_PRESETS: Readonly<Record<WeatherId, WeatherPreset>> = Object.freeze({
  daylight: {
    id: "daylight",
    label: "林间日光",
    elevationDeg: 35.5,
    azimuthDeg: 138.5,
    sunStrength: 10.5,
    sunColor: [1.0, 0.933, 0.8],
    exposure: 2.35,
    fogEnabled: false,
    fogDensity: 0.00018
  },
  golden: {
    id: "golden",
    label: "金色晨光",
    elevationDeg: 16.0,
    azimuthDeg: 122.0,
    sunStrength: 12.5,
    sunColor: [1.0, 0.72, 0.44],
    exposure: 2.55,
    fogEnabled: true,
    fogDensity: 0.00075
  },
  mist: {
    id: "mist",
    label: "薄雾清晨",
    elevationDeg: 22.0,
    azimuthDeg: 150.0,
    sunStrength: 8.5,
    sunColor: [0.95, 0.94, 0.9],
    exposure: 2.45,
    fogEnabled: true,
    fogDensity: 0.0032
  },
  backlight: {
    id: "backlight",
    label: "针叶逆光",
    elevationDeg: 32.0,
    azimuthDeg: 138.5,
    sunStrength: 11.5,
    sunColor: [1.0, 0.92, 0.76],
    exposure: 2.35,
    fogEnabled: false,
    fogDensity: 0.00018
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

let renderer: Renderer | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
let grassLayer: GroundCoverLayer | undefined;
let fernLayer: GroundCoverLayer | undefined;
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
let selectedWeather: WeatherId = "daylight";
let navMode: NavMode = "orbit";
let sunElevationDeg = WEATHER_PRESETS.daylight.elevationDeg;
let sunAzimuthDeg = WEATHER_PRESETS.daylight.azimuthDeg;
let sunStrength = WEATHER_PRESETS.daylight.sunStrength;
let sunColor: readonly [number, number, number] = WEATHER_PRESETS.daylight.sunColor;
let fogEnabled = WEATHER_PRESETS.daylight.fogEnabled;
let fogDensity = WEATHER_PRESETS.daylight.fogDensity;
let fixedExposure = WEATHER_PRESETS.daylight.exposure;

let windEnabled = true;
let windPlaying = true;
let windSpeed = 4.5;
let windGust = 1.3;
let windTimeSeconds = 0;
let needleTranslucencyWeight = 0.65;

let grassMaxDistance = 54;
let grassCellSize = 0.14;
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
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSolarEnabled(true);
  scene.physical_environment.setSun(
    [dx / len, dy / len, dz / len],
    [sunColor[0] * sunStrength, sunColor[1] * sunStrength, sunColor[2] * sunStrength]
  );
  scene.physical_environment.setSkyLuminanceScale(1);
  scene.physical_environment.weather.configure({ enabled: false });
  scene.volumetrics.configureHeight({
    enabled: fogEnabled,
    scattering: [fogDensity * 0.9, fogDensity * 0.94, fogDensity],
    extinction: [fogDensity, fogDensity, fogDensity],
    baseHeight: 0,
    heightFalloff: 0.08,
    maxDistance: 360,
    g: 0.35,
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
  const preset = WEATHER_PRESETS[id] ?? WEATHER_PRESETS.daylight;
  selectedWeather = preset.id;
  sunElevationDeg = preset.elevationDeg;
  sunAzimuthDeg = preset.azimuthDeg;
  sunStrength = preset.sunStrength;
  sunColor = preset.sunColor;
  fogEnabled = preset.fogEnabled;
  fogDensity = preset.fogDensity;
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
  normalTex: Texture | undefined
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
      uv[i * 2] = (ix / (w - 1)) * 42;
      uv[i * 2 + 1] = (iz / (h - 1)) * 42;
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
  mat.diffuse_color.set(0.88, 0.85, 0.78, 1);
  mat.roughness_factor = 0.92;

  const mesh = new Mesh(geom, mat);
  mesh.castShadow = true;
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

  // 场景：M3 通道 B 地被草海
  const gcFolder = panel.group("场景", "M3 通道 B 地被草海", true);
  panel.bind(gcFolder, {
    label: "林下草丛",
    read: () => grassLayer?.enabled ?? false,
    write: (v) => {
      if (grassLayer) grassLayer.enabled = v;
    }
  });
  panel.bind(gcFolder, {
    label: "林下蕨类",
    read: () => fernLayer?.enabled ?? false,
    write: (v) => {
      if (fernLayer) fernLayer.enabled = v;
    }
  });
  panel.bind(gcFolder, {
    label: "草海视距 (m)",
    read: () => grassMaxDistance,
    write: (v) => {
      grassMaxDistance = v;
      if (grassLayer) {
        grassLayer.maxDistance = v;
        grassLayer.fadeStartDistance = Math.max(8, v * 0.74);
      }
      if (fernLayer) {
        fernLayer.maxDistance = Math.max(12, v * 0.85);
        fernLayer.fadeStartDistance = Math.max(6, v * 0.63);
      }
    },
    options: { min: 16, max: 80, step: 2 }
  });
  panel.bind(gcFolder, {
    label: "晶格间距 (m)",
    read: () => grassCellSize,
    write: (v) => {
      grassCellSize = v;
      if (grassLayer) grassLayer.cellSize = v;
    },
    options: { min: 0.1, max: 0.35, step: 0.01 }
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
        林间日光: "daylight",
        金色晨光: "golden",
        薄雾清晨: "mist",
        针叶逆光: "backlight"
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
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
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
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.setVsmSettings({
    dirtyPageBudget: 48,
    shadowLodErrorTexels: 2.5,
    wpoDisableDistance,
    separateStaticDynamicCache: true
  });

  disposeDevTools = await mountDemoDevTools(renderer);

  // 1) Fetch offline whole-tree forest pack
  const packData = await loader.task("assets", "读取原版 PolyHaven 森林整株几何与地形高度场", async () => {
    const manifestRes = await fetch(`${PACK_URL}/scene-manifest.json`, { signal: abort.signal });
    if (!manifestRes.ok) {
      throw new Error(
        `未找到森林整株资产包（HTTP ${manifestRes.status}），请确认 .local/validation/m5-pine-forest-pack/ 已准备或设置 VEGETATION_FOREST_PACK_DIR`
      );
    }
    const manifest = (await manifestRes.json()) as ForestPackManifest;
    const [geomBuf, instBuf, hfBuf, densBuf] = await Promise.all([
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
      fetch(`${PACK_URL}/terrain-density.u8`, { signal: abort.signal }).then((r) => {
        if (!r.ok) throw new Error(`读取 terrain-density.u8 失败 (HTTP ${r.status})`);
        return r.arrayBuffer();
      })
    ]);
    return {
      manifest,
      geomBuf,
      instBuf,
      hfHeights: new Float32Array(hfBuf),
      hfDensity: new Uint8Array(densBuf)
    };
  });

  const { manifest, geomBuf, instBuf, hfHeights, hfDensity } = packData;
  uniqueTriangles = manifest.stats.totalUniqueTriangles;

  // 2) Load authentic PolyHaven PBR textures & build StandardMaterials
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

  const texCache = new Map<string, Texture>();
  const makeTexture = async (
    uri: string | null | undefined,
    opts: { alphaUri?: string | null; isSrgb?: boolean; size?: number } = {}
  ): Promise<Texture | undefined> => {
    if (!uri) return undefined;
    const size = opts.size ?? 512;
    const isSrgb = opts.isSrgb ?? true;
    const alphaUri = opts.alphaUri ?? null;
    const key = `${uri}|${alphaUri ?? ""}|${size}|${isSrgb ? 1 : 0}`;
    const cached = texCache.get(key);
    if (cached) return cached;

    const bmp = await loadBitmap(uri);
    if (!bmp) return undefined;
    const off = new OffscreenCanvas(size, size);
    const c = off.getContext("2d", { willReadFrequently: true })!;
    c.drawImage(bmp, 0, 0, size, size);
    const rgba = c.getImageData(0, 0, size, size).data;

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
          rgba[i + 3] = useAlphaCh ? aData[i + 3]! : aData[i]!;
        }
      }
    }

    const img = TextureImage.fromArrayBuffer(new Uint8Array(rgba.buffer), 4, DataType.Uint8, size, size, 1);
    img.color_space = isSrgb ? 2 : 1;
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
    const albedoTex = await makeTexture(info?.baseColor, {
      alphaUri: isFoliage ? info?.alpha : null,
      isSrgb: true,
      size: isFoliage ? 1024 : 512
    });
    if (albedoTex) mat.texture_albedo = albedoTex;
    const normalTex = await makeTexture(info?.normal, { isSrgb: false, size: 512 });
    if (normalTex) mat.texture_normal = normalTex;

    if (isFoliage) {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_method = "threshold";
      mat.alpha_cutoff = 0.25;
      mat.draw_side = DrawSide.Double;
      mat.diffuse_color.set(0.86, 1.0, 0.78, 1);
      mat.roughness_factor = 0.66;
      mat.translucency_color.set(0.38, 0.72, 0.14, 1);
      mat.translucency_weight = needleTranslucencyWeight;
      mat.subsurface_power = 7.0;
      mat.subsurface_thickness = 0.3;
      mat.wind_strength = 0.65;
      mat.wind_flutter = 0.42;
      foliageMaterials.push(mat);
    } else {
      mat.roughness_factor = 0.88;
      mat.metallic_factor = 0.0;
    }
    matMap.set(key, mat);
    return mat;
  };

  // 3) Terrain + Material construction + GPU baking of 46 Octahedral Impostors
  const protoGeoms: Geometry[] = [];
  const protoMats: StandardMaterial[] = [];

  await loader.task("materials", "解码原版 PBR 贴图并实机烘焙 46 树种 Octahedral Impostor", async () => {
    const tMatInfo = manifest.materials.main_terrain;
    const [tAlbedo, tNormal] = await Promise.all([
      makeTexture(tMatInfo?.baseColor, { isSrgb: true, size: 1024 }),
      makeTexture(tMatInfo?.normal, { isSrgb: false, size: 512 })
    ]);
    scene.add(createTerrainMesh(manifest, hfHeights, tAlbedo, tNormal));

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

    for (const bmp of bitmapCache.values()) bmp.close();
    bitmapCache.clear();
  });

  // 4) Instantiate Channel A macro instances + Channel B GPU procedural ground cover + Bend SSS
  await loader.task("geometry", "挂载 7,865 宏观实例与通道 B 程序化 GPU 草海", () => {
    scene.impostorSwitchPixels = 195;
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
    const densRgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < hfDensity.length; i++) {
      const d = hfDensity[i]!;
      densRgba[i * 4] = d;
      densRgba[i * 4 + 1] = d;
      densRgba[i * 4 + 2] = d;
      densRgba[i * 4 + 3] = 255;
    }
    const gcSurface = GroundCoverSurface.fromHeightfield({
      originX,
      originZ,
      sizeX,
      sizeZ,
      width,
      height,
      worldHeights: hfHeights,
      densityMap: { width, height, data: densRgba },
      flatGroundColor: [0.16, 0.14, 0.08]
    });
    scene.setGroundCoverSurface(gcSurface);
    scene.groundCoverMaxInstances = 327_680;

    grassLayer = new GroundCoverLayer({
      name: "polyhaven-woodland-grass",
      cellSize: grassCellSize,
      bladesPerCell: 2,
      maxDistance: grassMaxDistance,
      fadeStartDistance: 40,
      lodDistance: 16,
      bladeWidth: 0.048,
      bladeHeight: 0.38,
      heightRandomness: 0.45,
      clumpScale: 2.8,
      clumpStrength: 0.72,
      baseColor: [0.045, 0.075, 0.018],
      tipColor: [0.22, 0.34, 0.075],
      clumpColor: [0.28, 0.25, 0.07],
      subsurfaceColor: [0.42, 0.64, 0.12],
      subsurfaceWeight: 0.78,
      windStrength: 0.75,
      windFlutter: 0.55
    });
    fernLayer = new GroundCoverLayer({
      name: "polyhaven-forest-fern-fronds",
      cellSize: 0.32,
      bladesPerCell: 1,
      maxDistance: 46,
      fadeStartDistance: 34,
      lodDistance: 14,
      bladeWidth: 0.085,
      bladeHeight: 0.62,
      heightRandomness: 0.38,
      clumpScale: 3.6,
      clumpStrength: 0.85,
      seed: 2026,
      baseColor: [0.032, 0.088, 0.016],
      tipColor: [0.18, 0.38, 0.068],
      clumpColor: [0.24, 0.32, 0.065],
      subsurfaceColor: [0.44, 0.7, 0.14],
      subsurfaceWeight: 0.85,
      windStrength: 0.9,
      windFlutter: 0.65
    });
    scene.addGroundCoverLayer(grassLayer);
    scene.addGroundCoverLayer(fernLayer);
    scene.contactShadows.enabled = "auto";
    applyWind();
  });

  const initialWeather = (query.get("weather") as WeatherId | null) ?? "daylight";
  const initialCamera = (query.get("camera") as ViewpointId | null) ?? "dense-forest";
  setWeather(initialWeather in WEATHER_PRESETS ? initialWeather : "daylight");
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
