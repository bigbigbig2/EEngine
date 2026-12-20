import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountRangeHud, type RangeHudHandle } from "../../shared/range-hud.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS
} from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import {
  createM5WeatherGlassScene,
  M5_VIEWS,
  type M5DynamicState,
  type M5ViewId
} from "./scene.ts";

const query = new URLSearchParams(location.search);
const initialPaused = query.has("paused");
const fixedExposure = Math.max(0.1, Math.min(64, Number(query.get("fixedExposure") ?? 1.0)));
const autoExposure = (query.get("exposure") ?? "fixed") === "auto";
const profile = query.get("profile") === "quality" ? "quality" : "performance";
const flag = (key: string, fallback: boolean): boolean => {
  const raw = query.get(key);
  return raw === null ? fallback : raw !== "0" && raw.toLowerCase() !== "false";
};
const giEnabled = flag("gi", true);
const vsmEnabled = flag("vsm", true);
const aoEnabled = flag("ao", true);
const ssrEnabled = flag("ssr", true);
const fogQueryOverride = query.get("fog");
const cloudsQueryOverride = query.get("clouds");
const glassEnabled = flag("glass", true);
const skyEnabled = flag("sky", true);
const core8Limits = flag("core8", false);
const renderScale = Math.max(0.5, Math.min(1.0, Number(query.get("renderScale") ?? 1.0)));
const initialView = (
  query.get("view") && query.get("view")! in M5_VIEWS ? query.get("view") : "glass-caustics-optical"
) as M5ViewId;
const initialPreset = query.get("preset");

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const {
  scene,
  meshCount,
  bounds,
  getSunDir,
  getPreset,
  setSun,
  setLightPreset,
  updateDynamic
} = createM5WeatherGlassScene();

if (!glassEnabled) {
  for (const inst of [...scene.instances.instances]) {
    const mat = inst.material as { transmission_factor?: number } | undefined;
    if (mat && Number(mat.transmission_factor) > 0) {
      scene.remove(inst);
    }
  }
}

const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });

const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 300;
camera.fovDegrees = 50;
const controls = new FirstPersonControls(camera, canvas);
controls.movementSpeed = 4.5;
controls.lookSpeed = 0.16;
controls.dampingFactor = 1;

let renderer: Renderer | undefined;
let ready = false;
let paused = initialPaused;
let disposed = false;
let failure: string | null = null;
let currentView: M5ViewId = initialView;
let hud: RangeHudHandle | undefined;
let lastTime = performance.now();
let rafId = 0;
let motionSeconds = 0;
const gpuErrors: string[] = [];
const dynamics: M5DynamicState = {
  shutterAuto: false,
  movingBox: false,
  alcoveLightOrbit: false,
  specularRibbonSweep: false
};

function applyQueryEnvironmentOverrides(): void {
  if (fogQueryOverride === "1" || fogQueryOverride === "true") {
    scene.volumetrics.configureHeight({ enabled: true, froxelEnabled: true, shadows: true, localLighting: true });
  } else if (fogQueryOverride === "0" && getPreset() !== "interior-fog" && getPreset() !== "froxel-shafts" && !scene.weather.enabled) {
    scene.volumetrics.configureHeight({ enabled: false, froxelEnabled: false });
  }
  if (cloudsQueryOverride === "0" || cloudsQueryOverride === "false") {
    scene.physical_environment.weather.configure({ enabled: false });
  } else if (cloudsQueryOverride === "1" || cloudsQueryOverride === "true") {
    scene.physical_environment.weather.configure({ enabled: true, coverage: 0.48, quality: "balanced" });
  }
}

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  controls.stop();
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  controls.setOrientation();
  camera.update();
  scene.weather.setCameraContext(
    [position[0]!, position[1]!, position[2]!],
    [target[0]! - position[0]!, target[1]! - position[1]!, target[2]! - position[2]!]
  );
  if (cut) {
    renderer?.invalidateTemporalHistory();
  }
}

function setView(id: M5ViewId, applyPreset = false): void {
  const pose = M5_VIEWS[id];
  if (!pose) return;
  currentView = id;
  if (applyPreset) {
    setLightPreset(pose.defaultPreset);
    applyQueryEnvironmentOverrides();
  }
  setCamera(pose.position, pose.target, true);
}

