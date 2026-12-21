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
  createM6TemporalTsrScene,
  M6_VIEWS,
  type M6DynamicState,
  type M6ViewId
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
const skyEnabled = flag("sky", true);
const core8Limits = flag("core8", false);
const renderScale = Math.max(0.5, Math.min(1.0, Number(query.get("renderScale") ?? 1.0)));
const initialView = (
  query.get("view") && query.get("view")! in M6_VIEWS ? query.get("view") : "m6-sweep-start"
) as M6ViewId;
const initialPreset = query.get("preset");

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const {
  scene,
  textures,
  meshCount,
  bounds,
  getSunDir,
  getPreset,
  setSun,
  setLightPreset,
  updateDynamic
} = createM6TemporalTsrScene();

// Expose all procedural textures 1:1 to Cycles T1 exporter (`tools/diagnostics/oracles/t1-cycles/index.mjs`).
(globalThis as { __EENGINE_T1_TEXTURE_SOURCES__?: Map<string, unknown> }).__EENGINE_T1_TEXTURE_SOURCES__ = new Map(
  Object.values(textures).map((t) => [t.label, t])
);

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
let currentView: M6ViewId = initialView;
let hud: RangeHudHandle | undefined;
let lastTime = performance.now();
let rafId = 0;
let motionSeconds = 0;
const gpuErrors: string[] = [];
const dynamics: M6DynamicState = {
  shutterAuto: false,
  movingBox: false,
  alcoveLightOrbit: false
};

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

function setView(id: M6ViewId, applyPreset = true): void {
  currentView = id;
  const pose = M6_VIEWS[id];
  if (applyPreset) {
    setLightPreset(pose.defaultPreset);
  }
  setCamera(pose.position, pose.target, true);
  hud?.sync();
}

function setDynamics(patch: Partial<M6DynamicState>): void {
  if (typeof patch.shutterAuto === "boolean") dynamics.shutterAuto = patch.shutterAuto;
  if (typeof patch.movingBox === "boolean") dynamics.movingBox = patch.movingBox;
  if (typeof patch.alcoveLightOrbit === "boolean") dynamics.alcoveLightOrbit = patch.alcoveLightOrbit;
  updateDynamic(motionSeconds, dynamics);
  hud?.sync();
}

function resize(): void {
  if (!renderer) return;
  const w = Math.max(1, Math.floor(canvas.clientWidth || window.innerWidth));
  const h = Math.max(1, Math.floor(canvas.clientHeight || window.innerHeight));
  canvas.width = w;
  canvas.height = h;
  camera.aspect = w / h;
  camera.update();
  renderer.resize(w, h);
}

function stepOneFrame(dt: number): void {
  if (!renderer || disposed) return;
  if (dt > 0) {
    motionSeconds += dt;
    updateDynamic(motionSeconds, dynamics);
  }
  controls.update(dt);
  camera.update();
  renderer.render(scene, camera, dt);
}

function loop(now: number): void {
  if (disposed) return;
  const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
  lastTime = now;
  if (ready && !paused) {
    stepOneFrame(dt);
  }
  rafId = requestAnimationFrame(loop);
}

function report() {
  const audit = renderer?.inspectAuditProducts();
  return {
    ready,
    failure,
    gpuErrors: [...gpuErrors],
    frame: audit?.frameIndex ?? 0,
    view: currentView,
    preset: getPreset(),
    renderScale: audit ? +(audit.internalWidth / Math.max(1, audit.outputWidth)).toFixed(3) : renderScale,
    meshCount,
    sunDirection: getSunDir(),
    dynamics: { ...dynamics }
  };
}

function fail(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  failure = msg;
  phaseEl.textContent = `Error: ${msg}`;
  console.error("[range-temporal-tsr]", err);
}

function release(): void {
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
  }
  await loader.prepare(renderer, scene);
  setView(initialView, false);
  hud = mountRangeHud({
    badge: "M6 靶场",
    title: "统一时域超分、光学视差与独立透明",
    caseId: "pg-range-temporal-tsr",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: fixedExposure,
    builtins: { fog: false, clouds: true },
    views: (Object.keys(M6_VIEWS) as M6ViewId[]).map((id, i) => ({
      id,
      label: M6_VIEWS[id].label,
      shortcut: i < 9 ? String(i + 1) : undefined
    })),
    getCurrentView: () => currentView,
    onSelectView: (id) => {
      setView(id as M6ViewId, true);
      renderer?.invalidateTemporalHistory();
    },
    presets: [
      { id: "daylight-sweep", label: "晴朗四分区扫镜" },
      { id: "optical-rain", label: "光学视差 + Post-TSR 雨丝" },
      { id: "lighting-flash", label: "Z5 零 MV 动态光照突变" },
      { id: "zero-tax-off", label: "无玻璃无透明 Zero-Tax 基准" }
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
      { label: "L1 T0 解析信号场门禁", command: "npm run gpu-oracle -- m6-temporal-l1-signal-field" },
      { label: "L2 0.67x 四分区视频对标", command: "node tools/diagnostics/video-parity.mjs --case pg-range-temporal-tsr --render-scale 0.67" }
    ]
  });
  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation hook (`tools/diagnostics/browser/adapters.mjs` -> `range-temporal-tsr`).
Object.assign(window, {
  temporalTsrLab: {
    report,
    scene,
    getRenderer: () => renderer,
    setView: (id: M6ViewId) => setView(id, false),
    setCamera,
    setLightPreset: (preset: string) => {
      setLightPreset(preset);
      renderer?.invalidateTemporalHistory();
    },
    setSun: (elevationDeg: number, azimuthDeg: number, intensity?: number) => {
      setSun(elevationDeg, azimuthDeg, intensity);
      renderer?.invalidateTemporalHistory();
    },
    setDynamics,
    views: M6_VIEWS,
    bounds,
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused temporalTsrLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener("pointerdown", () => { controls.enabled = true; canvas.focus(); }, { capture: true });
window.addEventListener("resize", resize);
window.addEventListener("keydown", (event) => {
  const viewKeys = Object.keys(M6_VIEWS) as M6ViewId[];
  const k = Number(event.key);
  if (Number.isInteger(k) && k >= 1 && k <= viewKeys.length && !event.repeat) {
    setView(viewKeys[k - 1]!, true);
  }
  if (event.code === "KeyP" && !event.repeat) paused = !paused;
  if (event.code === "KeyM" && !event.repeat) {
    const next = !(dynamics.movingBox || dynamics.shutterAuto || dynamics.alcoveLightOrbit);
    setDynamics({ movingBox: next, shutterAuto: next, alcoveLightOrbit: next });
  }
});

start().catch(fail);
