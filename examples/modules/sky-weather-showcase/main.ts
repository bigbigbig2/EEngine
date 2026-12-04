import {
  DEFAULT_LENS_FLARE_SETTINGS,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  type CloudQuality,
  type HeightFogSettings,
  type LensFlareSettings,
  type LightningEvent,
  type LightningTriggerOptions,
  type PrecipitationQuality,
  type PrecipitationType,
  type WeatherPhysicalOverrides,
  type WeatherPresetId
} from "../../../engine/src/index.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import type { GroundGridSpacingMeters } from "../../shared/mesa-scene.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import type { WeatherPanelController } from "../../shared/weather-controls.ts";
import { PANEL } from "./panel.ts";
import {
  CAMERA_POSES,
  LEGACY_CAMERA_MAP,
  LEGACY_MOOD_MAP,
  SHOWCASE_PRESETS,
  type CameraPoseId
} from "./presets.ts";
import { createWeatherShowcaseWorld } from "./scene.ts";

type ShowcaseLightShaftOverrides = NonNullable<WeatherPhysicalOverrides["lightShafts"]>;

interface ShowcaseHandle {
  setPreset: (id: WeatherPresetId, syncTime?: boolean) => void;
  transitionTo: (id: WeatherPresetId, durationSeconds?: number) => void;
  setTimeOfDay: (hours: number) => void;
  setMood: (id: string) => void;
  setCamera: (id: CameraPoseId | string, instant?: boolean) => void;
  setCameraPoseCustom: (
    position: readonly [number, number, number],
    target: readonly [number, number, number],
    fov?: number
  ) => void;
  setGroundGridSpacing: (spacingMeters: GroundGridSpacingMeters) => void;
  setFogActive: (active: boolean) => void;
  setFogOverrides: (
    overrides: Partial<HeightFogSettings> & {
      visibilityKm?: number;
      fogColor?: readonly [number, number, number];
    }
  ) => void;
  setLightShaftsOverrides: (overrides: ShowcaseLightShaftOverrides) => void;
  setLensFlare: (overrides: Partial<LensFlareSettings>) => Readonly<LensFlareSettings>;
  setCloudsActive: (active: boolean) => void;
  setCloudQuality: (quality: CloudQuality) => void;
  setCloudCoverage: (coverage: number) => void;
  setPrecipitation: (options: {
    enabled?: boolean;
    quality?: PrecipitationQuality;
    type?: PrecipitationType;
    intensity?: number;
    dropletSize?: number;
    streakLength?: number;
  }) => void;
  setSurfaceWeather: (options: {
    enabled?: boolean;
    wetness?: number;
    puddleLevel?: number;
    snowAccumulation?: number;
    rippleIntensity?: number;
    snowSlopeThreshold?: number;
    porosityDefault?: number;
    sparkleIntensity?: number;
  }) => void;
  setLightning: (options: {
    enabled?: boolean;
    frequency?: number;
    exposureHoldEnabled?: boolean;
    seed?: number;
  }) => void;
  triggerLightning: (options?: LightningTriggerOptions) => LightningEvent;
  resetLightning: () => void;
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
    precipBytes: number;
    precipMiB: number;
    occlusionBytes: number;
    occlusionMiB: number;
    occlusionRedraws: number;
    precipitationType: PrecipitationType;
    precipitationIntensity: number;
    precipitationQuality: PrecipitationQuality;
    surfaceWetness: number;
    surfacePuddleLevel: number;
    surfaceSnowAccumulation: number;
    surfaceWeatherEnabled: boolean;
    lightningEnabled: boolean;
    lightningFrequency: number;
    exposureHoldEnabled: boolean;
    lightningActive: boolean;
    lightningExposureHold: boolean;
    lightningBoltBytes: number;
    lastThunderDelaySeconds: number | null;
    quality: string;
    cloudQuality: CloudQuality;
    preset: WeatherPresetId;
    timeOfDay: number;
    sunElevationDeg: number;
    camera: CameraPoseId;
    fogEnabled: boolean;
    cloudsEnabled: boolean;
    lightShaftsEnabled: boolean;
    fsr3Enabled: boolean;
    bloomEnabled: boolean;
    lensFlareEnabled: boolean;
    renderScale: number;
    sseThreshold: number;
    internalResolution: readonly [number, number];
    outputResolution: readonly [number, number];
    fogMaxDistance: number;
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
  const world = createWeatherShowcaseWorld();
  const { scene, syncLocalEffects, setGroundGridSpacing, getGroundGridSpacing } = world;

