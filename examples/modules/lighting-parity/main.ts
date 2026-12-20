import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountRangeHud, type RangeHudHandle } from "../../shared/range-hud.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import { FirstPersonControls, PerspectiveCamera, Renderer } from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { createLightingParityScene, PARITY_VIEWS, type ParityViewId } from "./scene.ts";

const query = new URLSearchParams(location.search);
const initialPaused = query.has("paused");
const fixedExposure = Math.max(0.1, Math.min(64, Number(query.get("fixedExposure") ?? 3.2)));
const autoExposure = (query.get("exposure") ?? "fixed") === "auto";
const profile = query.get("profile") === "performance" ? "performance" : "quality";
const flag = (key: string, fallback: boolean): boolean => {
  const raw = query.get(key);
  return raw === null ? fallback : raw !== "0" && raw.toLowerCase() !== "false";
};
// Bisection switches (same names as gi-lab): ?gi=0 ?vsm=0 ?ao=0 ?ssr=0 ?sky=0 (sky=0: no physical environment).
const giEnabled = flag("gi", true), vsmEnabled = flag("vsm", true), aoEnabled = flag("ao", true), ssrEnabled = flag("ssr", true), skyEnabled = flag("sky", true);
const initialView = (query.get("view") && query.get("view")! in PARITY_VIEWS ? query.get("view") : "hall") as ParityViewId;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const { scene, meshCount, bounds, sunDir, textures } = createLightingParityScene();
// T1 export: Renderer.prepare re-encodes these runtime textures; keep the raw sources reachable by label so the
// Cycles exporter reads the exact authored texels (tools/diagnostics/oracles/t1-cycles/index.mjs).
(globalThis as { __EENGINE_T1_TEXTURE_SOURCES__?: Map<string, unknown> }).__EENGINE_T1_TEXTURE_SOURCES__ = new Map(
  Object.values(textures).map((t) => [t.label, t])
);
const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });

const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 200;
camera.fovDegrees = 55;
const controls = new FirstPersonControls(camera, canvas);
controls.movementSpeed = 3.0;
controls.lookSpeed = 0.16;
controls.dampingFactor = 1;

let renderer: Renderer | undefined;
let ready = false;
let paused = initialPaused;
let disposed = false;
let failure: string | null = null;
let currentView: ParityViewId = initialView;
let hud: RangeHudHandle | undefined;
let lastTime = performance.now();
let rafId = 0;
const gpuErrors: string[] = [];

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  controls.stop();
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  controls.setOrientation();
  camera.update();
  if (cut) renderer?.invalidateTemporalHistory();
}

function setView(id: ParityViewId): void {
  const pose = PARITY_VIEWS[id];
  if (!pose) return;
  currentView = id;
  setCamera(pose.position, pose.target, true);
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
  return {
    ready,
    paused,
    disposed,
    failure,
    frame: renderer?.frame_count ?? 0,
    view: currentView,
    meshCount,
    sunDirection: sunDir,
    gi: renderer?.globalIlluminationEvidence(scene) ?? null,
    resolution: renderer?.resolutionEvidence() ?? null,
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
  if (vsmEnabled) renderer.setVsmSettings({ ...VSM_DEMO_PRESET, depthBiasTexels: 2.5, angularBiasTexels: 0.35, dirtyPageBudget: 256 });
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  if (!autoExposure) renderer.setFixedExposure(fixedExposure);
  resize();
  await loader.prepare(renderer, scene);
  setView(initialView);
  hud = mountRangeHud({
    badge: "T1 对标",
    title: "Lighting Parity · Cycles 观感对标厅",
    caseId: "pg-lighting-parity",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: fixedExposure,
    views: (Object.keys(PARITY_VIEWS) as ParityViewId[]).map((id, i) => ({
      id,
      label: PARITY_VIEWS[id].label,
      shortcut: String(i + 1)
    })),
    getCurrentView: () => currentView,
    onSelectView: (id) => setView(id as ParityViewId),
    isPaused: () => paused,
    onTogglePause: (next) => { paused = next; },
    onStepFrame: () => stepOneFrame(1 / 60)
  });
  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation hook (same contract as giLab; tools/diagnostics/browser/adapters.mjs).
Object.assign(window, {
  parityLab: {
    report,
    setView,
    setCamera,
    views: PARITY_VIEWS,
    bounds,
    setDynamics: () => {},
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused parityLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener("pointerdown", () => { controls.enabled = true; canvas.focus(); }, { capture: true });
window.addEventListener("resize", resize);
window.addEventListener("keydown", (event) => {
  const ids = Object.keys(PARITY_VIEWS) as ParityViewId[];
  const k = Number(event.key);
  if (Number.isInteger(k) && k >= 1 && k <= ids.length && !event.repeat) setView(ids[k - 1]!);
  if (event.code === "KeyP" && !event.repeat) paused = !paused;
});
window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });

void start().catch(fail);
