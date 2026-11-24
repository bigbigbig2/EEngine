import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { ExampleControls, type ControlValue } from "../../shared/example-controls.ts";
import { exampleImageKernels } from "../../shared/image-kernels";
import { MESA_CAMERA, MESA_RENDER_SETTINGS } from "../../shared/mesa-scene.ts";
import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  VSM_DEFAULT_SETTINGS,
  type CloudLayerInput,
  type RenderDebugViewName,
  type VsmSettings
} from "../../../engine/src/index.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { measureCloudQuality, summariseCloudQuality, type CloudQualityOptions } from "./cloud-quality.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import {
  createSkyScene,
  GROUND_SCENE_DEFAULTS,
  type GroundGridSpacingMeters,
  type GroundSceneSettings,
  type LightingDiagnostic
} from "./scene.ts";
import { CLOUD_CUMULUS_FIELDS, CLOUD_LAYER_FIELDS, CLOUD_PROFILE_FIELDS, PANEL } from "./panel.ts";
import { mergeLook, SKY_PRESETS, type CameraViewId, type SkyLook, type SkyPreset, type SkyPresetId } from "./presets.ts";
import { createWeatherField } from "./weather-field.ts";

/** Reference Takram solar irradiance; presets scale and tint it. */
const SOLAR_IRRADIANCE = [1.474, 1.8504, 1.91198] as const;
/** Ground release is shared with the Mesa Commons template, unchanged. */
const GROUND_RELEASE = new URL("../sky-atmosphere/assets/cooked/", location.href).href;
const SKY_CAMERA_POSITION = Object.freeze({ x: 0, y: 1.6, z: 9 });
const SKY_CAMERA_DISTANCE = 40;

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => skyScene?.scene
});
const ui = new ExampleControls(PANEL);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

declare global {
  interface Window {
    skyCloudsDemo: {
      report: () => Record<string, unknown>;
      setPreset: (id: SkyPresetId) => void;
      /** Apply a partial look over a preset (default "day"). */
      applyLook: (look: SkyLook, base?: SkyPresetId) => SkyPreset;
      setCameraView: (id: CameraViewId) => void;
      /** Live tuning hooks for capture scripts and the console. */
      environment: () => ReturnType<typeof environment>;
      renderer: () => Renderer | undefined;
      /** Cloud blur / flicker / jitter / GPU-time measurement (see cloud-quality.ts). */
      measureClouds: (options?: CloudQualityOptions) => ReturnType<typeof measureCloudQuality>;
      /** GPU timestamp capture over N frames (per-pass means). */
      gpuCapture: (frames: number) => Promise<unknown>;
      hidePanel: (hidden: boolean) => void;
    };
  }
}

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing sky clouds element #${id}`);
  return value as T;
};

const canvas = element<HTMLCanvasElement>("viewport");
const phase = element("phase");
const elapsed = element("elapsed");
const loading = element("loading");

ui.output("diagnostics");
ui.output("dirty");

const query = new URLSearchParams(location.search);
const initialPreset = (query.get("preset") ?? "day") as SkyPresetId;
if (!Object.hasOwn(SKY_PRESETS, initialPreset)) throw new Error(`Unknown sky preset '${initialPreset}'`);

const sky = {
  preset: initialPreset as SkyPresetId,
  azimuth: 0,
  elevation: 0,
  strength: 1,
  tint: "#ffffff",
  skyScale: 1,
  skyIblScale: 1,
  exposure: 10,
  bloom: false,
  aerial: true,
  lightingView: "all" as LightingDiagnostic
};
const fog = { enabled: false, visibilityKm: 80, baseHeight: 0, falloff: 0.004, g: 0.5 };
/** Wind animation is off by default; the panel toggle starts it. */
const wind = { playing: false, speed: 1 };
/** Cloud history survives only when a frame advances <= 0.5 s of cloud time. */
const MAX_CLOUD_STEP_SECONDS = 0.25;
let lastCloudStep = 0;
/** Panel-authored layers; the engine receives them with the solo mask applied. */
let authoredLayers: CloudLayerInput[] = [];
let soloLayer: "all" | "0" | "1" | "2" = "all";
/** Per-layer switches (preset-owned, editable in each layer folder). */
let layerEnabled: [boolean, boolean, boolean] = [true, true, true];
let frozen = false;
/** Procedural weather map state (seed and shaping knobs of the field). */
const weatherMap = {
  mode: "procedural" as "procedural" | "default",
  seed: 7,
  clusterCoverage: 0.3,
  cirrusAmount: 0.6,
  puffCells: 32,
  clusterCells: 4,
  bigClouds: 0
};
function applyWeatherMap(): void {
  environment().weather.setField(
    weatherMap.mode === "procedural"
      ? createWeatherField({
          seed: weatherMap.seed,
          clusterCoverage: weatherMap.clusterCoverage,
          cirrusAmount: weatherMap.cirrusAmount,
          puffCells: weatherMap.puffCells,
          clusterCells: weatherMap.clusterCells,
          bigClouds: weatherMap.bigClouds
        })
      : null
  );
}
let cameraView: CameraViewId = (query.get("camera") as CameraViewId | null) ?? "template";