  const loader = new ExampleLoadingScreen({
    name: document.title,
    mode: "procedural",
    scene: () => scene
  });

  const camera = new PerspectiveCamera({
    aspect: Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
    near: 0.25,
    far: 35000
  });
  camera.fovDegrees = 55;

  const orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.08;
  orbit.minDistance = 2.0;
  orbit.maxDistance = 5000;
  // Allow full upward sky-gazing while dynamically clamping camera.position.y >= MIN_CAMERA_GROUND_Y
  orbit.maxPolarAngle = Math.PI * 0.92;
  orbit.stopListenToKeyEvents();

  const MIN_CAMERA_GROUND_Y = 0.45;
  function updateGroundSafeOrbitLimit(): void {
    if (orbit.target.y < MIN_CAMERA_GROUND_Y) {
      orbit.target.y = MIN_CAMERA_GROUND_Y;
    }
    const dx = camera.position.x - orbit.target.x;
    const dy = camera.position.y - orbit.target.y;
    const dz = camera.position.z - orbit.target.z;
    const dist = Math.hypot(dx, dy, dz);
    const minCos =
      dist > 1e-3 ? Math.max(-0.985, Math.min(0.985, (MIN_CAMERA_GROUND_Y - orbit.target.y) / dist)) : 0;
    orbit.maxPolarAngle = Math.min(Math.PI * 0.92, Math.acos(minCos));
  }
  function enforceCameraAboveGround(): void {
    if (camera.position.y < MIN_CAMERA_GROUND_Y) {
      camera.position.y = MIN_CAMERA_GROUND_Y;
      camera.lookAt(orbit.target);
      camera.update();
    }
  }

  let renderer: Renderer | undefined;
  let weatherCtrl: WeatherPanelController | undefined;
  let disposeDevTools: (() => void) | undefined;
  let ready = false;
  let disposed = false;

  let activeCamera: CameraPoseId = "plaza";
  let localMistEnabled = false;
  let localMistDensity = 0.75;
  let renderedFrames = 0;
  let gpuErrorCount = 0;
  let smoothedFps = 60;
  let lastFrameMs = performance.now();
  let syncingUi = false;
  const frameWaiters: Array<{ target: number; resolve: () => void }> = [];

  function readBaseFogOverrides(): Partial<HeightFogSettings> {
    const lanternsActive = syncLocalEffects(localMistEnabled, localMistDensity);
    return { localLighting: lanternsActive };
  }

  function syncSceneControlsUi(): void {
    syncingUi = true;
    ui.edit("groundGridSpacing", String(getGroundGridSpacing()));
    ui.edit("localMistEnabled", localMistEnabled);
    ui.edit("localMistDensity", Number(localMistDensity.toFixed(2)));
    syncingUi = false;
    ui.panel.invalidate();
  }

  function applyCameraPose(idOrAlias: CameraPoseId | string): void {
    const resolved = LEGACY_CAMERA_MAP[idOrAlias] ?? (idOrAlias as CameraPoseId);
    const pose = CAMERA_POSES.find((p) => p.id === resolved);
    if (!pose) {
      return;
    }
    activeCamera = pose.id;
    camera.fovDegrees = pose.fov;
    camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
    orbit.target.set(pose.target[0], pose.target[1], pose.target[2]);
    camera.update();
    orbit.update();
    renderer?.invalidateTemporalHistory();
    ui.panel.invalidate();
  }

  function applyShowcasePreset(presetId: WeatherPresetId, moveCamera = true, syncTime = true): void {
    const mapping = SHOWCASE_PRESETS.find((m) => m.preset === presetId);
    localMistEnabled = mapping?.localMist ?? false;
    localMistDensity = mapping?.localMistDensity ?? 0.75;
    const baseFog = readBaseFogOverrides();
    const froxelOverride: Partial<HeightFogSettings> = mapping
      ? { ...baseFog, froxelMaxDistance: mapping.froxelMaxDistance }
      : baseFog;

    if (weatherCtrl) {
      weatherCtrl.setDayCycle(false);
      weatherCtrl.applyPreset(presetId, {
        syncTimeOfDay: syncTime,
        timeOfDay: syncTime && mapping ? mapping.timeOfDay : undefined,
        overrides: { fog: froxelOverride }
      });
    } else {
      scene.weather.setAstronomy({ override: null });
      scene.weather.clearSliderOverrides();
      scene.weather.configure({
        cloudsEnabled: true,
        fogEnabled: true,
        froxelEnabled: true,
        lightShaftsEnabled: true,
        precipitationEnabled: true,
        surfaceWeatherEnabled: true,
        lightningEnabled: true,
        exposureHoldEnabled: true
      });
      scene.weather.resetLightning();
      scene.weather.enable(presetId, { syncTimeOfDay: syncTime });
      if (syncTime && mapping) {
        scene.weather.setTimeOfDay(mapping.timeOfDay);
      }
      scene.weather.setOverrides({ fog: froxelOverride });
    }

    if (moveCamera && mapping) {
      applyCameraPose(mapping.recommendedCamera);
    }
    if (ready) {
      renderer?.resetExposure();
    }
    syncSceneControlsUi();
  }

