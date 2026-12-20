import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountRangeHud, type RangeHudHandle } from "../../shared/range-hud.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  type ScreenSpaceReflectionResolution
} from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import {
  createM1M4ShowcaseScene,
  SHOWCASE_VIEWS,
  type ShowcaseDynamicState,
  type ShowcaseViewId
} from "./scene.ts";

const query = new URLSearchParams(location.search);
const initialPaused = query.has("paused");
const fixedExposure = Math.max(0.1, Math.min(64, Number(query.get("fixedExposure") ?? 1.1)));
const autoExposure = (query.get("exposure") ?? "fixed") === "auto";
const profile = query.get("profile") === "quality" ? "quality" : "performance";
const flag = (key: string, fallback: boolean): boolean => {
  const raw = query.get(key);
  return raw === null ? fallback : raw !== "0" && raw.toLowerCase() !== "false";
};
const giEnabled = flag("gi", true);
const vsmEnabled = flag("vsm", true);
const aoEnabled = flag("ao", true);
const aoMode = (query.get("aoMode") ?? AO_DEMO_PRESET.mode) as typeof AO_DEMO_PRESET.mode;
const ssrEnabled = flag("ssr", true);
const skyEnabled = flag("sky", true);
const renderScale = Math.max(0.5, Math.min(1.0, Number(query.get("renderScale") ?? 1.0)));
const reflResParam = query.get("reflRes") as ScreenSpaceReflectionResolution | null;
const initialView = (
  query.get("view") && query.get("view")! in SHOWCASE_VIEWS ? query.get("view") : "atrium-overview"
) as ShowcaseViewId;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const {
  scene,
  textures,
  meshCount,
  lightCount,
  bounds,
  getSunDir,
  getPreset,
  setSun,
  setLampPower,
  setLightPreset,
  updateDynamic
} = createM1M4ShowcaseScene();

// Expose all procedural textures 1:1 to Cycles T1 exporter (`tools/diagnostics/oracles/t1-cycles/index.mjs`).
(globalThis as { __EENGINE_T1_TEXTURE_SOURCES__?: Map<string, unknown> }).__EENGINE_T1_TEXTURE_SOURCES__ = new Map(
  textures.map((t) => [t.label, t])
);

const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });

const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 250;
camera.fovDegrees = 52;
const controls = new FirstPersonControls(camera, canvas);
controls.movementSpeed = 4.5;
controls.lookSpeed = 0.16;
controls.dampingFactor = 1;

let renderer: Renderer | undefined;
let ready = false;
let paused = initialPaused;
let disposed = false;
let failure: string | null = null;
let currentView: ShowcaseViewId = initialView;
let hud: RangeHudHandle | undefined;
let lastTime = performance.now();
let rafId = 0;
let motionSeconds = 0;
let lampOn = true;
const gpuErrors: string[] = [];
const dynamics: ShowcaseDynamicState = {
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
  if (cut) renderer?.invalidateTemporalHistory();
}

function setView(id: ShowcaseViewId, applyPreset = false): void {
  const pose = SHOWCASE_VIEWS[id];
  if (!pose) return;
  currentView = id;
  if (applyPreset) setLightPreset(pose.defaultPreset);
  setCamera(pose.position, pose.target, true);
}

