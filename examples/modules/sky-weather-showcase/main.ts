import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import {
  OrbitControls,
  PerspectiveCamera,
  Renderer
} from "../../../engine/src/index.ts";
import type { FroxelFogQuality } from "../../../engine/src/scene/Scene.ts";
import { createHighlandSanctuaryWorld } from "./scene.ts";
import {
  CAMERA_POSES,
  MOOD_PRESETS,
  type CameraPoseId,
  type MoodPresetId
} from "./presets.ts";
import "./style.css";

declare global {
  interface Window {
    skyWeatherShowcase?: {
      setMood: (id: MoodPresetId, switchCamera?: boolean) => void;
      setCamera: (id: CameraPoseId) => void;
      setCleanUi: (clean: boolean) => void;
      setQuality: (q: FroxelFogQuality) => void;
      report: () => {
        mood: MoodPresetId;
        camera: CameraPoseId;
        frames: number;
        fps: number;
        fogBytes: number;
        shaftsBytes: number;
        errors: readonly string[];
      };
      renderer: () => Renderer | undefined;
    };
  }
}

const el = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing showcase element #${id}`);
  return node as T;
};

const canvas = el<HTMLCanvasElement>("viewport");
const loadingEl = el("loading");
const phaseEl = el("phase");
const elapsedEl = el("elapsed");
const moodTitleEl = el("mood-title");
const moodSubtitleEl = el("mood-subtitle");
const hudFpsEl = el("hud-fps");
const hudFogVramEl = el("hud-fog-vram");
const hudShaftsVramEl = el("hud-shafts-vram");
const hudTierEl = el("hud-tier");
const drawerEl = el("drawer");
const moodDock = el("mood-dock");
const cameraDock = el("camera-dock");
const btnCycle = el<HTMLButtonElement>("btn-cycle");
const btnDrawer = el<HTMLButtonElement>("btn-drawer");
const btnCapture = el<HTMLButtonElement>("btn-capture");
const btnClean = el<HTMLButtonElement>("btn-clean");

const world = createHighlandSanctuaryWorld();
const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "procedural",
  scene: () => world.scene
});

const camera = new PerspectiveCamera({
  aspect: Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
  near: 0.4,
  far: 45000
});
const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 2.0;
orbit.maxDistance = 2400;
orbit.maxPolarAngle = Math.PI * 0.495;
orbit.stopListenToKeyEvents();

let renderer: Renderer | undefined;
let disposeDevTools: (() => void) | undefined;
let disposed = false;
let ready = false;
let cycling = false;
let currentMood: MoodPresetId = "dawn";
let currentCamera: CameraPoseId = "panorama";
let simTime = 0;
let lastFrameTime = performance.now();
let fpsWindowStart = performance.now();
let fpsWindowFrames = 0;
let measuredFps = 0;
const gpuErrors: string[] = [];

const startTime = performance.now();
const loadingTimer = setInterval(() => {
  elapsedEl.textContent = `${((performance.now() - startTime) / 1000).toFixed(1)} s`;
}, 200);

function syncRendererFromState(): void {
  if (!renderer) return;
  renderer.setFixedExposure(world.state.exposure);
  renderer.bloom_enabled = world.state.bloom;
}

function setCamera(id: CameraPoseId): void {
  const pose = CAMERA_POSES.find((p) => p.id === id) ?? CAMERA_POSES[0]!;
  currentCamera = pose.id;
  camera.fovDegrees = pose.fov;
  camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
  orbit.target.set(pose.target[0], pose.target[1], pose.target[2]);
  camera.lookAt({ x: pose.target[0], y: pose.target[1], z: pose.target[2] });
  camera.update();
  orbit.reset();
  renderer?.invalidateTemporalHistory();
  for (const btn of cameraDock.querySelectorAll("button")) {
    btn.classList.toggle("active", btn.dataset.camera === currentCamera);
  }
}

