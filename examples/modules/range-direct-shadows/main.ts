import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountRangeHud, type RangeHudHandle } from "../../shared/range-hud.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import { FirstPersonControls, PerspectiveCamera, Renderer, type Scene } from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import {
  createM2DirectShadowsScene,
  M2_VIEWS,
  type M2DynamicState,
  type M2ViewId
} from "./scene.ts";

const query = new URLSearchParams(location.search);
const initialPaused = query.has("paused");
const fixedExposure = Math.max(0.1, Math.min(64, Number(query.get("fixedExposure") ?? 1.6)));
const autoExposure = (query.get("exposure") ?? "fixed") === "auto";
const profile = query.get("profile") === "performance" ? "performance" : "quality";
const flag = (key: string, fallback: boolean): boolean => {
  const raw = query.get(key);
  return raw === null ? fallback : raw !== "0" && raw.toLowerCase() !== "false";
};
const giEnabled = flag("gi", false);
const vsmEnabled = flag("vsm", true);
const aoEnabled = flag("ao", false);
const ssrEnabled = flag("ssr", false);
const fogEnabled = flag("fog", false);
const skyEnabled = flag("sky", true);
const initialView = (query.get("view") && query.get("view")! in M2_VIEWS ? query.get("view") : "sun-contact") as M2ViewId;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const {
  scene,
  meshCount,
  glassPanelsMeta,
  bounds,
  getSunDir,
  getPreset,
  setSun,
  setLightPreset,
  updateDynamic
} = createM2DirectShadowsScene();

if (fogEnabled) {
  scene.volumetrics.configureHeight({ enabled: true, froxelEnabled: true, shadows: true });
}

const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });

const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 250;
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
let currentView: M2ViewId = initialView;
let hud: RangeHudHandle | undefined;
let lastTime = performance.now();
let rafId = 0;
let motionSeconds = 0;
const gpuErrors: string[] = [];
const dynamics: M2DynamicState = {
  shutterAuto: false,
  movingBox: false,
  alcoveLightOrbit: false,
  specularRibbonSweep: false
};

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  controls.stop();
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  controls.setOrientation();
  camera.update();
  if (cut) {
    renderer?.invalidateTemporalHistory();
  }
}

function setView(id: M2ViewId, applyPreset = false): void {
  const pose = M2_VIEWS[id];
  if (!pose) {
    return;
  }
  currentView = id;
  if (applyPreset) {
    setLightPreset(pose.defaultPreset);
  }
  setCamera(pose.position, pose.target, true);
}

