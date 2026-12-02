import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  WEATHER_PRESETS,
  type CloudQuality,
  type WeatherPresetId
} from "../../../engine/src/index.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { PANEL } from "./panel.ts";
import {
  CAMERA_POSES,
  LEGACY_MOOD_MAP,
  SHOWCASE_PRESETS,
  type CameraPoseId
} from "./presets.ts";
import { createHighlandSanctuaryWorld } from "./scene.ts";

interface ShowcaseHandle {
  setPreset: (id: WeatherPresetId, syncTime?: boolean) => void;
  transitionTo: (id: WeatherPresetId, durationSeconds?: number) => void;
  setTimeOfDay: (hours: number) => void;
  setMood: (id: string) => void;
  setCamera: (id: CameraPoseId, instant?: boolean) => void;
  setFogActive: (active: boolean) => void;
  setCloudsActive: (active: boolean) => void;
  setCloudQuality: (quality: CloudQuality) => void;
  disableAllWeather: () => void;
  setCinemaMode: (on: boolean) => void;
  setDayCycle: (on: boolean) => void;
  resetExposure: () => void;
  getExposureDiagnostics: () => Promise<{
    adaptedExposure: number;
    adaptedLuminance: number;
    meteredLuminance: number;
    autoExposure: boolean;
  }>;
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
    preset: WeatherPresetId;
    timeOfDay: number;
    sunElevationDeg: number;
    camera: CameraPoseId;
    fogEnabled: boolean;
    cloudsEnabled: boolean;
    lightShaftsEnabled: boolean;
    opticalRevision: number;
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
  const { scene, syncLocalEffects } = world;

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
  camera.fovDegrees = 54;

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

  let activeCamera: CameraPoseId = "pergola";
  let localMistEnabled = true;
  let dayCycle = false;
  let renderedFrames = 0;
  let gpuErrorCount = 0;
  let smoothedFps = 60;
  let lastFrameMs = performance.now();
  let syncingUi = false;
  const frameWaiters: Array<{ target: number; resolve: () => void }> = [];

