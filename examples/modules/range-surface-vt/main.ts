import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountRangeHud, type RangeHudHandle } from "../../shared/range-hud.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import { FirstPersonControls, PerspectiveCamera, Renderer, type Scene } from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import {
  createM1SurfaceVtScene,
  M1_VIEWS,
  type M1DynamicState,
  type M1ViewId
} from "./scene.ts";

const query = new URLSearchParams(location.search);
const initialPaused = query.has("paused");
const fixedExposure = Math.max(0.1, Math.min(64, Number(query.get("fixedExposure") ?? 1.8)));
const autoExposure = (query.get("exposure") ?? "fixed") === "auto";
const profile = query.get("profile") === "performance" ? "performance" : "quality";
const flag = (key: string, fallback: boolean): boolean => {
  const raw = query.get(key);
  return raw === null ? fallback : raw !== "0" && raw.toLowerCase() !== "false";
};
const giEnabled = flag("gi", true);
const vsmEnabled = flag("vsm", true);
const aoEnabled = flag("ao", true);
const ssrEnabled = flag("ssr", true);
const skyEnabled = flag("sky", true);
const initialView = (query.get("view") && query.get("view")! in M1_VIEWS ? query.get("view") : "openpbr") as M1ViewId;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const {
  scene,
  meshCount,
  foliageMeshCount,
  foliageOmm,
  wallMaterialCount,
  bounds,
  textures,
  getSunDir,
  setSun,
  setLightPreset,
  toggleMaterialWall,
  updateDynamic
} = createM1SurfaceVtScene();

// Expose all procedural textures 1:1 to Cycles T1 exporter (`tools/diagnostics/oracles/t1-cycles/index.mjs`).
(globalThis as { __EENGINE_T1_TEXTURE_SOURCES__?: Map<string, unknown> }).__EENGINE_T1_TEXTURE_SOURCES__ = new Map(
  Object.values(textures).map((t) => [t.label, t])
);
const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });

const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 350;
camera.fovDegrees = 50;
const controls = new FirstPersonControls(camera, canvas);
controls.movementSpeed = 4.2;
controls.lookSpeed = 0.16;
controls.dampingFactor = 1;

let renderer: Renderer | undefined;
let ready = false;
let paused = initialPaused;
let disposed = false;
let failure: string | null = null;
let currentView: M1ViewId = initialView;
let currentPreset = query.get("preset") ?? (initialView === "furnace" && query.get("ecp") !== "1" ? "furnace" : "physical");
let hud: RangeHudHandle | undefined;
let lastTime = performance.now();
let rafId = 0;
let motionSeconds = 0;
const gpuErrors: string[] = [];
const dynamics: M1DynamicState = {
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

function setView(id: M1ViewId): void {
  const pose = M1_VIEWS[id];
  if (!pose) return;
  currentView = id;
  setCamera(pose.position, pose.target, true);
}

function setDynamics(patch: Partial<M1DynamicState>): void {
  if (patch.shutterAuto !== undefined) dynamics.shutterAuto = Boolean(patch.shutterAuto);
  if (patch.movingBox !== undefined) dynamics.movingBox = Boolean(patch.movingBox);
  if (patch.alcoveLightOrbit !== undefined) dynamics.alcoveLightOrbit = Boolean(patch.alcoveLightOrbit);
  if (patch.specularRibbonSweep !== undefined) dynamics.specularRibbonSweep = Boolean(patch.specularRibbonSweep);
  if (!dynamics.movingBox && !dynamics.alcoveLightOrbit) {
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
  if (dt > 0 && (dynamics.movingBox || dynamics.alcoveLightOrbit)) {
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
    _graphics?: { vram_governor?: { evidence(): unknown } };
    globalIlluminationEvidence?: (s: Scene) => unknown;
    resolutionEvidence?: () => unknown;
    vsmEvidence?: (s: Scene) => unknown;
  };
  return {
    ready,
    paused,
    disposed,
    failure,
    frame: r?.frame_count ?? 0,
    view: currentView,
    meshCount,
    foliageMeshCount,
    wallMaterialCount,
    foliageOmm: {
      triangleCount: foliageOmm.triangleCount,
      mixedBlockCount: foliageOmm.mixedBlockCount,
      theoreticalSkipRate: foliageOmm.theoreticalSkipRate
    },
    sunDirection: getSunDir(),
    dynamics: { ...dynamics },
    motionSeconds,
    vramGovernor: r?._graphics?.vram_governor?.evidence() ?? null,
    gi: r?.globalIlluminationEvidence?.(scene) ?? null,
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
  setView(initialView);
  if (query.get("ecp") !== "1") {
    setLightPreset(currentPreset);
  }
  hud = mountRangeHud({
    badge: "M1 靶场",
    title: "表面着色与虚拟纹理",
    caseId: "pg-range-surface-vt",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: fixedExposure,
    views: (Object.keys(M1_VIEWS) as M1ViewId[]).map((id, i) => ({ id, label: M1_VIEWS[id].label, shortcut: String(i + 1) })),
    getCurrentView: () => currentView,
    onSelectView: (id) => {
      const vid = id as M1ViewId;
      setView(vid);
      const targetPreset = vid === "furnace" ? "furnace" : "physical";
      currentPreset = targetPreset;
      setLightPreset(targetPreset);
      renderer?.invalidateTemporalHistory();
    },
    presets: [
      { id: "physical", label: "物理天空 + 太阳" },
      { id: "authored", label: "手写环境光" },
      { id: "furnace", label: "T3 16球白炉 (L=1)" }
    ],
    getCurrentPreset: () => currentPreset,
    onSelectPreset: (id) => {
      currentPreset = id;
      setLightPreset(id);
      renderer?.invalidateTemporalHistory();
    },
    isDynamicsActive: () => dynamics.movingBox || dynamics.alcoveLightOrbit,
    onToggleDynamics: (next) => setDynamics({ movingBox: next, alcoveLightOrbit: next }),
    isPaused: () => paused,
    onTogglePause: (next) => { paused = next; },
    onStepFrame: () => stepOneFrame(1 / 60),
    extraActions: [
      {
        label: "翻转 64 材质墙粗糙度",
        run: () => {
          toggleMaterialWall();
          renderer?.invalidateTemporalHistory();
        }
      }
    ]
  });
  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation hook (`tools/diagnostics/browser/adapters.mjs` -> `range-surface-vt`).
Object.assign(window, {
  surfaceVtLab: {
    report,
    setView,
    setCamera,
    setLightPreset: (preset: string) => {
      setLightPreset(preset);
      renderer?.invalidateTemporalHistory();
    },
    setSun: (elevationDeg: number, azimuthDeg: number) => {
      setSun(elevationDeg, azimuthDeg);
      renderer?.invalidateTemporalHistory();
    },
    setDynamics,
    toggleMaterialWall,
    views: M1_VIEWS,
    bounds,
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused surfaceVtLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener("pointerdown", () => { controls.enabled = true; canvas.focus(); }, { capture: true });
window.addEventListener("resize", resize);
window.addEventListener("keydown", (event) => {
  const ids = Object.keys(M1_VIEWS) as M1ViewId[];
  const k = Number(event.key);
  if (Number.isInteger(k) && k >= 1 && k <= ids.length && !event.repeat) setView(ids[k - 1]!);
  if (event.code === "KeyP" && !event.repeat) paused = !paused;
  if (event.code === "KeyM" && !event.repeat) {
    const next = !(dynamics.movingBox || dynamics.alcoveLightOrbit);
    setDynamics({ movingBox: next, alcoveLightOrbit: next });
    toggleMaterialWall();
  }
});
window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });

void start().catch(fail);