function syncControlsFromState(): void {
  const s = world.state;
  const setRange = (id: string, outId: string, val: number, fmt: (v: number) => string) => {
    (el<HTMLInputElement>(id)).value = String(val);
    el(outId).textContent = fmt(val);
  };
  setRange("sl-sun-el", "out-sun-el", s.sunElevationDeg, (v) => `${v.toFixed(1)}°`);
  setRange("sl-sun-az", "out-sun-az", s.sunAzimuthDeg, (v) => `${Math.round(v)}°`);
  setRange("sl-haze", "out-haze", s.hazeScale, (v) => `${v.toFixed(2)}×`);
  setRange("sl-ozone", "out-ozone", s.ozoneScale, (v) => `${v.toFixed(2)}×`);
  setRange("sl-moon", "out-moon", s.moonIntensity, (v) => v.toFixed(2));
  setRange("sl-stars", "out-stars", s.starIntensity, (v) => v.toFixed(2));
  setRange("sl-exposure", "out-exposure", s.exposure, (v) => v.toFixed(2));
  setRange("sl-vis", "out-vis", s.visibilityKm, (v) => `${v.toFixed(1)} km`);
  setRange("sl-valley", "out-valley", s.secondDensity, (v) => `${v.toFixed(1)}×`);
  setRange("sl-noise", "out-noise", s.noiseStrength, (v) => v.toFixed(2));
  setRange("sl-g", "out-g", s.phaseG, (v) => v.toFixed(2));
  setRange("sl-shafts", "out-shafts", s.lightShaftsIntensity, (v) => v.toFixed(2));
  setRange("sl-wind", "out-wind", s.windSpeed, (v) => `${v.toFixed(1)} m/s`);
  setRange("sl-lantern", "out-lantern", s.lanternIntensity, (v) => `${Math.round(v)}`);

  el<HTMLInputElement>("chk-fog").checked = s.fogEnabled;
  el<HTMLInputElement>("chk-froxel").checked = s.froxelEnabled;
  el<HTMLSelectElement>("sel-quality").value = s.froxelQuality;
  el<HTMLInputElement>("chk-fog-shadows").checked = s.fogShadows;
  el<HTMLInputElement>("chk-fog-local").checked = s.fogLocalLights && s.localVolumesEnabled;
  el<HTMLInputElement>("chk-shafts").checked = s.lightShaftsEnabled;
  hudTierEl.textContent = s.fogEnabled && s.froxelEnabled ? s.froxelQuality : s.fogEnabled ? "analytic" : "off";
}

function setMood(id: MoodPresetId, switchCamera = true): void {
  const preset = MOOD_PRESETS.find((m) => m.id === id) ?? MOOD_PRESETS[0]!;
  currentMood = preset.id;
  Object.assign(world.state, preset.patch);
  world.applyAll();
  syncRendererFromState();
  syncControlsFromState();
  moodTitleEl.textContent = preset.title;
  moodSubtitleEl.textContent = preset.subtitle;
  for (const btn of moodDock.querySelectorAll("button")) {
    btn.classList.toggle("active", btn.dataset.mood === currentMood);
  }
  if (switchCamera) {
    setCamera(preset.recommendedCamera);
  }
}