const groundState: Mutable<GroundSceneSettings> = { ...GROUND_SCENE_DEFAULTS };
const vsmState: Mutable<VsmSettings> = { ...VSM_DEFAULT_SETTINGS };
const quality = {
  antiAliasing: MESA_RENDER_SETTINGS.antiAliasing as boolean,
  cameraJitter: MESA_RENDER_SETTINGS.cameraJitter as boolean
};
const geometry = { hzb: MESA_RENDER_SETTINGS.hzb as boolean, sse: MESA_RENDER_SETTINGS.sse as number };
/** Off by default: the first clear-sky probe is still built, later edits reuse it. */
let dynamicClearSkyIbl = false;
let renderScale: number = MESA_RENDER_SETTINGS.renderScale;

const camera = new PerspectiveCamera();
camera.fovDegrees = 55;
camera.near = 0.1;
camera.far = 30_000;
const orbit = new OrbitControls(camera, canvas);
/** Measurement hooks: per-frame camera orbit and fixed cloud time step. */
let spinPerFrame = 0;
let fixedCloudStep = 0;
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.stopListenToKeyEvents();

let renderer: Renderer | undefined;
let skyScene: ReturnType<typeof createSkyScene> | undefined;
let cookedScene: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
const abort = new AbortController();
let closing: Promise<void> | undefined;
let groundGridSpacingMeters: GroundGridSpacingMeters = 1;
let disposed = false;
let running = false;
let lastTime = performance.now();
let cpuMs = 0;
const startTime = performance.now();
let readyAt: number | null = null;
let firstRenderedAtMs: number | null = null;
/** Hooks run in the same task as a submitted frame (canvas still readable). */
const afterRender = new Set<() => void>();
let lastCloudQuality: string | null = null;

function environment() {
  if (!skyScene) throw new Error("Sky scene is not created");
  return skyScene.scene.physical_environment;
}

function setPhase(text: string): void {
  phase.textContent = text;
  elapsed.textContent = `${(((readyAt ?? performance.now()) - startTime) / 1000).toFixed(1)} s`;
}

function fail(reason: unknown): void {
  loader.fail(reason);
  if (disposed) return;
  const message = reason instanceof Error ? reason.message : String(reason);
  running = false;
  ui.text("error", message);
  setPhase(message);
  console.error(reason);
}

function srgbToLinear(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function linearTint(hex: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) throw new RangeError(`Expected #rrggbb color, received '${hex}'`);
  const value = Number.parseInt(match[1]!, 16);
  return [srgbToLinear((value >>> 16) & 0xff), srgbToLinear((value >>> 8) & 0xff), srgbToLinear(value & 0xff)];
}

function direction(azimuthDegrees: number, elevationDegrees: number): [number, number, number] {
  const azimuth = (azimuthDegrees * Math.PI) / 180;
  const elevation = (elevationDegrees * Math.PI) / 180;
  return [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation)];
}

function applySun(): void {
  const tint = linearTint(sky.tint);
  environment().setSun(
    direction(sky.azimuth, sky.elevation),
    [
      SOLAR_IRRADIANCE[0] * sky.strength * tint[0],
      SOLAR_IRRADIANCE[1] * sky.strength * tint[1],
      SOLAR_IRRADIANCE[2] * sky.strength * tint[2]
    ]
  );
}

function applySkyLook(): void {
  const env = environment();
  env.setSkyLuminanceScale(sky.skyScale);
  env.setLightingDiagnostic(sky.lightingView, sky.aerial);
}

/** Preset-owned output state. The shared 画面输出 folder owns later edits of
 * exposure and bloom, and 天空 IBL 强度 writes the environment directly, so
 * ordinary sky edits never re-apply these and overwrite the user's value. */
function applyPresetOutput(): void {
  environment().setSkyIblScale(sky.skyIblScale);
  if (renderer) {
    renderer.setFixedExposure(sky.exposure);
    renderer.bloom_enabled = sky.bloom;
  }
}

function applyFog(): void {
  if (!skyScene) return;
  // Koschmieder visibility: beta = 3.912 / V. Slightly blue-weighted haze.
  const beta = 3.912 / (fog.visibilityKm * 1000);
  skyScene.scene.volumetrics.configureHeight({
    enabled: fog.enabled,
    scattering: [0.88 * beta, 0.93 * beta, 0.98 * beta],
    extinction: [beta, beta, beta],
    baseHeight: fog.baseHeight,
    heightFalloff: fog.falloff,
    maxDistance: 25_000,
    g: fog.g,
    solarLighting: true,
    localLighting: false,
    shadows: true
  });
}