  function readVramTelemetry(): {
    fogBytes: number;
    shaftsBytes: number;
    cloudWorldBytes: number;
    cloudViewBytes: number;
    cloudBytes: number;
    cloudBakeMs: number;
    precipBytes: number;
    occlusionBytes: number;
    occlusionRedraws: number;
    lightningBoltBytes: number;
    quality: string;
  } {
    const internal = renderer as unknown as {
      viewStates?: Map<
        unknown,
        {
          fog?: { allocatedFroxelBytes?: number; evidence?: { quality?: string | null } };
          lightShafts?: { allocatedBytes?: number };
          clouds?: { allocatedBytes?: number };
          precipitation?: { allocatedBytes?: number };
          precipitationOcclusion?: { allocatedBytes?: number; redrawCount?: number };
          lightningBolt?: { allocatedBytes?: number };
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
    const precipBytes = viewState?.precipitation?.allocatedBytes ?? 0;
    const occlusionBytes = viewState?.precipitationOcclusion?.allocatedBytes ?? 0;
    const occlusionRedraws = viewState?.precipitationOcclusion?.redrawCount ?? 0;
    const lightningBoltBytes = viewState?.lightningBolt?.allocatedBytes ?? 0;
    const snap = scene.weather.snapshot();
    const quality = viewState?.fog?.evidence?.quality ?? (snap.controls.fogEnabled ? "analytic" : "off");
    return {
      fogBytes,
      shaftsBytes,
      cloudWorldBytes,
      cloudViewBytes,
      cloudBytes: cloudWorldBytes + cloudViewBytes,
      cloudBakeMs,
      precipBytes,
      occlusionBytes,
      occlusionRedraws,
      lightningBoltBytes,
      quality
    };
  }

  function readTelemetry() {
    const vram = readVramTelemetry();
    const snap = scene.weather.snapshot();
    const envSnap = scene.physical_environment.snapshot();
    const resEv = renderer?.resolutionEvidence();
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
      precipBytes: vram.precipBytes,
      precipMiB: Number((vram.precipBytes / (1024 * 1024)).toFixed(2)),
      occlusionBytes: vram.occlusionBytes,
      occlusionMiB: Number((vram.occlusionBytes / (1024 * 1024)).toFixed(2)),
      occlusionRedraws: vram.occlusionRedraws,
      precipitationType: snap.precipitation.type,
      precipitationIntensity: Number(snap.precipitation.intensity.toFixed(2)),
      precipitationQuality: snap.precipitation.quality,
      surfaceWetness: Number(snap.surface.wetness.toFixed(2)),
      surfacePuddleLevel: Number(snap.surface.puddleLevel.toFixed(2)),
      surfaceSnowAccumulation: Number(snap.surface.snowAccumulation.toFixed(2)),
      surfaceWeatherEnabled: snap.controls.surfaceWeatherEnabled,
      lightningEnabled: snap.controls.lightningEnabled,
      lightningFrequency: Number(snap.lightning.frequency.toFixed(2)),
      exposureHoldEnabled: snap.controls.exposureHoldEnabled,
      lightningActive: snap.lightning.active,
      lightningExposureHold: snap.lightning.exposureHold,
      lightningBoltBytes: vram.lightningBoltBytes,
      lastThunderDelaySeconds: snap.lightning.lastEvent
        ? Number(snap.lightning.lastEvent.thunderDelaySeconds.toFixed(2))
        : null,
      quality: vram.quality,
      cloudQuality: snap.controls.cloudQuality,
      preset: snap.preset,
      timeOfDay: Number(snap.astronomy.timeOfDay.toFixed(2)),
      sunElevationDeg: Number(snap.astronomy.sunElevationDeg.toFixed(2)),
      camera: activeCamera,
      fogEnabled: snap.controls.fogEnabled,
      cloudsEnabled: snap.controls.cloudsEnabled,
      lightShaftsEnabled: snap.controls.lightShaftsEnabled,
      fsr3Enabled: renderer?.fsr3_enabled ?? true,
      bloomEnabled: Boolean((renderer?.bloom_enabled ?? true) && scene.postProcess.bloom.enabled),
      lensFlareEnabled: Boolean(scene.postProcess.lensFlare.enabled || renderer?.lens_flare_enabled),
      renderScale: renderer?.internal_resolution_scale ?? 0.7,
      sseThreshold: renderer?.packed_visibility_sse_threshold ?? 0.1,
      internalResolution: (resEv?.internal ?? [0, 0]) as readonly [number, number],
      outputResolution: (resEv?.output ?? [0, 0]) as readonly [number, number],
      fogMaxDistance: scene.volumetrics.heightFog.maxDistance,
      opticalRevision: envSnap.opticalRevision ?? 0,
      gpuErrors: gpuErrorCount
    };
  }

  const guard = (fn: () => void) => () => {
    if (syncingUi) return;
    fn();
  };

  // --- Scene-only bindings (ground grid & local colonnade mist) ---
  ui.onChange("groundGridSpacing", guard(() => {
    setGroundGridSpacing(ui.value("groundGridSpacing") === "10" ? 10 : 1);
  }));
  ui.onChange("localMistEnabled", guard(() => {
    localMistEnabled = ui.flag("localMistEnabled");
    weatherCtrl?.republishOverrides();
  }));
  ui.onChange("localMistDensity", guard(() => {
    localMistDensity = ui.number("localMistDensity");
    weatherCtrl?.republishOverrides();
  }));

  // --- Performance tab subsystem telemetry metrics ---
  ui.metric("fps", "FPS", () => `${readTelemetry().fps}`);
  ui.metric("time", "Time", () => `${readTelemetry().timeOfDay.toFixed(2)}h`);
  ui.metric("clouds-vram", "Clouds VRAM", () => `${readTelemetry().cloudMiB.toFixed(2)} MiB`);
  ui.metric("froxel-vram", "Froxel VRAM", () => `${readTelemetry().fogMiB.toFixed(2)} MiB`);
  ui.metric("shafts-vram", "Shafts VRAM", () => `${readTelemetry().shaftsMiB.toFixed(2)} MiB`);
  ui.metric("precip-vram", "Precip VRAM", () => `${readTelemetry().precipMiB.toFixed(2)} MiB`);
  ui.metric("occl-vram", "Occl VRAM", () => `${readTelemetry().occlusionMiB.toFixed(2)} MiB`);
  ui.metric("surface-weather", "Surface (Wet/Snow)", () => {
    const t = readTelemetry();
    return `${t.surfaceWetness.toFixed(2)} / ${t.surfaceSnowAccumulation.toFixed(2)}`;
  });
  ui.metric("lightning-bolt-vram", "Lightning Bolt", () => {
    const t = readTelemetry();
    return t.lightningBoltBytes > 0
      ? `${(t.lightningBoltBytes / 1024).toFixed(1)} KiB`
      : "0 B (silent)";
  });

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
      applyShowcasePreset(id, true, syncTime);
    },
    transitionTo: (id, durationSeconds = 3.0) => {
      scene.weather.transitionTo(id, durationSeconds);
      weatherCtrl?.republishOverrides();
      ui.panel.invalidate();
    },
    setTimeOfDay: (hours) => {
      if (weatherCtrl) {
        weatherCtrl.setTimeOfDay(hours);
      } else {
        scene.weather.setAstronomy({ override: null });
        scene.weather.setTimeOfDay(hours);
      }
      ui.panel.invalidate();
    },
    setMood: (id) => {
      const mapped = LEGACY_MOOD_MAP[id] ?? (id as WeatherPresetId);
      applyShowcasePreset(mapped, true, true);
    },
    setCamera: (id) => applyCameraPose(id),
    setCameraPoseCustom: (position, target, fov) => {
      if (fov !== undefined) {
        camera.fovDegrees = fov;
      }
      camera.position.set(position[0], Math.max(position[1], MIN_CAMERA_GROUND_Y), position[2]);
      orbit.target.set(target[0], Math.max(target[1], MIN_CAMERA_GROUND_Y), target[2]);
      camera.update();
      updateGroundSafeOrbitLimit();
      orbit.update();
      enforceCameraAboveGround();
    },
    setGroundGridSpacing: (spacingMeters) => {
      setGroundGridSpacing(spacingMeters);
      syncSceneControlsUi();
    },
    setFogActive: (active) => {
      scene.weather.configure({ fogEnabled: active, lightShaftsEnabled: active });
      weatherCtrl?.republishOverrides();
      ui.panel.invalidate();
    },
    setFogOverrides: (overrides) => {
      const { visibilityKm, fogColor, ...rest } = overrides;
      weatherCtrl?.mergeOverrides({
        fog: rest,
        ...(visibilityKm !== undefined ? { fogVisibilityKm: visibilityKm } : {}),
        ...(fogColor !== undefined ? { fogColor } : {})
      });
      ui.panel.invalidate();
    },
    setLightShaftsOverrides: (overrides) => {
      weatherCtrl?.mergeOverrides({ lightShafts: overrides });
      ui.panel.invalidate();
    },
    setLensFlare: (overrides) => {
      scene.postProcess.set({ lensFlare: overrides });
      const updated = renderer?.setLensFlare(overrides) ?? DEFAULT_LENS_FLARE_SETTINGS;
      ui.panel.invalidate();
      return updated;
    },
    setCloudsActive: (active) => {
      scene.weather.configure({ cloudsEnabled: active });
      ui.panel.invalidate();
    },
    setCloudQuality: (quality) => {
      scene.weather.configure({ cloudQuality: quality });
      ui.panel.invalidate();
    },
    setCloudCoverage: (coverage) => {
      scene.weather.configure({ cloudCoverage: coverage });
      ui.panel.invalidate();
    },
    setPrecipitation: (options) => {
      scene.weather.configure({
        ...(options.enabled !== undefined ? { precipitationEnabled: options.enabled } : {}),
        ...(options.quality !== undefined ? { precipitationQuality: options.quality } : {}),
        ...(options.type !== undefined ? { precipitationType: options.type } : {}),
        ...(options.intensity !== undefined ? { precipitationIntensity: options.intensity } : {}),
        ...(options.dropletSize !== undefined ? { dropletSize: options.dropletSize } : {}),
        ...(options.streakLength !== undefined ? { streakLength: options.streakLength } : {})
      });
      ui.panel.invalidate();
    },
    setSurfaceWeather: (options) => {
      if (options.enabled !== undefined) {
        scene.weather.configure({ surfaceWeatherEnabled: options.enabled });
      }
      if (
        options.wetness !== undefined ||
        options.puddleLevel !== undefined ||
        options.snowAccumulation !== undefined
      ) {
        scene.weather.setInertiaState({
          ...(options.wetness !== undefined ? { wetness: options.wetness } : {}),
          ...(options.puddleLevel !== undefined ? { puddleLevel: options.puddleLevel } : {}),
          ...(options.snowAccumulation !== undefined ? { snowAccumulation: options.snowAccumulation } : {})
        });
      }
      if (
        options.rippleIntensity !== undefined ||
        options.snowSlopeThreshold !== undefined ||
        options.porosityDefault !== undefined ||
        options.sparkleIntensity !== undefined
      ) {
        weatherCtrl?.mergeOverrides({
          surface: {
            ...(options.rippleIntensity !== undefined ? { rippleIntensity: options.rippleIntensity } : {}),
            ...(options.snowSlopeThreshold !== undefined ? { snowSlopeThreshold: options.snowSlopeThreshold } : {}),
            ...(options.porosityDefault !== undefined ? { porosityDefault: options.porosityDefault } : {}),
            ...(options.sparkleIntensity !== undefined ? { sparkleIntensity: options.sparkleIntensity } : {})
          }
        });
      }
      ui.panel.invalidate();
    },
    setLightning: (options) => {
      if (options.seed !== undefined) {
        scene.weather.setLightningSeed(options.seed);
      }
      scene.weather.configure({
        ...(options.enabled !== undefined ? { lightningEnabled: options.enabled } : {}),
        ...(options.frequency !== undefined ? { lightningFrequency: options.frequency } : {}),
        ...(options.exposureHoldEnabled !== undefined
          ? { exposureHoldEnabled: options.exposureHoldEnabled }
          : {})
      });
      ui.panel.invalidate();
    },
    triggerLightning: (options) => scene.weather.triggerLightning(options),
    resetLightning: () => {
      scene.weather.resetLightning();
      ui.panel.invalidate();
    },
    disableAllWeather: () => {
      localMistEnabled = false;
      syncLocalEffects(false, 0);
      if (weatherCtrl) {
        weatherCtrl.disableWeather();
      } else {
        scene.weather.disableWeatherEffects();
      }
      syncSceneControlsUi();
    },
    setCinemaMode: (on) => {
      ui.panel.setVisible(!on);
      ui.panel.element.style.display = on ? "none" : "";
    },
    setDayCycle: (on) => {
      scene.weather.configure({ timeSpeed: 0 });
      weatherCtrl?.setDayCycle(on);
      ui.panel.invalidate();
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

  // Full production stack: FSR3 + Temporal Jitter + Bloom/LensFlare + VSM + XeGTAO + SSSR + 24h Auto-Exposure (GI A5-ready)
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

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    loader.cancel();
    orbit.dispose();
    ui.dispose();
    disposeDevTools?.();
    renderer?.destroy();
    scene.dispose();
  }