function bindControls(): void {
  for (const mood of MOOD_PRESETS) {
    const btn = document.createElement("button");
    btn.textContent = mood.title;
    btn.dataset.mood = mood.id;
    btn.addEventListener("click", () => setMood(mood.id, true));
    moodDock.append(btn);
  }

  for (const pose of CAMERA_POSES) {
    const btn = document.createElement("button");
    btn.textContent = pose.label;
    btn.dataset.camera = pose.id;
    btn.addEventListener("click", () => setCamera(pose.id));
    cameraDock.append(btn);
  }

  const bindRange = (id: string, outId: string, fmt: (v: number) => string, apply: (v: number) => void) => {
    const input = el<HTMLInputElement>(id);
    const out = el(outId);
    input.addEventListener("input", () => {
      const val = Number(input.value);
      out.textContent = fmt(val);
      apply(val);
      world.applyAll();
      syncRendererFromState();
    });
  };

  bindRange("sl-sun-el", "out-sun-el", (v) => `${v.toFixed(1)}°`, (v) => {
    world.state.sunElevationDeg = v;
  });
  bindRange("sl-sun-az", "out-sun-az", (v) => `${Math.round(v)}°`, (v) => {
    world.state.sunAzimuthDeg = v;
  });
  bindRange("sl-haze", "out-haze", (v) => `${v.toFixed(2)}×`, (v) => {
    world.state.hazeScale = v;
  });
  bindRange("sl-ozone", "out-ozone", (v) => `${v.toFixed(2)}×`, (v) => {
    world.state.ozoneScale = v;
  });
  bindRange("sl-moon", "out-moon", (v) => v.toFixed(2), (v) => {
    world.state.moonIntensity = v;
  });
  bindRange("sl-stars", "out-stars", (v) => v.toFixed(2), (v) => {
    world.state.starIntensity = v;
  });
  bindRange("sl-exposure", "out-exposure", (v) => v.toFixed(2), (v) => {
    world.state.exposure = v;
  });
  bindRange("sl-vis", "out-vis", (v) => `${v.toFixed(1)} km`, (v) => {
    world.state.visibilityKm = v;
  });
  bindRange("sl-valley", "out-valley", (v) => `${v.toFixed(1)}×`, (v) => {
    world.state.secondDensity = v;
  });
  bindRange("sl-noise", "out-noise", (v) => v.toFixed(2), (v) => {
    world.state.noiseStrength = v;
  });
  bindRange("sl-g", "out-g", (v) => v.toFixed(2), (v) => {
    world.state.phaseG = v;
  });
  bindRange("sl-shafts", "out-shafts", (v) => v.toFixed(2), (v) => {
    world.state.lightShaftsIntensity = v;
  });
  bindRange("sl-wind", "out-wind", (v) => `${v.toFixed(1)} m/s`, (v) => {
    world.state.windSpeed = v;
  });
  bindRange("sl-lantern", "out-lantern", (v) => `${Math.round(v)}`, (v) => {
    world.state.lanternIntensity = v;
  });

  el<HTMLInputElement>("chk-fog").addEventListener("change", (ev) => {
    world.state.fogEnabled = (ev.target as HTMLInputElement).checked;
    world.applyAll();
    syncControlsFromState();
  });
  el<HTMLInputElement>("chk-froxel").addEventListener("change", (ev) => {
    world.state.froxelEnabled = (ev.target as HTMLInputElement).checked;
    world.applyAll();
    syncControlsFromState();
  });
  el<HTMLSelectElement>("sel-quality").addEventListener("change", (ev) => {
    world.state.froxelQuality = (ev.target as HTMLSelectElement).value as FroxelFogQuality;
    world.applyAll();
    syncControlsFromState();
  });
  el<HTMLInputElement>("chk-fog-shadows").addEventListener("change", (ev) => {
    world.state.fogShadows = (ev.target as HTMLInputElement).checked;
    world.applyAll();
  });
  el<HTMLInputElement>("chk-fog-local").addEventListener("change", (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    world.state.fogLocalLights = on;
    world.state.localVolumesEnabled = on;
    world.applyAll();
  });
  el<HTMLInputElement>("chk-shafts").addEventListener("change", (ev) => {
    world.state.lightShaftsEnabled = (ev.target as HTMLInputElement).checked;
    world.applyAll();
  });

  btnCycle.addEventListener("click", () => {
    cycling = !cycling;
    btnCycle.setAttribute("aria-pressed", String(cycling));
  });
  btnDrawer.addEventListener("click", () => {
    const open = drawerEl.classList.toggle("hidden");
    btnDrawer.setAttribute("aria-expanded", String(!open));
  });
  btnClean.addEventListener("click", () => {
    document.body.classList.toggle("clean-ui");
  });
  btnCapture.addEventListener("click", () => {
    const a = document.createElement("a");
    a.download = `highland-sanctuary-${currentMood}-${currentCamera}.png`;
    a.href = canvas.toDataURL("image/png");
    a.click();
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLSelectElement) return;
    if (ev.key === "h" || ev.key === "H") {
      document.body.classList.toggle("clean-ui");
    } else if (ev.key >= "1" && ev.key <= "6") {
      const idx = Number(ev.key) - 1;
      const pose = CAMERA_POSES[idx];
      if (pose) setCamera(pose.id);
    }
  });
}