function setCameraView(view: CameraViewId): void {
  cameraView = view;
  if (view === "template") {
    camera.position.set(MESA_CAMERA.position.x, MESA_CAMERA.position.y, MESA_CAMERA.position.z);
    orbit.target.copy(MESA_CAMERA.target);
    camera.lookAt(MESA_CAMERA.target);
    orbit.minDistance = 1.5;
    orbit.maxDistance = 80;
    orbit.maxPolarAngle = Math.PI * 0.49;
  } else {
    const look = direction(activePreset.view.azimuth, activePreset.view.pitch);
    const target = {
      x: SKY_CAMERA_POSITION.x + look[0] * SKY_CAMERA_DISTANCE,
      y: SKY_CAMERA_POSITION.y + look[1] * SKY_CAMERA_DISTANCE,
      z: SKY_CAMERA_POSITION.z + look[2] * SKY_CAMERA_DISTANCE
    };
    camera.position.set(SKY_CAMERA_POSITION.x, SKY_CAMERA_POSITION.y, SKY_CAMERA_POSITION.z);
    orbit.target.set(target.x, target.y, target.z);
    camera.lookAt(orbit.target);
    // Orbiting around a raised target: keep the eye above the ground plane.
    orbit.minDistance = 5;
    orbit.maxDistance = SKY_CAMERA_DISTANCE;
    orbit.maxPolarAngle = Math.acos(-Math.min(0.99, (target.y - 0.8) / SKY_CAMERA_DISTANCE));
  }
  orbit.reset();
  renderer?.invalidateTemporalHistory();
}

/** The preset (or merged look) whose values are currently applied. */
let activePreset: SkyPreset = SKY_PRESETS[initialPreset];

function applyPreset(id: SkyPresetId): void {
  const preset: SkyPreset | undefined = SKY_PRESETS[id];
  if (!preset) throw new Error(`Unknown sky preset '${id}'`);
  applyPresetObject(id, preset);
}

/** Apply a look on top of a preset (batch capture and console tuning). */
function applyLook(look: SkyLook, base: SkyPresetId = "day"): SkyPreset {
  const preset = mergeLook(SKY_PRESETS[base], look);
  applyPresetObject(base, preset);
  return preset;
}

function applyPresetObject(id: SkyPresetId, preset: SkyPreset): void {
  sky.preset = id;
  activePreset = preset;
  Object.assign(sky, {
    azimuth: preset.azimuth,
    elevation: preset.elevation,
    strength: preset.strength,
    tint: preset.tint,
    skyScale: preset.skyScale,
    skyIblScale: preset.skyIblScale,
    exposure: preset.exposure,
    bloom: preset.bloom
  });
  Object.assign(fog, preset.fog);
  const env = environment();
  env.setSource("physical");
  env.setSolarEnabled(true);
  Object.assign(weatherMap, {
    mode: preset.weatherMap,
    clusterCoverage: preset.clusterCoverage,
    cirrusAmount: preset.cirrusAmount,
    puffCells: preset.puffCells,
    clusterCells: preset.clusterCells,
    bigClouds: preset.bigClouds
  });
  applyWeatherMap();
  authoredLayers = preset.layers.map((layer) => ({ ...layer, profile: [...layer.profile] }) as CloudLayerInput);
  layerEnabled = [...preset.layerEnabled] as [boolean, boolean, boolean];
  env.weather.configure({
    enabled: true,
    coverage: preset.coverage,
    wind: preset.wind,
    layers: soloMasked(),
    scattering: preset.scattering,
    absorption: preset.absorption,
    shapeScale: preset.shapeScale,
    detailScale: preset.detailScale,
    marchStepScale: preset.marchStepScale,
    marchLightScale: preset.marchLightScale,
    viewDivisor: preset.viewDivisor,
    viewPhaseStride: preset.viewPhaseStride,
    cloudUpsample: preset.cloudUpsample,
    shapeStretch: preset.shapeStretch,
    shapeShear: preset.shapeShear,
    warpAmount: preset.warpAmount,
    warpScale: preset.warpScale,
    selfShadowSteps: preset.selfShadowSteps,
    selfShadowDistance: preset.selfShadowDistance,
    skyOcclusion: preset.skyOcclusion,
    noiseFilter: preset.noiseFilter,
    cloudSharpness: preset.cloudSharpness,
    marchJitter: preset.marchJitter,
    historySamples: preset.historySamples,
    cloudReactive: preset.cloudReactive
  });
  applySun();
  applySkyLook();
  applyPresetOutput();
  applyFog();
  if (cameraView === "sky") setCameraView("sky");
  renderer?.invalidateTemporalHistory();
  ui.set("preset", id);
  ui.panel.invalidate();
  ui.text("dirty", `${preset.label} · ${preset.reference}`);
}

function soloMasked(): CloudLayerInput[] {
  // Disabled or non-solo layers get density 0: the engine skips them.
  return authoredLayers.map((layer, index) =>
    layerEnabled[index] && (soloLayer === "all" || Number(soloLayer) === index) ? layer : { ...layer, density: 0 }
  );
}

function pushLayers(): void {
  environment().weather.configure({ layers: soloMasked() });
}

