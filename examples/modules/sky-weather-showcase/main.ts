import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  type CloudQuality
} from "../../../engine/src/index.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { PANEL } from "./panel.ts";
import { CAMERA_POSES, MOOD_PRESETS, type CameraPoseId, type MoodPresetId } from "./presets.ts";
import { createHighlandSanctuaryWorld } from "./scene.ts";

interface ShowcaseHandle {
  setMood: (id: MoodPresetId) => void;
  setCamera: (id: CameraPoseId, instant?: boolean) => void;
  setFogActive: (active: boolean) => void;
  setCloudsActive: (active: boolean) => void;
  setCloudQuality: (quality: CloudQuality) => void;
  setCinemaMode: (on: boolean) => void;
  setDayCycle: (on: boolean) => void;
  getTelemetry: () => {
    fps: number;
    fogBytes: number;
    fogMiB: number;
    shaftsBytes: number;
    shaftsMiB: number;
    cloudBytes: number;
    cloudMiB: number;
    cloudWorldBytes: number;
    cloudViewBytes: number;
    cloudBakeMs: number;
    quality: string;
    cloudQuality: CloudQuality;
    mood: MoodPresetId;
    camera: CameraPoseId;
    fogEnabled: boolean;
    cloudsEnabled: boolean;
    lightShaftsEnabled: boolean;
    gpuErrors: number;
  };
  waitFrames: (count?: number) => Promise<void>;
}

declare global {
  interface Window {
    skyWeatherShowcase?: ShowcaseHandle;
  }
}