  try {
    await loader.initialize(renderer, { context });
    renderer.device.addEventListener("uncapturederror", () => {
      gpuErrorCount++;
    });
    renderer.bloom_enabled = true;
    renderer.fsr3_enabled = true;
    renderer.temporal_jitter_enabled = true;
    renderer.setResolutionScale(0.7);
    renderer.packed_visibility_sse_threshold = 0.1;

    // Unified single-owner post-process + lens flare startup sync
    scene.postProcess.set({
      bloom: { enabled: true },
      lensFlare: { enabled: true }
    });
    renderer.setLensFlare(scene.postProcess.lensFlare);
    resize();

    const params = new URLSearchParams(window.location.search);
    if (params.get("devtools") !== "0") {
      disposeDevTools = await mountDemoDevTools(renderer);
      ui.panel.onDispose(disposeDevTools);
    }

    applyShowcasePreset("partlyCloudy", true, true);
    await loader.prepare(renderer, scene);
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "sky-weather-showcase",
      panel: ui.panel,
      ui,
      renderer: () => renderer,
      scene: () => scene,
      camera,
      controls: () => orbit,
      canvas,
      modules: ["vsm", "ao", "sssr", "gi"],
      weather: {
        baseFogOverrides: readBaseFogOverrides,
        onPresetSelect: (presetId) => applyShowcasePreset(presetId, true, true),
        onResetPreset: () => applyShowcasePreset(scene.weather.preset, false, false),
        onDisableWeather: () => {
          localMistEnabled = false;
          syncLocalEffects(false, 0);
          syncSceneControlsUi();
        },
        onControllerReady: (ctrl) => {
          weatherCtrl = ctrl;
          const startupPreset = SHOWCASE_PRESETS.find((m) => m.preset === scene.weather.preset);
          if (startupPreset) {
            ctrl.mergeOverrides({ fog: { froxelMaxDistance: startupPreset.froxelMaxDistance } });
          }
        }
      },
      postProcess: true,
      cameraPresets: {
        label: "精选机位",
        choices: CAMERA_POSES.map((p) => ({ value: p.id, label: p.label })),
        read: () => activeCamera,
        write: (value) => applyCameraPose(value as CameraPoseId)
      },
      defaultDirectory: "环境",
      nativeBaseline: false,
      resetCamera: () => applyCameraPose(activeCamera),
      release: dispose,
      report: readTelemetry,
      framing: () => ({ center: [0, 2.0, 0], radius: 14.0 })
    });
    ui.panel.setEnabled(true);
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

    if (allowPanelFrame(renderer)) {
      if (weatherCtrl) {
        weatherCtrl.tick(dt);
      } else {
        scene.weather.update(dt);
      }
      updateGroundSafeOrbitLimit();
      orbit.update();
      enforceCameraAboveGround();
      renderer.render(scene, camera);
      renderedFrames = renderer.frame_count;
      for (let i = frameWaiters.length - 1; i >= 0; i--) {
        if (renderedFrames >= frameWaiters[i]!.target) {
          const waiter = frameWaiters.splice(i, 1)[0]!;
          waiter.resolve();
        }
      }
    }
  };
  requestAnimationFrame(loop);
}

main().catch((err) => {
  console.error("[sky-weather-showcase] Fatal error:", err);
});