function syncRendererSettings(): void {
  if (!renderer) return;
  renderer.shadowVisibilityEnabled = ui.flag("vsm");
  renderer.setResolutionScale(renderScale);
  renderer.fsr3_enabled = quality.antiAliasing;
  renderer.temporal_jitter_enabled = quality.cameraJitter;
  renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
  renderer.packed_visibility_hzb_enabled = geometry.hzb;
  renderer.packed_visibility_sse_threshold = geometry.sse;
  renderer.physical_clear_sky_ibl_updates_enabled = dynamicClearSkyIbl;
  renderer.setPhysicalClearSkyProbeSpacingMeters(
    MESA_RENDER_SETTINGS.clearSkyProbeHorizontalStepMeters,
    MESA_RENDER_SETTINGS.clearSkyProbeVerticalStepMeters
  );
}

function resize(): void {
  if (!renderer) return;
  const width = Math.max(320, window.innerWidth);
  const height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function setQuality(key: keyof typeof quality, checked: boolean): void {
  quality[key] = checked;
  if (key === "antiAliasing" && !checked) {
    renderScale = 1;
    ui.set("render-scale", "1");
    ui.text("render-scale-value", "100%");
  }
  renderer?.invalidateTemporalHistory();
  syncRendererSettings();
}

/** Bind a control to state it reads back, so presets refresh the panel. */
function bind(key: string, read: () => ControlValue, write: (value: ControlValue) => void): void {
  ui.connect(key, {
    read,
    write: (value) => {
      write(value);
      ui.text("dirty", "已应用");
    }
  });
}

function bindNumber(key: string, read: () => number, write: (value: number) => void): void {
  bind(key, read, (value) => {
    const next = Number(value);
    if (Number.isFinite(next)) write(next);
  });
}

function wireSkyControls(): void {
  const env = environment();
  ui.onChange("preset", () => {
    const id = ui.value("preset") as SkyPresetId;
    if (id !== sky.preset) applyPreset(id);
  });
  ui.onChange("camera-view", () => setCameraView(ui.value("camera-view") as CameraViewId));
  bindNumber("sun-azimuth", () => sky.azimuth, (v) => ((sky.azimuth = v), applySun()));
  bindNumber("sun-elevation", () => sky.elevation, (v) => ((sky.elevation = v), applySun()));
  bindNumber("sun", () => sky.strength, (v) => ((sky.strength = v), applySun()));
  bind("sun-tint", () => sky.tint, (v) => ((sky.tint = String(v)), applySun()));
  bindNumber("sky", () => sky.skyScale, (v) => ((sky.skyScale = v), applySkyLook()));
  bindNumber("exposure", () => sky.exposure, (v) => ((sky.exposure = v), renderer?.setFixedExposure(v)));
  bind("bloom", () => sky.bloom, (v) => {
    sky.bloom = Boolean(v);
    if (renderer) renderer.bloom_enabled = sky.bloom;
  });
  bind("aerial-perspective", () => sky.aerial, (v) => ((sky.aerial = Boolean(v)), applySkyLook()));
  bind(
    "lighting-contribution",
    () => sky.lightingView,
    (v) => ((sky.lightingView = String(v) as LightingDiagnostic), applySkyLook())
  );
  bind(
    "ibl-updates",
    () => dynamicClearSkyIbl,
    (v) => ((dynamicClearSkyIbl = Boolean(v)), syncRendererSettings())
  );

  bind("clouds", () => env.weather.snapshot().enabled, (v) => env.weather.configure({ enabled: Boolean(v) }));
  bindNumber("cloud-coverage", () => env.weather.snapshot().coverage, (v) => env.weather.configure({ coverage: v }));
  bindNumber(
    "cloud-scattering",
    () => env.weather.snapshot().scattering,
    (v) => env.weather.configure({ scattering: v })
  );
  bindNumber(
    "cloud-absorption",
    () => env.weather.snapshot().absorption,
    (v) => env.weather.configure({ absorption: v })
  );
  for (const [axis, key] of [
    [0, "wind-x"],
    [1, "wind-z"]
  ] as const) {
    bindNumber(
      key,
      () => env.weather.snapshot().wind[axis],
      (v) => {
        const next = [...env.weather.snapshot().wind] as [number, number];
        next[axis] = v;
        env.weather.configure({ wind: next });
      }
    );
  }
  bind("wind-play", () => wind.playing, (v) => (wind.playing = Boolean(v)));
  bindNumber("wind-speed", () => wind.speed, (v) => (wind.speed = v));
  for (let index = 0; index < 3; index++) {
    bind(
      `cloud-${index}-type`,
      () => authoredLayers[index]!.type ?? "classic",
      (v) => {
        authoredLayers[index] = { ...authoredLayers[index]!, type: String(v) === "cumulus" ? "cumulus" : "classic" };
        pushLayers();
      }
    );
    for (const [field, , min, max, , fallback] of CLOUD_CUMULUS_FIELDS) {
      bindNumber(
        `cloud-${index}-${field}`,
        () => authoredLayers[index]![field] ?? fallback,
        (v) => {
          authoredLayers[index] = { ...authoredLayers[index]!, [field]: Math.min(max, Math.max(min, v)) };
          pushLayers();
        }
      );
    }
    bind(
      `cloud-${index}-enabled`,
      () => layerEnabled[index]!,
      (v) => {
        layerEnabled[index] = Boolean(v);
        pushLayers();
      }
    );
    for (const [field, , min, max] of CLOUD_LAYER_FIELDS) {
      bindNumber(
        `cloud-${index}-${field}`,
        () => authoredLayers[index]![field],
        (v) => {
          authoredLayers[index] = { ...authoredLayers[index]!, [field]: Math.min(max, Math.max(min, v)) };
          pushLayers();
        }
      );
    }
    for (const [channel] of CLOUD_PROFILE_FIELDS) {
      bindNumber(
        `cloud-${index}-profile-${channel}`,
        () => authoredLayers[index]!.profile[channel],
        (v) => {
          const profile = [...authoredLayers[index]!.profile] as [number, number, number, number];
          profile[channel] = v;
          authoredLayers[index] = { ...authoredLayers[index]!, profile };
          pushLayers();
        }
      );
    }
  }
  bindNumber(
    "cloud-shape-scale",
    () => env.weather.snapshot().shapeScale ?? 20_000,
    (v) => env.weather.configure({ shapeScale: Math.min(200_000, Math.max(500, v)) })
  );
  bindNumber(
    "cloud-detail-scale",
    () => env.weather.snapshot().detailScale ?? 2_500,
    (v) => env.weather.configure({ detailScale: Math.min(50_000, Math.max(50, v)) })
  );
  bindNumber(
    "cloud-march-step",
    () => env.weather.snapshot().marchStepScale ?? 1,
    (v) => env.weather.configure({ marchStepScale: Math.min(4, Math.max(0.1, v)) })
  );
  bindNumber(
    "cloud-light-step",
    () => env.weather.snapshot().marchLightScale ?? env.weather.snapshot().marchStepScale ?? 1,
    (v) => env.weather.configure({ marchLightScale: Math.min(4, Math.max(0.1, v)) })
  );
  bind(
    "cloud-resolution",
    () => {
      const w = env.weather.snapshot();
      return `${w.viewDivisor ?? 4}${w.viewPhaseStride === 8 ? "x" : w.viewPhaseStride === 4 ? "s" : ""}`;
    },
    (v) => {
      const value = String(v);
      env.weather.configure({
        viewDivisor: Number.parseInt(value, 10) as 1 | 2 | 3 | 4,
        viewPhaseStride: value.endsWith("x") ? 8 : value.endsWith("s") ? 4 : 2
      });
      renderer?.invalidateTemporalHistory();
    }
  );
  bind(
    "cloud-upsample",
    () => env.weather.snapshot().cloudUpsample ?? "smooth",
    (v) => {
      const mode = String(v);
      env.weather.configure({ cloudUpsample: mode === "sharp" || mode === "cubic" ? mode : "smooth" });
    }
  );
  bindNumber(
    "cloud-sharpness",
    () => env.weather.snapshot().cloudSharpness ?? 0.5,
    (v) => env.weather.configure({ cloudSharpness: Math.min(1, Math.max(0, v)) })
  );
  bind(
    "cloud-march-jitter",
    () => {
      const j = env.weather.snapshot().marchJitter;
      return j === "spatial" ? "spatial" : j ? "temporal" : "off";
    },
    (v) => {
      const mode = String(v);
      env.weather.configure({ marchJitter: mode === "spatial" ? "spatial" : mode === "temporal" });
      renderer?.invalidateTemporalHistory();
    }
  );
  bindNumber(
    "cloud-history",
    () => env.weather.snapshot().historySamples ?? 3,
    (v) => env.weather.configure({ historySamples: Math.min(63, Math.max(1, Math.round(v))) })
  );
  bindNumber(
    "cloud-reactive",
    () => env.weather.snapshot().cloudReactive ?? 1,
    (v) => env.weather.configure({ cloudReactive: Math.min(1, Math.max(0, v)) })
  );
  for (const [key, field, min, max] of [
    ["cloud-stretch", "shapeStretch", 1, 16],
    ["cloud-shear", "shapeShear", -5000, 5000],
    ["cloud-warp", "warpAmount", 0, 20000],
    ["cloud-warp-scale", "warpScale", 100, 200000]
  ] as const) {
    bindNumber(
      key,
      () => (env.weather.snapshot()[field] as number | undefined) ?? (field === "shapeStretch" ? 1 : field === "warpScale" ? 8000 : 0),
      (v) => env.weather.configure({ [field]: Math.min(max, Math.max(min, v)) })
    );
  }
  bind("weather-map", () => weatherMap.mode, (v) => ((weatherMap.mode = String(v) as typeof weatherMap.mode), applyWeatherMap()));
  bindNumber("weather-seed", () => weatherMap.seed, (v) => ((weatherMap.seed = Math.round(v)), applyWeatherMap()));
  bindNumber("weather-clusters", () => weatherMap.clusterCoverage, (v) => ((weatherMap.clusterCoverage = Math.min(1, Math.max(0, v))), applyWeatherMap()));
  bindNumber("weather-puffs", () => weatherMap.puffCells, (v) => ((weatherMap.puffCells = Math.min(256, Math.max(4, Math.round(v)))), applyWeatherMap()));
  bindNumber("weather-cluster-cells", () => weatherMap.clusterCells, (v) => ((weatherMap.clusterCells = Math.min(64, Math.max(1, Math.round(v)))), applyWeatherMap()));
  bindNumber("weather-big", () => weatherMap.bigClouds, (v) => ((weatherMap.bigClouds = Math.min(1, Math.max(0, v))), applyWeatherMap()));
  bindNumber(
    "cloud-shadow-steps",
    () => env.weather.snapshot().selfShadowSteps ?? 2,
    (v) => env.weather.configure({ selfShadowSteps: Math.min(8, Math.max(2, Math.round(v))) })
  );
  bindNumber(
    "cloud-shadow-distance",
    () => env.weather.snapshot().selfShadowDistance ?? 1200,
    (v) => env.weather.configure({ selfShadowDistance: Math.min(10000, Math.max(100, v)) })
  );
  bindNumber(
    "cloud-sky-occlusion",
    () => env.weather.snapshot().skyOcclusion ?? 0,
    (v) => env.weather.configure({ skyOcclusion: Math.min(20, Math.max(0, v)) })
  );
  bindNumber(
    "cloud-noise-filter",
    () => env.weather.snapshot().noiseFilter ?? 0,
    (v) => env.weather.configure({ noiseFilter: Math.min(8, Math.max(0, v)) })
  );
  bindNumber("weather-cirrus", () => weatherMap.cirrusAmount, (v) => ((weatherMap.cirrusAmount = Math.min(1, Math.max(0, v))), applyWeatherMap()));
  bind("cloud-solo", () => soloLayer, (v) => ((soloLayer = String(v) as typeof soloLayer), pushLayers()));
  bind("cloud-freeze", () => frozen, (v) => (frozen = Boolean(v)));
  ui.onAction("cloud-reset-time", () => {
    env.setTimeSeconds(0);
    renderer?.invalidateTemporalHistory();
  });
  ui.onAction("cloud-reset-history", () => renderer?.invalidateTemporalHistory());
  ui.onAction("cloud-reset-preset", () => applyPreset(sky.preset));
  ui.onAction("cloud-quality", async () => {
    ui.text("dirty", "云质量测试中（约 30 秒，请不要操作页面）…");
    try {
      const result = await measureClouds({ images: false });
      lastCloudQuality = summariseCloudQuality(result);
      console.info("[sky-clouds] cloud quality", result);
      ui.text("dirty", "云质量测试完成，结果见「诊断与资源 → 运行报告」和控制台");
    } catch (error) {
      lastCloudQuality = `测试失败：${error instanceof Error ? error.message : String(error)}`;
      ui.text("dirty", lastCloudQuality);
    }
    refreshDiagnostics();
  });

  bind("fog", () => fog.enabled, (v) => ((fog.enabled = Boolean(v)), applyFog()));
  bindNumber("fog-visibility", () => fog.visibilityKm, (v) => ((fog.visibilityKm = Math.max(0.1, v)), applyFog()));
  bindNumber("fog-base", () => fog.baseHeight, (v) => ((fog.baseHeight = v), applyFog()));
  bindNumber("fog-falloff", () => fog.falloff, (v) => ((fog.falloff = Math.max(0, v)), applyFog()));
  bindNumber("fog-g", () => fog.g, (v) => ((fog.g = v), applyFog()));
}

function wireRendererControls(): void {
  ui.onChange("ground-grid-spacing", () => {
    groundGridSpacingMeters = Number(ui.value("ground-grid-spacing")) as GroundGridSpacingMeters;
    skyScene?.setGroundGridSpacing(groundGridSpacingMeters);
    renderer?.invalidateTemporalHistory();
  });
  const applyGroundMaterial = (): void => {
    skyScene?.setGroundMaterial(groundState);
    renderer?.invalidateTemporalHistory();
  };
  ui.onChange("ground-base-color", () => {
    groundState.baseColor = ui.value("ground-base-color");
    applyGroundMaterial();
  });
  ui.onChange("ground-roughness", () => {
    if (!ui.validate("ground-roughness")) return;
    groundState.roughness = ui.number("ground-roughness");
    applyGroundMaterial();
  });
  ui.onChange("ground-metallic", () => {
    if (!ui.validate("ground-metallic")) return;
    groundState.metallic = ui.number("ground-metallic");
    applyGroundMaterial();
  });
  ui.onChange("debug-view", syncRendererSettings);
  ui.onChange("hzb", () => {
    geometry.hzb = ui.flag("hzb");
    syncRendererSettings();
    renderer?.invalidateTemporalHistory();
  });
  ui.onChange("sse", () => {
    if (!ui.validate("sse")) return;
    geometry.sse = ui.number("sse");
    syncRendererSettings();
    renderer?.invalidateTemporalHistory();
  });
  ui.onChange("vsm", syncRendererSettings);
  ui.onChange("vsm-filter", () => {
    renderer?.setVsmSettings({ filterMode: ui.value("vsm-filter") as VsmSettings["filterMode"] });
    syncRendererSettings();
  });
  ui.onAction("vsm-rebuild", () => renderer?.invalidateVsmPages());
  ui.onChange("fsr3", () => setQuality("antiAliasing", ui.flag("fsr3")));
  ui.onChange("jitter", () => setQuality("cameraJitter", ui.flag("jitter")));
  ui.onChange("render-scale", () => {
    renderScale = ui.number("render-scale");
    ui.text("render-scale-value", `${Math.round(renderScale * 100)}%`);
    syncRendererSettings();
  });
  ui.onAction("frame-scene", () => setCameraView(cameraView));
  ui.onAction("fullscreen", () => {
    void document.documentElement.requestFullscreen?.();
  });
  window.addEventListener("resize", resize);
  ui.status("cloud-summary", "cloud-shape-scale", () => {
    const res = renderer?.resolutionEvidence();
    const internal = res?.internal as readonly number[] | undefined;
    const divisor = environment().weather.snapshot().viewDivisor ?? 4;
    const grid = internal ? `${Math.ceil(internal[0]! / divisor)}×${Math.ceil(internal[1]! / divisor)}` : "--";
    const step = lastCloudStep.toFixed(3);
    const solo = soloLayer === "all" ? "全部" : `第 ${Number(soloLayer) + 1} 层`;
    return `云网格 ${grid}（内部分辨率 1/${divisor}）· 每帧推进 ${step} s（≤ 0.5 s 保留历史）· 显示 ${solo}`;
  });
  ui.status("sky-summary", "preset", () => {
    const preset = SKY_PRESETS[sky.preset];
    return `${preset.label} · 太阳 ${sky.elevation.toFixed(1)}° / ${sky.azimuth.toFixed(0)}° · 曝光 ${sky.exposure}`;
  });
}

function report(): Record<string, unknown> {
  const snapshot = skyScene?.scene.physical_environment.snapshot();
  return {
    example: "sky-clouds",
    cloudQuality: lastCloudQuality,
    preset: sky.preset,
    cameraView,
    sky: { ...sky },
    layerEnabled: [...layerEnabled],
    fog: { ...fog },
    wind: { ...wind },
    weather: snapshot?.weather ?? null,
    environment: snapshot
      ? {
          sunDirectionWorld: snapshot.sunDirectionWorld,
          sunIrradiance: snapshot.sunIrradiance,
          skyLuminanceScale: snapshot.skyLuminanceScale,
          timeSeconds: snapshot.timeSeconds
        }
      : null,
    ground: { ...groundState, groundGridSpacingMeters },
    assetRelease: cookedScene ? { releaseId: cookedScene.releaseId } : null,
    startup: {
      timeToFirstRenderedFrameMs: firstRenderedAtMs === null ? null : firstRenderedAtMs - startTime,
      renderedFrameCount: renderer?.frameSubmissionEvidence()?.renderedFrameCount ?? 0
    },
    camera: {
      position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
      target: { x: orbit.target.x, y: orbit.target.y, z: orbit.target.z }
    },
    quality: { ...quality, renderScale },
    resolution: renderer?.resolutionEvidence() ?? null,
    submission: renderer?.frameSubmissionEvidence() ?? null,
    devtools: renderer
      ? { deviceLost: renderer.deviceLost, rejectedCallbacks: renderer.devtools.rejectedCallbacks }
      : null
  };
}

function refreshDiagnostics(): void {
  ui.text("diagnostics", JSON.stringify(report(), null, 2));
}

function frame(time: number): void {
  if (disposed) return;
  requestAnimationFrame(frame);
  if (!running || !renderer || !skyScene) return;
  const delta = Math.min((time - lastTime) / 1000, 0.1);
  lastTime = time;
  lastCloudStep = 0;
  if (wind.playing && !frozen && wind.speed > 0) {
    const env = skyScene.scene.physical_environment;
    lastCloudStep = Math.min((fixedCloudStep > 0 ? fixedCloudStep : delta) * wind.speed, MAX_CLOUD_STEP_SECONDS);
    env.setTimeSeconds(env.timeSeconds + lastCloudStep);
  }
  if (spinPerFrame !== 0) orbit.rotateLeft(spinPerFrame);
  orbit.update(delta);
  const started = performance.now();
  const before = renderer.frame_count;
  if (allowPanelFrame(renderer)) renderer.render(skyScene.scene, camera, delta);
  cpuMs = performance.now() - started;
  perf.record(time, started, cpuMs, before, renderer.frame_count);
  if (renderer.frame_count > before) for (const hook of [...afterRender]) hook();
  if (firstRenderedAtMs === null && (renderer.frameSubmissionEvidence()?.renderedFrameCount ?? 0) > 0) {
    firstRenderedAtMs = performance.now();
    readyAt = firstRenderedAtMs;
    setPhase(`就绪 · ${SKY_PRESETS[sky.preset].label}`);
    loading.classList.add("complete");
    refreshDiagnostics();
  }
}

const perf = createPerformanceCapture({
  getRenderer: () => renderer,
  isReady: () => running,
  isDisposed: () => disposed,
  hasFailed: () => false,
  report,
  isPlaying: () => wind.playing && !frozen,
  timeSeconds: () => skyScene?.scene.physical_environment.timeSeconds ?? 0,
  cloudsEnabled: () => skyScene?.scene.physical_environment.weather.snapshot().enabled ?? false
});

function measureClouds(options: CloudQualityOptions = {}) {
  return measureCloudQuality(
    {
      renderer: () => renderer,
      canvas,
      camera,
      afterRender,
      cloudClock: () => ({ frozen, speed: wind.speed, playing: wind.playing }),
      setCloudClock: (state) => {
        frozen = state.frozen;
        wind.speed = state.speed;
        wind.playing = state.playing ?? true;
        ui.panel.invalidate();
      },
      cameraView: () => cameraView,
      setCameraView,
      quality: () => ({ fsr3: quality.antiAliasing, jitter: quality.cameraJitter, renderScale }),
      setQuality: (state) => {
        quality.antiAliasing = state.fsr3;
        quality.cameraJitter = state.jitter;
        renderScale = state.renderScale;
        syncRendererSettings();
        ui.panel.invalidate();
      },
      gpu: (frames) => perf.capture(frames, "full"),
      setSpin: (radians) => {
        spinPerFrame = radians;
      },
      setFixedCloudStep: (seconds) => {
        fixedCloudStep = seconds;
      }
    },
    options
  );
}

async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("当前浏览器没有 WebGPU，请使用支持 WebGPU 的浏览器。");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU canvas context");
  skyScene = createSkyScene();
  applyPreset(sky.preset);
  setCameraView(cameraView);
  wireSkyControls();
  wireRendererControls();
  setPhase("准备图像编码内核…");
  const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
    exampleImageKernels()
  );
  if (disposed) return;
  setPhase("初始化 WebGPU…");
  renderer = new Renderer({
    autoExposure: false,
    fixedExposure: sky.exposure,
    imageTextureKernels,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    renderScale,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  renderer.packed_visibility_hzb_enabled = geometry.hzb;
  renderer.packed_visibility_sse_threshold = geometry.sse;
  await loader.initialize(renderer, { context });
  const disposeTools = await mountDemoDevTools(renderer);
  ui.panel.onDispose(disposeTools);
  resize();
  renderer.setVsmSettings(vsmState);
  applySkyLook();
  applyPresetOutput();
  syncRendererSettings();
  setPhase("加载地面离线资产…");
  cookedScene = await loadCookedScene(renderer, skyScene.scene, GROUND_RELEASE, abort.signal, setPhase, 1024 ** 3);
  if (disposed) {
    await cookedScene.dispose();
    return;
  }
  await loader.prepare(renderer, skyScene.scene);
  skyScene.attachMaterials(cookedScene.materials);
  renderer.invalidateTemporalHistory();
  skyScene.setOfflineMetadata({
    instances: cookedScene.manifest.placements,
    triangles: cookedScene.manifest.sourceTriangles
  });
  running = true;
  setPhase("准备首帧渲染管线…");
  refreshDiagnostics();
  window.skyCloudsDemo = {
    report,
    setPreset: applyPreset,
    applyLook,
    setCameraView,
    environment,
    gpuCapture: (frames: number) => perf.capture(frames, "full"),
    renderer: () => renderer,
    measureClouds,
    hidePanel: (hidden) => {
      for (const element of document.querySelectorAll<HTMLElement>(".example-debug-panel, #loading"))
        element.style.display = hidden ? "none" : "";
    }
  };
  requestAnimationFrame(frame);
}

function dispose(): Promise<void> {
  loader.cancel();
  if (closing) return closing;
  disposed = true;
  running = false;
  abort.abort();
  orbit.dispose();
  closing = (async () => {
    await cookedScene?.dispose();
    renderer?.destroy();
  })();
  return closing;
}

window.addEventListener("pagehide", () => void dispose(), { once: true });

void start()
  .then(() => {
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "sky-clouds",
      panel: ui.panel,
      ui,
      renderer: () => renderer,
      scene: () => skyScene?.scene,
      camera,
      controls: () => orbit,
      canvas,
      modules: ["vsm"],
      physicalSky: true,
      nativeBaseline: false,
      resetCamera: () => {
        void ui.run("frame-scene");
      },
      release: dispose,
      report,
      framing: () => cookedScene?.framing
    });
  })
  .catch(fail);

window.addEventListener("pagehide", () => ui.dispose(), { once: true });

ui.panel.onRefresh(refreshDiagnostics, { folder: ui.section("Diagnostics"), intervalMs: 1000 });
ui.panel.onRefresh(
  () => {
    if (readyAt === null) elapsed.textContent = `${((performance.now() - startTime) / 1000).toFixed(1)} s`;
  },
  { intervalMs: 1000 }
);
ui.metric("quick-cpu", "Render call", () => `${cpuMs.toFixed(2)} ms`);
ui.metric("quick-gpu", "GPU command", () => "--");