async function main(): Promise<void> {
  const canvas = document.getElementById("viewport") as HTMLCanvasElement;
  const ui = new ExampleControls(PANEL);
  const world = createHighlandSanctuaryWorld();
  const { scene, state, applyAll, updateDynamic } = world;

  const loader = new ExampleLoadingScreen({
    name: document.title,
    mode: "procedural",
    scene: () => scene
  });

  const camera = new PerspectiveCamera({
    aspect: Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
    near: 0.3,
    far: 25000
  });
  camera.fovDegrees = 52;

  const orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.08;
  orbit.minDistance = 2.0;
  orbit.maxDistance = 1200;
  // Allow looking upward from terrace level into the sky & clouds (polarAngle > PI/2 when camera.y < target.y)
  orbit.maxPolarAngle = Math.PI * 0.92;
  orbit.stopListenToKeyEvents();

  let renderer: Renderer | undefined;
  let disposeDevTools: (() => void) | undefined;
  let ready = false;
  let disposed = false;

  let activeMood: MoodPresetId = "dawn";
  let activeCamera: CameraPoseId = "pergola";
  let dayCycle = false;
  let renderedFrames = 0;
  let gpuErrorCount = 0;
  let smoothedFps = 60;
  let lastFrameMs = performance.now();
  let syncingUi = false;
  const frameWaiters: Array<{ target: number; resolve: () => void }> = [];

  function applyCameraPose(id: CameraPoseId): void {
    const pose = CAMERA_POSES.find((p) => p.id === id);
    if (!pose) return;
    activeCamera = id;
    camera.fovDegrees = pose.fov;
    camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
    orbit.target.set(pose.target[0], pose.target[1], pose.target[2]);
    camera.update();
    orbit.update();
    if (!syncingUi) {
      syncingUi = true;
      ui.edit("camera", id);
      syncingUi = false;
    }
  }

  function applyRendererSettings(): void {
    if (!renderer) return;
    renderer.setFixedExposure(state.exposure);
    renderer.bloom_enabled = state.bloom;
  }

  function syncUiFromState(): void {
    syncingUi = true;
    ui.edit("mood", activeMood);
    ui.edit("camera", activeCamera);
    ui.edit("dayCycle", dayCycle);
    ui.edit("sunElevationDeg", state.sunElevationDeg);
    ui.edit("sunAzimuthDeg", state.sunAzimuthDeg);
    ui.edit("hazeScale", state.hazeScale);
    ui.edit("exposure", state.exposure);
    ui.edit("cloudsEnabled", state.cloudsEnabled);
    ui.edit("cloudQuality", state.cloudQuality);
    ui.edit("cloudCoverage", state.cloudCoverage);
    ui.edit("cloudType", state.cloudType);
    ui.edit("cirrusCoverage", state.cirrusCoverage);
    ui.edit("cloudBaseAltitude", state.cloudBaseAltitude);
    ui.edit("fogEnabled", state.fogEnabled);
    ui.edit("froxelEnabled", state.froxelEnabled);
    ui.edit("visibilityKm", state.visibilityKm);
    ui.edit("lightShaftsEnabled", state.lightShaftsEnabled);
    ui.edit("windSpeed", state.windSpeed);
    syncingUi = false;
  }

  function applyMood(id: MoodPresetId, moveCamera = true): void {
    const preset = MOOD_PRESETS.find((m) => m.id === id);
    if (!preset) return;
    activeMood = id;
    Object.assign(state, preset.patch);
    applyAll();
    applyRendererSettings();
    if (moveCamera) applyCameraPose(preset.recommendedCamera);
    syncUiFromState();
  }

  function readVramTelemetry(): {
    fogBytes: number;
    shaftsBytes: number;
    cloudWorldBytes: number;
    cloudViewBytes: number;
    cloudBytes: number;
    cloudBakeMs: number;
    quality: string;
  } {
    const internal = renderer as unknown as {
      viewStates?: Map<
        unknown,
        {
          fog?: { allocatedFroxelBytes?: number; evidence?: { quality?: string | null } };
          lightShafts?: { allocatedBytes?: number };
          clouds?: { allocatedBytes?: number };
        }
      >;
      worldStates?: Map<
        unknown,
        {
          physical?: {
            clouds?: {
              evidence?: { bytes?: number; bakeMs?: number };
            };
          };
        }
      >;
    };
    const viewState = internal?.viewStates?.values().next().value;
    const worldState = internal?.worldStates?.values().next().value;
    const fogBytes = viewState?.fog?.allocatedFroxelBytes ?? 0;
    const shaftsBytes = viewState?.lightShafts?.allocatedBytes ?? 0;
    const cloudViewBytes = viewState?.clouds?.allocatedBytes ?? 0;
    const cloudWorldBytes = worldState?.physical?.clouds?.evidence?.bytes ?? 0;
    const cloudBakeMs = worldState?.physical?.clouds?.evidence?.bakeMs ?? 0;
    const quality = viewState?.fog?.evidence?.quality ?? (state.fogEnabled ? "analytic" : "off");
    return {
      fogBytes,
      shaftsBytes,
      cloudWorldBytes,
      cloudViewBytes,
      cloudBytes: cloudWorldBytes + cloudViewBytes,
      cloudBakeMs,
      quality
    };
  }

  function readTelemetry() {
    const {
      fogBytes,
      shaftsBytes,
      cloudWorldBytes,
      cloudViewBytes,
      cloudBytes,
      cloudBakeMs,
      quality
    } = readVramTelemetry();
    return {
      fps: Math.round(smoothedFps),
      fogBytes,
      fogMiB: Number((fogBytes / (1024 * 1024)).toFixed(2)),
      shaftsBytes,
      shaftsMiB: Number((shaftsBytes / (1024 * 1024)).toFixed(2)),
      cloudBytes,
      cloudMiB: Number((cloudBytes / (1024 * 1024)).toFixed(2)),
      cloudWorldBytes,
      cloudViewBytes,
      cloudBakeMs: Number(cloudBakeMs.toFixed(2)),
      quality,
      cloudQuality: state.cloudQuality,
      mood: activeMood,
      camera: activeCamera,
      fogEnabled: state.fogEnabled,
      cloudsEnabled: state.cloudsEnabled,
      lightShaftsEnabled: state.lightShaftsEnabled,
      gpuErrors: gpuErrorCount
    };
  }

  // Bind reference debug panel controls
  ui.onChange("mood", () => {
    if (syncingUi) return;
    dayCycle = false;
    applyMood(ui.value("mood") as MoodPresetId, true);
  });
  ui.onChange("camera", () => {
    if (syncingUi) return;
    applyCameraPose(ui.value("camera") as CameraPoseId);
  });
  ui.onChange("dayCycle", () => {
    if (syncingUi) return;
    dayCycle = ui.flag("dayCycle");
  });

  const bindNumber = (key: keyof typeof state & string, updateRenderer = false) => {
    ui.onChange(key, () => {
      if (syncingUi) return;
      (state as unknown as Record<string, unknown>)[key] = ui.number(key);
      applyAll();
      if (updateRenderer) applyRendererSettings();
    });
  };
  const bindBool = (key: keyof typeof state & string) => {
    ui.onChange(key, () => {
      if (syncingUi) return;
      (state as unknown as Record<string, unknown>)[key] = ui.flag(key);
      applyAll();
    });
  };

  bindNumber("sunElevationDeg");
  bindNumber("sunAzimuthDeg");
  bindNumber("hazeScale");
  bindNumber("exposure", true);
  bindBool("cloudsEnabled");
  ui.onChange("cloudQuality", () => {
    if (syncingUi) return;
    state.cloudQuality = ui.value("cloudQuality") as CloudQuality;
    applyAll();
  });
  bindNumber("cloudCoverage");
  bindNumber("cloudType");
  bindNumber("cirrusCoverage");
  bindNumber("cloudBaseAltitude");
  bindBool("fogEnabled");
  bindBool("froxelEnabled");
  bindNumber("visibilityKm");
  bindBool("lightShaftsEnabled");
  bindNumber("windSpeed");

  ui.onAction("disableAllWeather", () => {
    state.cloudsEnabled = false;
    state.fogEnabled = false;
    state.lightShaftsEnabled = false;
    applyAll();
    syncUiFromState();
  });

  ui.onAction("exportScreenshot", () => {
    const link = document.createElement("a");
    link.download = `eengine-sky-${activeMood}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  });

  ui.metric("fps", "FPS", () => `${readTelemetry().fps}`);
  ui.metric("clouds-vram", "Clouds VRAM", () => `${readTelemetry().cloudMiB.toFixed(2)} MiB`);
  ui.metric("froxel-vram", "Froxel VRAM", () => `${readTelemetry().fogMiB.toFixed(2)} MiB`);
  ui.metric("shafts-vram", "Shafts VRAM", () => `${readTelemetry().shaftsMiB.toFixed(2)} MiB`);

  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    const pose = CAMERA_POSES.find((p) => p.key === e.key);
    if (pose) applyCameraPose(pose.id);
  });

  function resize(): void {
    const w = Math.max(1, Math.round(window.innerWidth));
    const h = Math.max(1, Math.round(window.innerHeight));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      camera.aspect = w / h;
      camera.update();
    }
    renderer?.resize(w, h);
  }
  window.addEventListener("resize", resize);

  window.skyWeatherShowcase = {
    setMood: (id) => {
      dayCycle = false;
      applyMood(id, true);
    },
    setCamera: (id) => applyCameraPose(id),
    setFogActive: (active) => {
      state.fogEnabled = active;
      state.lightShaftsEnabled = active && activeMood === "dawn";
      applyAll();
      syncUiFromState();
    },
    setCloudsActive: (active) => {
      state.cloudsEnabled = active;
      applyAll();
      syncUiFromState();
    },
    setCloudQuality: (quality) => {
      state.cloudQuality = quality;
      applyAll();
      syncUiFromState();
    },
    setCinemaMode: (on) => {
      const rootEl = document.querySelector<HTMLElement>(".example-debug-panel");
      if (rootEl) rootEl.style.display = on ? "none" : "";
    },
    setDayCycle: (on) => {
      dayCycle = on;
      syncUiFromState();
    },
    getTelemetry: readTelemetry,
    waitFrames: (count = 20) =>
      new Promise<void>((resolve) => {
        const base = renderer?.frame_count ?? renderedFrames;
        frameWaiters.push({ target: base + Math.max(1, count), resolve });
      })
  };

  const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
    exampleImageKernels()
  );

  renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    imageTextureKernels,
    autoExposure: false,
    fixedExposure: state.exposure,
    ambientOcclusion: { enabled: true, mode: "fast", strength: 0.85 },
    screenSpaceReflections: { enabled: true, strength: 0.72, maxRoughness: 0.45 },
    globalIllumination: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  const context = canvas.getContext("webgpu");
  if (!context) {
    throw new Error("当前浏览器不支持 WebGPU");
  }

  try {
    await loader.initialize(renderer, { context });
    renderer.device.addEventListener("uncapturederror", () => {
      gpuErrorCount++;
    });
    renderer.bloom_enabled = state.bloom;
    renderer.fsr3_enabled = false;
    resize();

    const params = new URLSearchParams(window.location.search);
    if (params.get("devtools") !== "0") {
      disposeDevTools = await mountDemoDevTools(renderer);
      ui.panel.onDispose(disposeDevTools);
    }

    applyMood("dawn", true);
    await loader.prepare(renderer, scene);
    ready = true;
  } catch (err) {
    loader.fail(err);
    throw err;
  }

  let simTime = 0;
  const loop = (now: number): void => {
    if (disposed) return;
    requestAnimationFrame(loop);
    if (!ready || !renderer) return;

    const dt = Math.min(Math.max((now - lastFrameMs) * 0.001, 0.001), 0.1);
    lastFrameMs = now;
    smoothedFps = smoothedFps * 0.9 + (1 / dt) * 0.1;
    simTime += dt;

    if (dayCycle) {
      const phase = (simTime * 0.05) % 1.0;
      const elev = Math.sin(phase * Math.PI * 2.0) * 42.0 - 4.0;
      state.sunElevationDeg = Number(elev.toFixed(1));
      state.sunAzimuthDeg = Number(((110 + phase * 180) % 360).toFixed(1));
      const nightFactor = Math.max(0, Math.min(1, (-elev - 2) / 10));
      state.moonIntensity = Number((nightFactor * 0.55).toFixed(2));
      state.starIntensity = Number((nightFactor * 2.2).toFixed(2));
      state.exposure = Number((1.8 + nightFactor * 3.0).toFixed(2));
      state.lanternIntensity = Number((nightFactor * 14.0).toFixed(1));
      applyAll();
      applyRendererSettings();
    }

    updateDynamic(simTime);
    orbit.update();

    try {
      renderer.render(scene, camera, dt);
      renderedFrames++;
    } catch {
      gpuErrorCount++;
    }

    const submitted = renderer.frame_count ?? renderedFrames;
    for (let i = frameWaiters.length - 1; i >= 0; i--) {
      if (submitted >= frameWaiters[i]!.target) {
        frameWaiters[i]!.resolve();
        frameWaiters.splice(i, 1);
      }
    }
  };
  requestAnimationFrame(loop);

  window.addEventListener("beforeunload", () => {
    disposed = true;
    ui.dispose();
    disposeDevTools?.();
    renderer?.destroy();
    scene.dispose();
  });
}

void main();