function setDynamics(patch: Partial<M5DynamicState>): void {
  const wasDynamic =
    dynamics.shutterAuto ||
    dynamics.movingBox ||
    dynamics.alcoveLightOrbit ||
    dynamics.specularRibbonSweep;
  if (patch.shutterAuto !== undefined) dynamics.shutterAuto = Boolean(patch.shutterAuto);
  if (patch.movingBox !== undefined) dynamics.movingBox = Boolean(patch.movingBox);
  if (patch.alcoveLightOrbit !== undefined) dynamics.alcoveLightOrbit = Boolean(patch.alcoveLightOrbit);
  if (patch.specularRibbonSweep !== undefined) dynamics.specularRibbonSweep = Boolean(patch.specularRibbonSweep);
  const anyDynamic =
    dynamics.shutterAuto ||
    dynamics.movingBox ||
    dynamics.alcoveLightOrbit ||
    dynamics.specularRibbonSweep;
  if (!anyDynamic) {
    motionSeconds = 0;
  } else if (!wasDynamic && motionSeconds === 0) {
    // Advance first dynamic tick immediately so dynamic-t1 `m0` differs from `pre` without waiting for step(1, dt).
    motionSeconds = 1 / 60;
  }
  updateDynamic(motionSeconds, dynamics);
}

function resize(): void {
  if (!renderer || disposed) return;
  const width = Math.max(320, window.innerWidth);
  const height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function stepOneFrame(dt: number): void {
  if (!renderer || disposed) return;
  const anyDynamic =
    dynamics.shutterAuto ||
    dynamics.movingBox ||
    dynamics.alcoveLightOrbit ||
    dynamics.specularRibbonSweep;
  if (dt > 0 && anyDynamic) {
    motionSeconds += dt;
    updateDynamic(motionSeconds, dynamics);
  } else if (dt > 0 && scene.weather.enabled && !paused) {
    scene.weather.update(dt);
  }
  controls.update(dt);
  camera.update();
  renderer.render(scene, camera, dt);
}

function loop(now: number): void {
  rafId = requestAnimationFrame(loop);
  if (disposed || !renderer || !ready) return;
  const dt = Math.min(Math.max((now - lastTime) / 1000, 0), 0.1);
  lastTime = now;
  if (!paused) stepOneFrame(dt);
}

function report() {
  const r = renderer as unknown as {
    frame_count?: number;
    resolutionEvidence?: () => unknown;
    globalIlluminationCost?: (s: typeof scene) => unknown;
  };
  return {
    ready,
    paused,
    disposed,
    failure,
    frame: r?.frame_count ?? 0,
    view: currentView,
    preset: getPreset(),
    meshCount,
    core8Limits,
    giEnabled,
    weather: scene.weather.snapshot(),
    fog: scene.volumetrics.snapshot(),
    sunDirection: getSunDir(),
    dynamics: { ...dynamics },
    motionSeconds,
    gi: r?.globalIlluminationCost?.(scene) ?? null,
    resolution: r?.resolutionEvidence?.() ?? null,
    gpuErrors: [...gpuErrors]
  };
}

function fail(error: unknown): void {
  failure = error instanceof Error ? error.message : String(error);
  loader.fail(error);
  phaseEl.textContent = failure;
  console.error(error);
}

async function release(): Promise<void> {
  if (disposed) return;
  disposed = true;
  ready = false;
  cancelAnimationFrame(rafId);
  hud?.dispose();
  hud = undefined;
  renderer?.destroy();
  renderer = undefined;
  phaseEl.textContent = "Released";
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!navigator.gpu || !context) throw new Error("当前浏览器不支持 WebGPU");
  renderer = new Renderer({
    quality: profile,
    requiredLimits: { maxStorageBuffersPerShaderStage: core8Limits ? 8 : 16 },
    enableVsm: vsmEnabled,
    enablePhysicalEnvironment: skyEnabled,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: aoEnabled },
    screenSpaceReflections: { ...SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS, enabled: ssrEnabled },
    globalIllumination: globalIlluminationSettings({ enabled: giEnabled, profile }),
    autoExposure,
    fixedExposure,
    renderScale
  });
  await loader.initialize(renderer, {
    context,
    ...(core8Limits ? { requiredLimits: { maxStorageBuffersPerShaderStage: 8 } } : {})
  });
  renderer.device.addEventListener("uncapturederror", (event) => {
    gpuErrors.push(event.error.message);
    fail(event.error);
  });
  if (vsmEnabled) {
    renderer.setVsmSettings({ ...VSM_DEMO_PRESET, depthBiasTexels: 2.5, angularBiasTexels: 0.35, dirtyPageBudget: 256 });
  }
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  if (!autoExposure) renderer.setFixedExposure(fixedExposure);
  resize();
  setView(initialView, true);
  if (initialPreset) {
    setLightPreset(initialPreset);
    applyQueryEnvironmentOverrides();
  }
  await loader.prepare(renderer, scene);
  setView(initialView, false);
  hud = mountRangeHud({
    badge: "M5 靶场",
    title: "大气、云雾、天气与折射焦散",
    caseId: "pg-range-weather-glass",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: fixedExposure,
    builtins: { fog: true, clouds: true },
    views: (Object.keys(M5_VIEWS) as M5ViewId[]).map((id, i) => ({ id, label: M5_VIEWS[id].label, shortcut: String(i + 1) })),
    getCurrentView: () => currentView,
    onSelectView: (id) => {
      setView(id as M5ViewId, true);
      renderer?.invalidateTemporalHistory();
    },
    presets: [
      { id: "optical-bench", label: "光学台折射+焦散" },
      { id: "optical-dispersion-beer", label: "高色散 Beer 透射" },
      { id: "interior-optical", label: "室内屏外折射 (无雾)" },
      { id: "interior-fog", label: "室内折射 + 单段雾" },
      { id: "rain-eave", label: "屋檐暴雨 + 水洼清漆" },
      { id: "dry-eave", label: "屋檐晴干对照" },
      { id: "snow-eave", label: "屋檐积雪覆盖" },
      { id: "froxel-shafts", label: "云隙 Froxel 丁达尔" },
      { id: "storm-cycle-start", label: "24h 雷暴闪电循环" },
      { id: "zero-tax-off", label: "全关 Zero-Tax 基准" }
    ],
    getCurrentPreset: () => getPreset(),
    onSelectPreset: (id) => {
      setLightPreset(id);
      renderer?.invalidateTemporalHistory();
    },
    isDynamicsActive: () =>
      dynamics.shutterAuto || dynamics.movingBox || dynamics.alcoveLightOrbit || dynamics.specularRibbonSweep,
    onToggleDynamics: (next) =>
      setDynamics({ shutterAuto: next, movingBox: next, alcoveLightOrbit: next, specularRibbonSweep: next }),
    isPaused: () => paused,
    onTogglePause: (next) => { paused = next; },
    onStepFrame: () => stepOneFrame(1 / 60),
    extraCommands: [
      { label: "运行 M5 物理不变量七大门禁 (G1–G7)", command: "node tools/diagnostics/m5-physical-gates.mjs" },
      { label: "运行 4-Seed T1_JUDGE 焦散真值对账", command: "node tools/diagnostics/compare-renderers.mjs --case pg-range-weather-glass --reference --seed-count 4" }
    ]
  });
  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation hook (`tools/diagnostics/browser/adapters.mjs` -> `range-weather-glass`).