function resize(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(320, Math.round(window.innerWidth * dpr));
  const h = Math.max(180, Math.round(window.innerHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    camera.aspect = w / h;
    camera.update();
    renderer?.resize(w, h);
  }
}

function currentVram(): { fogBytes: number; shaftsBytes: number } {
  const vs = renderer ? [...(renderer as unknown as { viewStates: Map<unknown, { fog?: { allocatedFroxelBytes?: number }; lightShafts?: { allocatedBytes?: number } }> }).viewStates.values()][0] : undefined;
  return {
    fogBytes: vs?.fog?.allocatedFroxelBytes ?? 0,
    shaftsBytes: vs?.lightShafts?.allocatedBytes ?? 0
  };
}

function tick(now: number): void {
  if (disposed) return;
  const dt = Math.min(0.1, Math.max(0.001, (now - lastFrameTime) / 1000));
  lastFrameTime = now;
  simTime += dt;

  if (cycling) {
    world.state.sunAzimuthDeg = (world.state.sunAzimuthDeg + dt * 5.0) % 360;
    world.state.sunElevationDeg = Math.sin(simTime * 0.12) * 32 + 12;
    const nightWeight = Math.max(0, Math.min(1, (-world.state.sunElevationDeg + 2) / 12));
    world.state.moonIntensity = nightWeight * 0.16;
    world.state.starIntensity = nightWeight * 1.3;
    world.state.lanternIntensity = 4 + nightWeight * 20;
    world.state.exposure = 12.0 + nightWeight * 12.0;
    world.applyAll();
    syncRendererFromState();
    syncControlsFromState();
  }

  world.updateDynamic(simTime);
  orbit.update(dt);
  camera.update();

  if (ready && renderer) {
    renderer.render(world.scene, camera);
    fpsWindowFrames++;
    const span = now - fpsWindowStart;
    if (span >= 400) {
      measuredFps = Math.round((fpsWindowFrames * 1000) / span);
      fpsWindowStart = now;
      fpsWindowFrames = 0;
      const { fogBytes, shaftsBytes } = currentVram();
      hudFpsEl.textContent = String(measuredFps);
      hudFogVramEl.textContent = `${(fogBytes / (1024 * 1024)).toFixed(2)} MiB`;
      hudShaftsVramEl.textContent = `${(shaftsBytes / (1024 * 1024)).toFixed(2)} MiB`;
    }
  }

  requestAnimationFrame(tick);
}

async function boot(): Promise<void> {
  bindControls();
  const params = new URLSearchParams(window.location.search);
  const initialMood = (params.get("preset") as MoodPresetId | null) ?? "dawn";
  const initialCam = params.get("camera") as CameraPoseId | null;
  if (params.get("clean") === "1") {
    document.body.classList.add("clean-ui");
  }
  setMood(initialMood, !initialCam);
  if (initialCam) {
    setCamera(initialCam);
  }

  phaseEl.textContent = "正在加载图像编码内核与 WebGPU 设备…";
  const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
    exampleImageKernels()
  );

  renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    imageTextureKernels,
    autoExposure: false,
    fixedExposure: world.state.exposure,
    ambientOcclusion: { enabled: true, mode: "fast", strength: 0.85 },
    screenSpaceReflections: { enabled: true, strength: 0.7, maxRoughness: 0.48 },
    globalIllumination: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  const context = canvas.getContext("webgpu");
  if (!context) {
    throw new Error("当前浏览器不支持 WebGPU");
  }
  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (ev) => {
    gpuErrors.push(ev.error.message);
  });
  renderer.bloom_enabled = world.state.bloom;
  renderer.fsr3_enabled = false;
  resize();
  window.addEventListener("resize", resize);

  if (params.get("devtools") !== "0") {
    disposeDevTools = await mountDemoDevTools(renderer);
  }

  phaseEl.textContent = "正在准备场景几何与材质…";
  await loader.prepare(renderer, world.scene);

  ready = true;
  clearInterval(loadingTimer);
  loadingEl.classList.add("complete");

  window.skyWeatherShowcase = {
    setMood,
    setCamera,
    setCleanUi: (clean: boolean) => document.body.classList.toggle("clean-ui", clean),
    setQuality: (q: FroxelFogQuality) => {
      world.state.froxelQuality = q;
      world.applyAll();
      syncControlsFromState();
    },
    report: () => {
      const { fogBytes, shaftsBytes } = currentVram();
      return {
        mood: currentMood,
        camera: currentCamera,
        frames: renderer?.frame_count ?? 0,
        fps: measuredFps,
        fogBytes,
        shaftsBytes,
        errors: [...gpuErrors]
      };
    },
    renderer: () => renderer
  };

  lastFrameTime = performance.now();
  requestAnimationFrame(tick);
}

boot().catch((err) => {
  clearInterval(loadingTimer);
  loader.fail(err);
  phaseEl.textContent = `初始化失败: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});

window.addEventListener("pagehide", () => {
  disposed = true;
  clearInterval(loadingTimer);
  disposeDevTools?.();
  renderer?.destroy();
});