function setDynamics(patch: Partial<ShowcaseDynamicState>): void {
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
    globalIlluminationCost?: (s: typeof scene) => unknown;
    screenSpaceReflectionsSettings?: unknown;
    ambientOcclusionSettings?: unknown;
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
    lightCount,
    sunDirection: getSunDir(),
    dynamics: { ...dynamics },
    motionSeconds,
    sssr: r?.screenSpaceReflectionsSettings ?? null,
    gi: r?.globalIlluminationCost?.(scene) ?? null,
    ao: r?.ambientOcclusionSettings ?? null,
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
  const ssrSettings = {
    ...SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
    enabled: ssrEnabled,
    ...(reflResParam ? { reflectionResolution: reflResParam } : {})
  };
  renderer = new Renderer({
    quality: profile,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: vsmEnabled,
    enablePhysicalEnvironment: skyEnabled,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: aoEnabled, mode: aoMode },
    screenSpaceReflections: ssrSettings,
    globalIllumination: globalIlluminationSettings({ enabled: giEnabled, profile }),
    autoExposure,
    fixedExposure,
    renderScale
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
    badge: "M1–M4 联调",
    title: "阳光画廊与动力学雕塑综合靶场",
    caseId: "pg-range-m1-m4-showcase",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: fixedExposure,
    views: (Object.keys(SHOWCASE_VIEWS) as ShowcaseViewId[]).map((id) => ({ id, label: SHOWCASE_VIEWS[id].label })),
    getCurrentView: () => currentView,
    onSelectView: (id) => setView(id as ShowcaseViewId, true),
    presets: [
      { id: "golden-gallery", label: "黄金斜阳 + 18 局部光" },
      { id: "dusk-megalights", label: "暮色室内 18 局部光" }
    ],
    getCurrentPreset: () => getPreset(),
    onSelectPreset: (id) => {
      setLightPreset(id);
      renderer?.invalidateTemporalHistory();
    },
    extraToggles: [
      {
        id: "lamp",
        label: "画廊重点灯 (L)",
        read: () => lampOn,
        write: (on) => {
          lampOn = on;
          setLampPower(on ? 18 : 0);
          renderer?.invalidateTemporalHistory();
        }
      }
    ],
    isDynamicsActive: () =>
      dynamics.shutterAuto || dynamics.movingBox || dynamics.alcoveLightOrbit || dynamics.specularRibbonSweep,
    onToggleDynamics: (next) =>
      setDynamics({ shutterAuto: next, movingBox: next, alcoveLightOrbit: next, specularRibbonSweep: next }),
    isPaused: () => paused,
    onTogglePause: (next) => { paused = next; },
    onStepFrame: () => stepOneFrame(1 / 60)
  });
  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation hook (`tools/diagnostics/browser/adapters.mjs` -> `range-m1-m4-showcase`).
Object.assign(window, {
  m1m4ShowcaseLab: {
    report,
    setView: (id: ShowcaseViewId) => setView(id, false),
    setCamera,
    setLightPreset: (preset: string) => {
      setLightPreset(preset);
      renderer?.invalidateTemporalHistory();
    },
    setSun: (elevationDeg: number, azimuthDeg: number) => {
      setSun(elevationDeg, azimuthDeg);
      renderer?.invalidateTemporalHistory();
    },
    setLampPower: (power: number) => {
      lampOn = power > 0;
      setLampPower(power);
    },
    setDynamics,
    views: SHOWCASE_VIEWS,
    bounds,
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused m1m4ShowcaseLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener("pointerdown", () => { controls.enabled = true; canvas.focus(); }, { capture: true });
window.addEventListener("resize", resize);
window.addEventListener("keydown", (event) => {
  const viewKeys: readonly ShowcaseViewId[] = [
    "atrium-overview",
    "alcove-gi-mirror",
    "openpbr-kinetic-closeup",
    "gallery-corridor"
  ];
  const k = Number(event.key);
  if (Number.isInteger(k) && k >= 1 && k <= viewKeys.length && !event.repeat) {
    setView(viewKeys[k - 1]!, false);
  }
  if (event.code === "KeyP" && !event.repeat) paused = !paused;
  if (event.code === "KeyM" && !event.repeat) {
    const next = !(dynamics.shutterAuto || dynamics.movingBox || dynamics.alcoveLightOrbit || dynamics.specularRibbonSweep);
    setDynamics({ shutterAuto: next, movingBox: next, alcoveLightOrbit: next, specularRibbonSweep: next });
  }
  if (event.code === "KeyL" && !event.repeat) {
    lampOn = !lampOn;
    setLampPower(lampOn ? 18 : 0);
  }
});
window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });

void start().catch(fail);