Object.assign(window, {
  weatherGlassLab: {
    report,
    scene,
    getRenderer: () => renderer,
    setView: (id: M5ViewId) => setView(id, false),
    setCamera,
    setLightPreset: (preset: string) => {
      setLightPreset(preset);
      applyQueryEnvironmentOverrides();
      renderer?.invalidateTemporalHistory();
    },
    setSun: (elevationDeg: number, azimuthDeg: number, intensity?: number) => {
      setSun(elevationDeg, azimuthDeg, intensity);
      renderer?.invalidateTemporalHistory();
    },
    setDynamics,
    views: M5_VIEWS,
    bounds,
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused weatherGlassLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener("pointerdown", () => { controls.enabled = true; canvas.focus(); }, { capture: true });
window.addEventListener("resize", resize);
window.addEventListener("keydown", (event) => {
  const viewKeys: readonly M5ViewId[] = [
    "glass-caustics-optical",
    "glass-thin-nested-interior",
    "weather-eave-puddle",
    "fog-crepuscular-indoor",
    "glass-fog-corridor-start",
    "glass-fog-corridor-end"
  ];
  const k = Number(event.key);
  if (Number.isInteger(k) && k >= 1 && k <= viewKeys.length && !event.repeat) {
    setView(viewKeys[k - 1]!, true);
  }
  if (event.code === "KeyP" && !event.repeat) paused = !paused;
  if (event.code === "KeyM" && !event.repeat) {
    setDynamics({ shutterAuto: !dynamics.shutterAuto });
  }
});

start().catch(fail);
