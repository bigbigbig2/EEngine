import {
  DEFAULT_LENS_FLARE_SETTINGS,
  OrbitControls,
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
import { runExampleApp } from "../../shared/example-app.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import type { GroundGridSpacingMeters } from "../../shared/mesa-scene.ts";
import type { WeatherPanelController } from "../../shared/weather-controls.ts";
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
  getTelemetry: () => Record<string, unknown>;
  waitFrames: (count?: number) => Promise<void>;
}

declare global {
  interface Window {
    skyWeatherShowcase?: ShowcaseHandle;
  }
}

const MIN_CAMERA_GROUND_Y = 0.45;
let gpuErrorCount = 0;

const VIEWS = Object.fromEntries(
  CAMERA_POSES.map((p) => [p.id, { label: p.label, position: p.position, target: p.target, fovDegrees: p.fov }])
);

runExampleApp({
  id: "sky-weather-showcase",
  title: "Dynamic Sky & Weather Showcase",
  mode: "procedural",
  onUncapturedError: () => {
    gpuErrorCount++;
  },
  renderer: async (_query, loader) => {
    const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
      exampleImageKernels()
    );
    return {
      preset: "standard",
      imageTextureKernels,
      exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
      requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
    };
  },
  camera: {
    near: 0.25,
    far: 35000,
    fovDegrees: 55,
    position: CAMERA_POSES[0]!.position,
    target: CAMERA_POSES[0]!.target
  },
  controls: {
    kind: "orbit",
    enableDamping: true,
    dampingFactor: 0.08,
    minDistance: 2.0,
    maxDistance: 5000,
    maxPolarAngle: Math.PI * 0.92,
    stopListenToKeyEvents: true
  },
  views: VIEWS,
  defaultView: "plaza",
  panel: {
    title: "Dynamic Sky & Weather",
    subtitle: "Standard · 0.67× Native TSR v2 · 24h 物理天气",
    defaultDirectory: "环境",
    cameraPresetsLabel: "精选机位",
    postProcess: true
  },
  setup(ctx) {
    const { renderer, camera, controls, panel, getRenderer } = ctx;
    const orbit = controls as OrbitControls;
    const world = createWeatherShowcaseWorld();
    const { scene, syncLocalEffects, setGroundGridSpacing, getGroundGridSpacing } = world;

    let weatherCtrl: WeatherPanelController | undefined;
    let ready = false;
    let activeCamera: CameraPoseId = "plaza";
    let localMistEnabled = false;
    let localMistDensity = 0.75;
    let smoothedFps = 60;
    const frameWaiters: Array<{ target: number; resolve: () => void }> = [];

    const readBaseFogOverrides = (): Partial<HeightFogSettings> => ({
      localLighting: syncLocalEffects(localMistEnabled, localMistDensity)
    });

    const updateGroundSafeOrbitLimit = (): void => {
      if (orbit.target.y < MIN_CAMERA_GROUND_Y) orbit.target.y = MIN_CAMERA_GROUND_Y;
      const dist = Math.hypot(
        camera.position.x - orbit.target.x,
        camera.position.y - orbit.target.y,
        camera.position.z - orbit.target.z
      );
      const minCos =
        dist > 1e-3 ? Math.max(-0.985, Math.min(0.985, (MIN_CAMERA_GROUND_Y - orbit.target.y) / dist)) : 0;
      orbit.maxPolarAngle = Math.min(Math.PI * 0.92, Math.acos(minCos));
    };

    const enforceCameraAboveGround = (): void => {
      if (camera.position.y < MIN_CAMERA_GROUND_Y) {
        camera.position.y = MIN_CAMERA_GROUND_Y;
        camera.lookAt(orbit.target);
        camera.update();
      }
    };

    const applyCameraPose = (idOrAlias: CameraPoseId | string): void => {
      const resolved = LEGACY_CAMERA_MAP[idOrAlias] ?? (idOrAlias as CameraPoseId);
      const pose = CAMERA_POSES.find((p) => p.id === resolved);
      if (!pose) return;
      activeCamera = pose.id;
      ctx.selectView(pose.id);
    };

    const applyShowcasePreset = (presetId: WeatherPresetId, moveCamera = true, syncTime = true): void => {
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
        if (syncTime && mapping) scene.weather.setTimeOfDay(mapping.timeOfDay);
        scene.weather.setOverrides({ fog: froxelOverride });
      }
      if (moveCamera && mapping) applyCameraPose(mapping.recommendedCamera);
      if (ready) getRenderer()?.resetExposure();
      panel?.invalidate();
    };

    const readTelemetry = () => {
      const internal = getRenderer() as unknown as {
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
          { physical?: { clouds?: { evidence?: { bytes?: number; bakeMs?: number } } } }
        >;
      };
      const vs = internal?.viewStates?.values().next().value;
      const ws = internal?.worldStates?.values().next().value;
      const fogBytes = vs?.fog?.allocatedFroxelBytes ?? 0;
      const shaftsBytes = vs?.lightShafts?.allocatedBytes ?? 0;
      const cloudViewBytes = vs?.clouds?.allocatedBytes ?? 0;
      const cloudWorldBytes = ws?.physical?.clouds?.evidence?.bytes ?? 0;
      const cloudBytes = cloudWorldBytes + cloudViewBytes;
      const cloudBakeMs = ws?.physical?.clouds?.evidence?.bakeMs ?? 0;
      const precipBytes = vs?.precipitation?.allocatedBytes ?? 0;
      const occlusionBytes = vs?.precipitationOcclusion?.allocatedBytes ?? 0;
      const occlusionRedraws = vs?.precipitationOcclusion?.redrawCount ?? 0;
      const lightningBoltBytes = vs?.lightningBolt?.allocatedBytes ?? 0;
      const snap = scene.weather.snapshot();
      const envSnap = scene.physical_environment.snapshot();
      const r = getRenderer();
      const resEv = r?.resolutionEvidence();
      const toMiB = (b: number) => Number((b / (1024 * 1024)).toFixed(2));
      return {
        fps: Math.round(smoothedFps),
        fogBytes,
        fogMiB: toMiB(fogBytes),
        shaftsBytes,
        shaftsMiB: toMiB(shaftsBytes),
        cloudBytes,
        cloudMiB: toMiB(cloudBytes),
        cloudWorldBytes,
        cloudViewBytes,
        cloudBakeMs: Number(cloudBakeMs.toFixed(2)),
        precipBytes,
        precipMiB: toMiB(precipBytes),
        occlusionBytes,
        occlusionMiB: toMiB(occlusionBytes),
        occlusionRedraws,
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
        lightningBoltBytes,
        lastThunderDelaySeconds: snap.lightning.lastEvent
          ? Number(snap.lightning.lastEvent.thunderDelaySeconds.toFixed(2))
          : null,
        quality: vs?.fog?.evidence?.quality ?? (snap.controls.fogEnabled ? "analytic" : "off"),
        cloudQuality: snap.controls.cloudQuality,
        preset: snap.preset,
        timeOfDay: Number(snap.astronomy.timeOfDay.toFixed(2)),
        sunElevationDeg: Number(snap.astronomy.sunElevationDeg.toFixed(2)),
        camera: activeCamera,
        fogEnabled: snap.controls.fogEnabled,
        cloudsEnabled: snap.controls.cloudsEnabled,
        lightShaftsEnabled: snap.controls.lightShaftsEnabled,
        fsr3Enabled: r?.fsr3_enabled ?? true,
        bloomEnabled: Boolean((r?.bloom_enabled ?? true) && scene.postProcess.bloom.enabled),
        lensFlareEnabled: Boolean(scene.postProcess.lensFlare.enabled || r?.lens_flare_enabled),
        renderScale: r?.internal_resolution_scale ?? 0.67,
        sseThreshold: r?.packed_visibility_sse_threshold ?? 1.0,
        internalResolution: (resEv?.internal ?? [0, 0]) as readonly [number, number],
        outputResolution: (resEv?.output ?? [0, 0]) as readonly [number, number],
        fogMaxDistance: scene.volumetrics.heightFog.maxDistance,
        opticalRevision: envSnap.opticalRevision ?? 0,
        gpuErrors: gpuErrorCount
      };
    };

    // Scene-specific controls only (all weather/lighting/postProcess come from mountLibraryPanel)
    if (panel) {
      const folder = panel.group("场景", "广场与局地雾体", true);
      panel.bind(folder, {
        label: "地面网格间距",
        read: () => String(getGroundGridSpacing()),
        write: (v) => setGroundGridSpacing(v === "10" ? 10 : 1),
        options: { options: { "1 m 网格": "1", "10 m 网格": "10" } }
      });
      panel.bind(folder, {
        label: "柱廊局地体积雾",
        read: () => localMistEnabled,
        write: (v) => {
          localMistEnabled = v;
          weatherCtrl?.republishOverrides();
        }
      });
      panel.bind(folder, {
        label: "局地雾体密度",
        read: () => localMistDensity,
        write: (v) => {
          localMistDensity = v;
          weatherCtrl?.republishOverrides();
        },
        options: { min: 0, max: 3, step: 0.05 }
      });

      const diagFolder = panel.group("性能", "天气与体积显存", true);
      const vramNote = panel.note(diagFolder, "统计天气子系统显存中…");
      panel.onRefresh(
        () => {
          const t = readTelemetry();
          vramNote.textContent = [
            `Time ${t.timeOfDay.toFixed(2)}h · Clouds ${t.cloudMiB.toFixed(2)} MiB · Froxel ${t.fogMiB.toFixed(2)} MiB`,
            `Shafts ${t.shaftsMiB.toFixed(2)} MiB · Precip ${t.precipMiB.toFixed(2)} MiB · Occl ${t.occlusionMiB.toFixed(2)} MiB`,
            `Wet/Snow ${t.surfaceWetness.toFixed(2)}/${t.surfaceSnowAccumulation.toFixed(2)} · Lightning ${t.lightningBoltBytes > 0 ? `${(t.lightningBoltBytes / 1024).toFixed(1)} KiB` : "0 B"}`
          ].join("\n");
        },
        { folder: diagFolder, intervalMs: 500 }
      );
    }

    // Keep lens flare opt-in via panel/query so untouched scene adopts clean STANDARD_POST_PROCESS_SETTINGS on boot.
    if (ctx.query.get("lensFlare") === "1") {
      scene.postProcess.set({ lensFlare: { enabled: true } });
      renderer.setLensFlare(scene.postProcess.lensFlare);
    }
    applyShowcasePreset("partlyCloudy", true, true);

    window.skyWeatherShowcase = {
      setPreset: (id, syncTime = true) => applyShowcasePreset(id, true, syncTime),
      transitionTo: (id, durationSeconds = 3.0) => {
        scene.weather.transitionTo(id, durationSeconds);
        weatherCtrl?.republishOverrides();
        panel?.invalidate();
      },
      setTimeOfDay: (hours) => {
        if (weatherCtrl) weatherCtrl.setTimeOfDay(hours);
        else {
          scene.weather.setAstronomy({ override: null });
          scene.weather.setTimeOfDay(hours);
        }
        panel?.invalidate();
      },
      setMood: (id) => applyShowcasePreset(LEGACY_MOOD_MAP[id] ?? (id as WeatherPresetId), true, true),
      setCamera: (id) => applyCameraPose(id),
      setCameraPoseCustom: (position, target, fov) => {
        if (fov !== undefined) camera.fovDegrees = fov;
        ctx.setCamera(
          [position[0], Math.max(position[1], MIN_CAMERA_GROUND_Y), position[2]],
          [target[0], Math.max(target[1], MIN_CAMERA_GROUND_Y), target[2]],
          true
        );
        updateGroundSafeOrbitLimit();
        enforceCameraAboveGround();
      },
      setGroundGridSpacing: (spacingMeters) => {
        setGroundGridSpacing(spacingMeters);
        panel?.invalidate();
      },
      setFogActive: (active) => {
        scene.weather.configure({ fogEnabled: active, lightShaftsEnabled: active });
        weatherCtrl?.republishOverrides();
        panel?.invalidate();
      },
      setFogOverrides: ({ visibilityKm, fogColor, ...rest }) => {
        weatherCtrl?.mergeOverrides({
          fog: rest,
          ...(visibilityKm !== undefined ? { fogVisibilityKm: visibilityKm } : {}),
          ...(fogColor !== undefined ? { fogColor } : {})
        });
        panel?.invalidate();
      },
      setLightShaftsOverrides: (overrides) => {
        weatherCtrl?.mergeOverrides({ lightShafts: overrides });
        panel?.invalidate();
      },
      setLensFlare: (overrides) => {
        scene.postProcess.set({ lensFlare: overrides });
        const updated = getRenderer()?.setLensFlare(overrides) ?? DEFAULT_LENS_FLARE_SETTINGS;
        panel?.invalidate();
        return updated;
      },
      setCloudsActive: (active) => {
        scene.weather.configure({ cloudsEnabled: active });
        panel?.invalidate();
      },
      setCloudQuality: (quality) => {
        scene.weather.configure({ cloudQuality: quality });
        panel?.invalidate();
      },
      setCloudCoverage: (coverage) => {
        scene.weather.configure({ cloudCoverage: coverage });
        panel?.invalidate();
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
        panel?.invalidate();
      },
      setSurfaceWeather: (options) => {
        if (options.enabled !== undefined) scene.weather.configure({ surfaceWeatherEnabled: options.enabled });
        if (options.wetness !== undefined || options.puddleLevel !== undefined || options.snowAccumulation !== undefined) {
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
        panel?.invalidate();
      },
      setLightning: (options) => {
        if (options.seed !== undefined) scene.weather.setLightningSeed(options.seed);
        scene.weather.configure({
          ...(options.enabled !== undefined ? { lightningEnabled: options.enabled } : {}),
          ...(options.frequency !== undefined ? { lightningFrequency: options.frequency } : {}),
          ...(options.exposureHoldEnabled !== undefined ? { exposureHoldEnabled: options.exposureHoldEnabled } : {})
        });
        panel?.invalidate();
      },
      triggerLightning: (options) => scene.weather.triggerLightning(options),
      resetLightning: () => {
        scene.weather.resetLightning();
        panel?.invalidate();
      },
      disableAllWeather: () => {
        localMistEnabled = false;
        syncLocalEffects(false, 0);
        if (weatherCtrl) weatherCtrl.disableWeather();
        else scene.weather.disableWeatherEffects();
        panel?.invalidate();
      },
      setCinemaMode: (on) => {
        if (!panel) return;
        panel.setVisible(!on);
        panel.element.style.display = on ? "none" : "";
      },
      setDayCycle: (on) => {
        scene.weather.configure({ timeSpeed: 0 });
        weatherCtrl?.setDayCycle(on);
        panel?.invalidate();
      },
      resetExposure: () => {
        if (ready) getRenderer()?.resetExposure();
      },
      getExposureDiagnostics: async () => {
        const r = getRenderer();
        if (!r) return { adaptedExposure: 1, adaptedLuminance: 0.18, meteredLuminance: 0.18, autoExposure: true };
        const d = await r.readExposureDiagnostics();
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
          const base = getRenderer()?.frame_count ?? 0;
          frameWaiters.push({ target: base + Math.max(1, count), resolve });
        })
    };

    return {
      scene,
      report: readTelemetry,
      framing: () => ({ center: [0, 2.0, 0], radius: 14.0 }),
      panelOverrides: {
        weather: {
          baseFogOverrides: readBaseFogOverrides,
          onPresetSelect: (presetId) => applyShowcasePreset(presetId, true, true),
          onResetPreset: () => applyShowcasePreset(scene.weather.preset, false, false),
          onDisableWeather: () => {
            localMistEnabled = false;
            syncLocalEffects(false, 0);
            panel?.invalidate();
          },
          onControllerReady: (ctrl) => {
            weatherCtrl = ctrl;
            const startupPreset = SHOWCASE_PRESETS.find((m) => m.preset === scene.weather.preset);
            if (startupPreset) {
              ctrl.mergeOverrides({ fog: { froxelMaxDistance: startupPreset.froxelMaxDistance } });
            }
          }
        }
      },
      onSelectView: (viewId) => {
        activeCamera = viewId as CameraPoseId;
      },
      onReady: () => {
        ready = true;
      },
      onFrame(dt) {
        if (dt > 1e-4) smoothedFps = smoothedFps * 0.9 + (1 / dt) * 0.1;
        if (weatherCtrl) weatherCtrl.tick(dt);
        else scene.weather.update(dt);
        updateGroundSafeOrbitLimit();
        enforceCameraAboveGround();
      },
      onAfterRender() {
        const count = getRenderer()?.frame_count ?? 0;
        for (let i = frameWaiters.length - 1; i >= 0; i--) {
          if (count >= frameWaiters[i]!.target) {
            frameWaiters.splice(i, 1)[0]!.resolve();
          }
        }
      },
      onDispose() {
        scene.dispose();
      }
    };
  }
});