function setDynamics(patch: Partial<M2DynamicState>): void {
  if (patch.shutterAuto !== undefined) dynamics.shutterAuto = Boolean(patch.shutterAuto);
  if (patch.movingBox !== undefined) dynamics.movingBox = Boolean(patch.movingBox);
  if (patch.alcoveLightOrbit !== undefined) dynamics.alcoveLightOrbit = Boolean(patch.alcoveLightOrbit);
  if (patch.specularRibbonSweep !== undefined) dynamics.specularRibbonSweep = Boolean(patch.specularRibbonSweep);
  if (!dynamics.shutterAuto && !dynamics.movingBox && !dynamics.alcoveLightOrbit && !dynamics.specularRibbonSweep) {
    motionSeconds = 0;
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
    vsmDiagnostics?: () => unknown;
    vsmSettings?: { lightSize?: number; filterMode?: string };
    _defaultViewState?: { sharedShadowVolume?: { allocatedBytes: number; currentView: unknown } };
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
    glassPanelsMeta,
    sunDirection: getSunDir(),
    dynamics: { ...dynamics },
    motionSeconds,
    fogEnabled: scene.volumetrics.enabled,
    sharedShadowVolumeBytes: r?._defaultViewState?.sharedShadowVolume?.allocatedBytes ?? 0,
    sharedShadowVolumeActive: r?._defaultViewState?.sharedShadowVolume?.currentView !== null,
    vsm: r?.vsmDiagnostics?.() ?? null,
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
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: vsmEnabled,
    enablePhysicalEnvironment: skyEnabled,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: aoEnabled },
    screenSpaceReflections: { ...SSSR_KITCHEN_PRESET, enabled: ssrEnabled },
    globalIllumination: globalIlluminationSettings({ enabled: giEnabled, profile }),
    autoExposure,
    fixedExposure,
    renderScale: 1
  });
  await loader.initialize(renderer, { context });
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
  await loader.prepare(renderer, scene);
  setView(initialView, true);
  if (query.get("preset") && query.get("ecp") !== "1") {
    setLightPreset(query.get("preset")!);
  }
  hud = mountRangeHud({
    badge: "M2 靶场",
    title: "直接光照与阴影",
    caseId: "pg-range-direct-shadows",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: fixedExposure,
    builtins: { fog: true },
    views: (Object.keys(M2_VIEWS) as M2ViewId[]).map((id, i) => ({ id, label: M2_VIEWS[id].label, shortcut: String(i + 1) })),
    getCurrentView: () => currentView,
    onSelectView: (id) => setView(id as M2ViewId, true),
    presets: [
      { id: "sun-only", label: "纯太阳接触影" },
      { id: "area-lights", label: "MegaLights 面光" },
      { id: "local-vsm-8", label: "8灯 LocalVSM 面缝" },
      { id: "stress-64", label: "64灯重叠压测" },
      { id: "dynamic-all", label: "全动态综合" },
      { id: "white-local-soft", label: "白板 Local 软影" },
      { id: "white-mega-soft", label: "白板 Mega 软影" },
      { id: "white-sun-slanted", label: "白板斜切太阳" }
    ],
    getCurrentPreset: () => getPreset(),
    onSelectPreset: (id) => {
      setLightPreset(id);
      renderer?.invalidateTemporalHistory();
    },
    isDynamicsActive: () => dynamics.shutterAuto || dynamics.movingBox || dynamics.alcoveLightOrbit,
    onToggleDynamics: (next) => setDynamics({ shutterAuto: next, movingBox: next, alcoveLightOrbit: next }),
    isPaused: () => paused,
    onTogglePause: (next) => { paused = next; },
    onStepFrame: () => stepOneFrame(1 / 60),
    extraCommands: [
      { label: "60 FPS 动态软影对账 (M2f)", command: "node tools/diagnostics/dynamic-t1.mjs --scenario direct-shadows-local-soft" }
    ]
  });
  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation hook (`tools/diagnostics/browser/adapters.mjs` -> `range-direct-shadows`).
Object.assign(window, {
  directShadowsLab: {
    report,
    setView: (id: M2ViewId) => setView(id, false),
    setCamera,
    setLightPreset: (preset: string) => {
      setLightPreset(preset);
      renderer?.invalidateTemporalHistory();
    },
    setSun: (elevationDeg: number, azimuthDeg: number) => {
      setSun(elevationDeg, azimuthDeg);
      renderer?.invalidateTemporalHistory();
    },
    setSunLightSize: (lightSize: number) => {
      if (renderer) {
        renderer.setVsmSettings({ ...renderer.vsmSettings, lightSize });
        renderer.invalidateTemporalHistory();
      }
    },
    setFogEnabled: (enabled: boolean) => {
      scene.volumetrics.configureHeight({ enabled, froxelEnabled: enabled, shadows: enabled });
      renderer?.invalidateTemporalHistory();
    },
    setDynamics,
    views: M2_VIEWS,
    bounds,
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused directShadowsLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener("pointerdown", () => { controls.enabled = true; canvas.focus(); }, { capture: true });
window.addEventListener("resize", resize);
window.addEventListener("keydown", (event) => {
  const ids = Object.keys(M2_VIEWS) as M2ViewId[];
  const k = Number(event.key);
  if (Number.isInteger(k) && k >= 1 && k <= ids.length && !event.repeat) {
    setView(ids[k - 1]!, true);
  }
  if (event.code === "KeyP" && !event.repeat) paused = !paused;
  if (event.code === "KeyM" && !event.repeat) {
    const next = !(dynamics.shutterAuto || dynamics.movingBox || dynamics.alcoveLightOrbit);
    setDynamics({ shutterAuto: next, movingBox: next, alcoveLightOrbit: next });
  }
});
window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });

void start().catch(fail);
