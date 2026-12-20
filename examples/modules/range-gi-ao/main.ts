import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountRangeHud, type RangeHudHandle } from "../../shared/range-hud.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import { FirstPersonControls, PerspectiveCamera, Renderer } from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import {
  createM3GiAoScene,
  M3_VIEWS,
  type M3DynamicState,
  type M3ViewId
} from "./scene.ts";

const query = new URLSearchParams(location.search);
const initialPaused = query.has("paused");
const fixedExposure = Math.max(0.1, Math.min(64, Number(query.get("fixedExposure") ?? 1.6)));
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
const ssrEnabled = flag("ssr", false);
const fogEnabled = flag("fog", false);
const skyEnabled = flag("sky", true);
const initialView = (query.get("view") && query.get("view")! in M3_VIEWS ? query.get("view") : "cornell-slit") as M3ViewId;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const {
  scene,
  meshCount,
  furnaceSpheres,
  bounds,
  getSunDir,
  getPreset,
  setSun,
  setLampPower,
  setLightPreset,
  updateDynamic
} = createM3GiAoScene();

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
let currentView: M3ViewId = initialView;
let hud: RangeHudHandle | undefined;
let lastTime = performance.now();
let rafId = 0;
let motionSeconds = 0;
let lampOn = false;
const gpuErrors: string[] = [];
const dynamics: M3DynamicState = {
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

function setView(id: M3ViewId, applyPreset = false): void {
  const pose = M3_VIEWS[id];
  if (!pose) return;
  currentView = id;
  if (applyPreset) {
    setLightPreset(pose.defaultPreset);
  }
  setCamera(pose.position, pose.target, true);
}

function setDynamics(patch: Partial<M3DynamicState>): void {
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
    furnaceSpheres,
    sunDirection: getSunDir(),
    dynamics: { ...dynamics },
    motionSeconds,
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
  renderer = new Renderer({
    quality: profile,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: vsmEnabled,
    enablePhysicalEnvironment: skyEnabled,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: aoEnabled, mode: aoMode },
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
    badge: "M3 靶场",
    title: "近场 VBAO 与多跳 GI",
    caseId: "pg-range-gi-ao",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: fixedExposure,
    views: (Object.keys(M3_VIEWS) as M3ViewId[]).map((id, i) => ({ id, label: M3_VIEWS[id].label, shortcut: String(i + 1) })),
    getCurrentView: () => currentView,
    onSelectView: (id) => setView(id as M3ViewId, true),
    presets: [
      { id: "sun-gi", label: "阳光色溢 GI" },
      { id: "cornell-lamp", label: "Cornell 室内暖灯" },
      { id: "offscreen-sun", label: "屏外红墙强阳光" },
      { id: "furnace", label: "T3 封闭腔多跳白炉" },
      { id: "dynamic-gi", label: "动态推拉门+天窗" }
    ],
    getCurrentPreset: () => getPreset(),
    onSelectPreset: (id) => {
      setLightPreset(id);
      renderer?.invalidateTemporalHistory();
    },
    extraToggles: [
      {
        id: "lamp",
        label: "室内点光 (L)",
        read: () => lampOn,
        write: (on) => {
          lampOn = on;
          setLampPower(on ? 18 : 0);
          renderer?.invalidateTemporalHistory();
        }
      }
    ],
    isDynamicsActive: () => dynamics.shutterAuto || dynamics.movingBox || dynamics.alcoveLightOrbit,
    onToggleDynamics: (next) => setDynamics({ shutterAuto: next, movingBox: next, alcoveLightOrbit: next }),
    isPaused: () => paused,
    onTogglePause: (next) => { paused = next; },
    onStepFrame: () => stepOneFrame(1 / 60)
  });
  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation hook (`tools/diagnostics/browser/adapters.mjs` -> `range-gi-ao`).
Object.assign(window, {
  giAoLab: {
    report,
    setView: (id: M3ViewId) => setView(id, false),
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
    views: M3_VIEWS,
    bounds,
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused giAoLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener("pointerdown", () => { controls.enabled = true; canvas.focus(); }, { capture: true });
window.addEventListener("resize", resize);
window.addEventListener("keydown", (event) => {
  const ids = Object.keys(M3_VIEWS) as M3ViewId[];
  const k = Number(event.key);
  if (Number.isInteger(k) && k >= 1 && k <= ids.length && !event.repeat) {
    setView(ids[k - 1]!, true);
  }
  if (event.code === "KeyP" && !event.repeat) paused = !paused;
  if (event.code === "KeyM" && !event.repeat) {
    const next = !(dynamics.shutterAuto || dynamics.movingBox || dynamics.alcoveLightOrbit);
    setDynamics({ shutterAuto: next, movingBox: next, alcoveLightOrbit: next });
  }
  if (event.code === "KeyL" && !event.repeat) {
    lampOn = !lampOn;
    setLampPower(lampOn ? 18 : 0);
  }
});
window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });

void start().catch(fail);