  function applyCameraPose(id: CameraPoseId): void {
    const pose = CAMERA_POSES.find((p) => p.id === id);
    if (!pose) {
      return;
    }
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

  function syncUiFromWeather(): void {
    const snap = scene.weather.snapshot();
    const def = WEATHER_PRESETS[snap.preset];
    syncingUi = true;
    ui.edit("preset", snap.preset);
    ui.edit("camera", activeCamera);
    ui.edit("timeOfDay", Number(snap.astronomy.timeOfDay.toFixed(2)));
    ui.edit("dayCycle", dayCycle);
    ui.edit("cloudsEnabled", snap.controls.cloudsEnabled);
    ui.edit("cloudQuality", snap.controls.cloudQuality);
    ui.edit("cloudCoverage", snap.controls.cloudCoverage ?? def.clouds.coverage);
    ui.edit("cloudType", snap.controls.cloudType ?? def.clouds.cloudType);
    ui.edit("cirrusCoverage", snap.controls.cirrusCoverage ?? def.clouds.cirrusCoverage);
    ui.edit("hazeTurbidity", snap.controls.hazeTurbidity ?? def.atmosphere.hazeTurbidity);
    ui.edit("fogEnabled", snap.controls.fogEnabled);
    ui.edit("froxelEnabled", snap.controls.froxelEnabled);
    ui.edit("fogDensity", snap.controls.fogDensity ?? 1.0);
    ui.edit("lightShaftsEnabled", snap.controls.lightShaftsEnabled);
    ui.edit("windSpeed", snap.controls.windSpeed ?? def.wind.speedMetersPerSecond);
    syncingUi = false;
  }

  function applyShowcasePreset(presetId: WeatherPresetId, moveCamera = true, syncTime = true): void {
    const mapping = SHOWCASE_PRESETS.find((m) => m.preset === presetId);
    scene.weather.clearSliderOverrides();
    scene.weather.configure({
      cloudsEnabled: true,
      fogEnabled: true,
      froxelEnabled: true,
      lightShaftsEnabled: true
    });
    scene.weather.setPreset(presetId, { syncTimeOfDay: syncTime });
    if (syncTime && mapping) {
      scene.weather.setTimeOfDay(mapping.timeOfDay);
    }
    localMistEnabled = mapping?.localMist ?? false;
    syncLocalEffects(localMistEnabled);
    if (moveCamera && mapping) {
      applyCameraPose(mapping.recommendedCamera);
    }
    if (ready) {
      renderer?.resetExposure();
    }
    syncUiFromWeather();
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
    const snap = scene.weather.snapshot();
    const quality = viewState?.fog?.evidence?.quality ?? (snap.controls.fogEnabled ? "analytic" : "off");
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
    const vram = readVramTelemetry();
    const snap = scene.weather.snapshot();
    const envSnap = scene.physical_environment.snapshot();
    return {
      fps: Math.round(smoothedFps),
      fogBytes: vram.fogBytes,
      fogMiB: Number((vram.fogBytes / (1024 * 1024)).toFixed(2)),
      shaftsBytes: vram.shaftsBytes,
      shaftsMiB: Number((vram.shaftsBytes / (1024 * 1024)).toFixed(2)),
      cloudBytes: vram.cloudBytes,
      cloudMiB: Number((vram.cloudBytes / (1024 * 1024)).toFixed(2)),
      cloudWorldBytes: vram.cloudWorldBytes,
      cloudViewBytes: vram.cloudViewBytes,
      cloudBakeMs: Number(vram.cloudBakeMs.toFixed(2)),
      quality: vram.quality,
      cloudQuality: snap.controls.cloudQuality,
      preset: snap.preset,
      timeOfDay: Number(snap.astronomy.timeOfDay.toFixed(2)),
      sunElevationDeg: Number(snap.astronomy.sunElevationDeg.toFixed(2)),
      camera: activeCamera,
      fogEnabled: snap.controls.fogEnabled,
      cloudsEnabled: snap.controls.cloudsEnabled,
      lightShaftsEnabled: snap.controls.lightShaftsEnabled,
      opticalRevision: envSnap.opticalRevision ?? 0,
      gpuErrors: gpuErrorCount
    };
  }

  // Bind Scene.weather UI controls
  ui.onChange("preset", () => {
    if (syncingUi) {
      return;
    }
    dayCycle = false;
    scene.weather.configure({ timeSpeed: 0 });
    applyShowcasePreset(ui.value("preset") as WeatherPresetId, true, true);
  });
  ui.onChange("camera", () => {
    if (syncingUi) {
      return;
    }
    applyCameraPose(ui.value("camera") as CameraPoseId);
  });
  ui.onChange("timeOfDay", () => {
    if (syncingUi) {
      return;
    }
    scene.weather.setTimeOfDay(ui.number("timeOfDay"));
    syncLocalEffects(localMistEnabled);
  });
  ui.onChange("dayCycle", () => {
    if (syncingUi) {
      return;
    }
    dayCycle = ui.flag("dayCycle");
    // 1 real second = 24 minutes of simulation time when dayCycle is enabled
    scene.weather.configure({ timeSpeed: dayCycle ? 1440 : 0 });
  });

  const bindNum = (key: "cloudCoverage" | "cloudType" | "cirrusCoverage" | "hazeTurbidity" | "fogDensity" | "windSpeed") => {
    ui.onChange(key, () => {
      if (syncingUi) {
        return;
      }
      scene.weather.configure({ [key]: ui.number(key) });
    });
  };
  const bindBool = (key: "cloudsEnabled" | "fogEnabled" | "froxelEnabled" | "lightShaftsEnabled") => {
    ui.onChange(key, () => {
      if (syncingUi) {
        return;
      }
      scene.weather.configure({ [key]: ui.flag(key) });
      syncLocalEffects(localMistEnabled);
    });
  };

  bindBool("cloudsEnabled");
  ui.onChange("cloudQuality", () => {
    if (syncingUi) {
      return;
    }
    scene.weather.configure({ cloudQuality: ui.value("cloudQuality") as CloudQuality });
  });
  bindNum("cloudCoverage");
  bindNum("cloudType");
  bindNum("cirrusCoverage");
  bindNum("hazeTurbidity");
  bindBool("fogEnabled");
  bindBool("froxelEnabled");
  bindNum("fogDensity");
  bindBool("lightShaftsEnabled");
  bindNum("windSpeed");

  ui.onAction("disableAllWeather", () => {
    scene.weather.disableWeatherEffects();
    syncLocalEffects(false);
    syncUiFromWeather();
  });

  ui.onAction("exportScreenshot", () => {
    const link = document.createElement("a");
    link.download = `eengine-sky-${scene.weather.preset}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  });

  ui.metric("fps", "FPS", () => `${readTelemetry().fps}`);
  ui.metric("time", "Time", () => `${readTelemetry().timeOfDay.toFixed(2)}h`);
  ui.metric("clouds-vram", "Clouds VRAM", () => `${readTelemetry().cloudMiB.toFixed(2)} MiB`);
  ui.metric("froxel-vram", "Froxel VRAM", () => `${readTelemetry().fogMiB.toFixed(2)} MiB`);
  ui.metric("shafts-vram", "Shafts VRAM", () => `${readTelemetry().shaftsMiB.toFixed(2)} MiB`);

  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) {
      return;
    }
    const pose = CAMERA_POSES.find((p) => p.key === e.key);
    if (pose) {
      applyCameraPose(pose.id);
    }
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
    setPreset: (id, syncTime = true) => {
      dayCycle = false;
      scene.weather.configure({ timeSpeed: 0 });
      applyShowcasePreset(id, true, syncTime);
    },
    transitionTo: (id, durationSeconds = 3.0) => {
      scene.weather.transitionTo(id, durationSeconds);
      syncLocalEffects(localMistEnabled);
      syncUiFromWeather();
    },
    setTimeOfDay: (hours) => {
      scene.weather.setTimeOfDay(hours);
      syncLocalEffects(localMistEnabled);
      syncUiFromWeather();
    },
    setMood: (id) => {
      const mapped = LEGACY_MOOD_MAP[id] ?? (id as WeatherPresetId);
      dayCycle = false;
      scene.weather.configure({ timeSpeed: 0 });
      applyShowcasePreset(mapped, true, true);
    },
    setCamera: (id) => applyCameraPose(id),
    setFogActive: (active) => {
      scene.weather.configure({ fogEnabled: active, lightShaftsEnabled: active });
      syncLocalEffects(localMistEnabled && active);
      syncUiFromWeather();
    },
    setCloudsActive: (active) => {
      scene.weather.configure({ cloudsEnabled: active });
      syncUiFromWeather();
    },
    setCloudQuality: (quality) => {
      scene.weather.configure({ cloudQuality: quality });
      syncUiFromWeather();
    },
    disableAllWeather: () => {
      scene.weather.disableWeatherEffects();
      syncLocalEffects(false);
      syncUiFromWeather();
    },
    setCinemaMode: (on) => {
      const rootEl = document.querySelector<HTMLElement>(".example-debug-panel");
      if (rootEl) {
        rootEl.style.display = on ? "none" : "";
      }
    },
    setDayCycle: (on) => {
      dayCycle = on;
      scene.weather.configure({ timeSpeed: on ? 1440 : 0 });
      syncUiFromWeather();
    },
    resetExposure: () => {
      if (ready) {
      renderer?.resetExposure();
    }
    },
    getExposureDiagnostics: async () => {
      if (!renderer) {
        return { adaptedExposure: 1, adaptedLuminance: 0.18, meteredLuminance: 0.18, autoExposure: true };
      }
      const d = await renderer.readExposureDiagnostics();
      return {
        adaptedExposure: d.exposure,
        adaptedLuminance: d.adaptedLuminance,
        meteredLuminance: d.meteredLuminance,
        autoExposure: d.autoExposure
      };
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

  // W4: Enable real GpuRadiometryPass 24h auto-exposure with calibrated 4-point compensation curve!
  renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    imageTextureKernels,
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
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
    renderer.bloom_enabled = true;
    renderer.fsr3_enabled = false;
    resize();

    const params = new URLSearchParams(window.location.search);
    if (params.get("devtools") !== "0") {
      disposeDevTools = await mountDemoDevTools(renderer);
      ui.panel.onDispose(disposeDevTools);
    }

    applyShowcasePreset("goldenDusk", true, true);
    await loader.prepare(renderer, scene);
    ready = true;
  } catch (err) {
    loader.fail(err);
    throw err;
  }

  const loop = (now: number): void => {
    if (disposed) {
      return;
    }
    requestAnimationFrame(loop);
    if (!ready || !renderer) {
      return;
    }

    const dt = Math.min(Math.max((now - lastFrameMs) * 0.001, 0.001), 0.1);
    lastFrameMs = now;
    smoothedFps = smoothedFps * 0.9 + (1 / dt) * 0.1;

    scene.weather.update(dt);
    if (dayCycle) {
      syncLocalEffects(localMistEnabled);
    }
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
