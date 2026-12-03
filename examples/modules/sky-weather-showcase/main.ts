import {
  DEFAULT_LENS_FLARE_SETTINGS,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  WEATHER_PRESETS,
  type CloudQuality,
  type HeightFogSettings,
  type LensFlareSettings,
  type LightningEvent,
  type LightningTriggerOptions,
  type PhysicalWeatherSnapshot,
  type PrecipitationQuality,
  type PrecipitationType,
  type WeatherCoreControls,
  type WeatherPhysicalOverrides,
  type WeatherPresetId,
  type WeatherSurfaceTuning
} from "../../../engine/src/index.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import type { GroundGridSpacingMeters } from "../../shared/mesa-scene.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import {
  CAMERA_POSES,
  LEGACY_CAMERA_MAP,
  LEGACY_MOOD_MAP,
  SHOWCASE_PRESETS,
  type CameraPoseId
} from "./presets.ts";
import { createWeatherShowcaseWorld } from "./scene.ts";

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

type ShowcaseFogQuality = WeatherCoreControls["fogQuality"];
type ShowcaseLightShaftOverrides = NonNullable<WeatherPhysicalOverrides["lightShafts"]>;

interface MutableOverrides {
  atmosphere: NonNullable<WeatherPhysicalOverrides["atmosphere"]>;
  clouds: Partial<Omit<PhysicalWeatherSnapshot, "revision" | "field">>;
  fog: Partial<HeightFogSettings>;
  lightShafts: ShowcaseLightShaftOverrides;
  wind: NonNullable<WeatherPhysicalOverrides["wind"]>;
  surface: Partial<WeatherSurfaceTuning>;
  sunStrength?: number;
  skyLuminanceScale?: number;
}

function emptyOverrides(): MutableOverrides {
  return { atmosphere: {}, clouds: {}, fog: {}, lightShafts: {}, wind: {}, surface: {} };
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
  let disposeDevTools: (() => void) | undefined;
  let ready = false;
  let disposed = false;

  let activeCamera: CameraPoseId = "plaza";
  let localMistEnabled = false;
  let localMistDensity = 0.75;
  let userFogLocalLightingOverride: boolean | undefined;
  let userFogColorOverride: readonly [number, number, number] | undefined;
  let userFogVisKmOverride: number | undefined;
  let userRayleighScale: number | undefined;
  let userOzoneScale: number | undefined;
  let userOverrides: MutableOverrides = emptyOverrides();

  const FOG_EMISSIVE_UI_SCALE = 0.35;

  function srgbByteToLinear(byte: number): number {
    const c = Math.max(0, Math.min(1, byte / 255));
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function linearToSrgbByte(linear: number): number {
    const c = Math.max(0, Math.min(1, linear));
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, s)) * 255);
  }

  function hexToLinearRgb(hex: string): [number, number, number] {
    const clean = hex.trim().replace(/^#/, "");
    if (clean.length !== 6) {
      return [1, 1, 1];
    }
    const n = Number.parseInt(clean, 16);
    if (!Number.isFinite(n)) {
      return [1, 1, 1];
    }
    return [
      srgbByteToLinear((n >>> 16) & 0xff),
      srgbByteToLinear((n >>> 8) & 0xff),
      srgbByteToLinear(n & 0xff)
    ];
  }

  function linearRgbToHex(rgb: readonly [number, number, number]): string {
    const r = linearToSrgbByte(rgb[0]).toString(16).padStart(2, "0");
    const g = linearToSrgbByte(rgb[1]).toString(16).padStart(2, "0");
    const b = linearToSrgbByte(rgb[2]).toString(16).padStart(2, "0");
    return `#${r}${g}${b}`;
  }

  function syncFogScatteringFromOverrides(): void {
    const snap = scene.weather.snapshot();
    const defFog = WEATHER_PRESETS[snap.preset].fog;
    const fogSnap = scene.volumetrics.heightFog;
    const visKm =
      userFogVisKmOverride ??
      (fogSnap.extinction[0] > 1e-7 ? 3.912 / (fogSnap.extinction[0] * 1000.0) : defFog.visibilityKm);
    const fc = userFogColorOverride ?? defFog.fogColor;
    const sigmaT = 3.912 / (Math.max(0.2, visKm) * 1000.0);
    const sigmaS = sigmaT * 0.96;
    userOverrides.fog.scattering = [
      Math.min(sigmaS * Math.max(0, Math.min(1.03, fc[0])), sigmaT * 0.99),
      Math.min(sigmaS * Math.max(0, Math.min(1.03, fc[1])), sigmaT * 0.99),
      Math.min(sigmaS * Math.max(0, Math.min(1.03, fc[2])), sigmaT * 0.99)
    ];
    userOverrides.fog.extinction = [sigmaT, sigmaT, sigmaT];
  }
  let dayCycle = false;
  let renderedFrames = 0;
  let gpuErrorCount = 0;
  let smoothedFps = 60;
  let lastFrameMs = performance.now();
  let syncingUi = false;
  const frameWaiters: Array<{ target: number; resolve: () => void }> = [];

  function publishAllOverrides(): void {
    const lanternsActive = syncLocalEffects(localMistEnabled, localMistDensity);
    const fogOv: Partial<HeightFogSettings> = {
      ...userOverrides.fog,
      localLighting: userFogLocalLightingOverride ?? lanternsActive
    };
    const next: WeatherPhysicalOverrides = {
      ...(Object.keys(userOverrides.atmosphere).length > 0 ? { atmosphere: userOverrides.atmosphere } : {}),
      ...(Object.keys(userOverrides.clouds).length > 0 ? { clouds: userOverrides.clouds } : {}),
      fog: fogOv,
      ...(Object.keys(userOverrides.lightShafts).length > 0 ? { lightShafts: userOverrides.lightShafts } : {}),
      ...(Object.keys(userOverrides.wind).length > 0 ? { wind: userOverrides.wind } : {}),
      ...(Object.keys(userOverrides.surface).length > 0 ? { surface: userOverrides.surface } : {}),
      ...(userOverrides.sunStrength !== undefined ? { sunStrength: userOverrides.sunStrength } : {}),
      ...(userOverrides.skyLuminanceScale !== undefined
        ? { skyLuminanceScale: userOverrides.skyLuminanceScale }
        : {})
    };
    scene.weather.setOverrides(next);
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
    if (!syncingUi) {
      syncingUi = true;
      ui.edit("camera", pose.id);
      syncingUi = false;
    }
  }

  function syncUiFromWeather(): void {
    const snap = scene.weather.snapshot();
    const def = WEATHER_PRESETS[snap.preset];
    const envSnap = scene.physical_environment.snapshot();
    const cloudSnap = envSnap.weather;
    const fogSnap = scene.volumetrics.heightFog;
    const shaftsSnap = scene.volumetrics.lightShafts;
    const visKm = fogSnap.extinction[0] > 1e-7 ? Number((3.912 / (fogSnap.extinction[0] * 1000)).toFixed(2)) : 60;

    syncingUi = true;
    // Scene & camera
    ui.edit("camera", activeCamera);
    ui.edit("groundGridSpacing", String(getGroundGridSpacing()));
    ui.edit("localMistEnabled", localMistEnabled);
    ui.edit("localMistDensity", Number(localMistDensity.toFixed(2)));

    // Weather state machine
    ui.edit("preset", snap.preset);
    ui.edit("timeOfDay", Number(snap.astronomy.timeOfDay.toFixed(2)));
    ui.edit("dayCycle", dayCycle);

    // Atmosphere optics
    ui.edit("rayleighScale", userRayleighScale ?? def.atmosphere.rayleighScale);
    ui.edit("hazeTurbidity", snap.controls.hazeTurbidity ?? def.atmosphere.hazeTurbidity);
    ui.edit("ozoneScale", userOzoneScale ?? def.atmosphere.ozoneScale);
    ui.edit("sunStrength", userOverrides.sunStrength ?? def.sunStrength);
    ui.edit("skyLuminanceScale", userOverrides.skyLuminanceScale ?? def.skyLuminanceScale);

    // Exponential Height Fog
    const ext0 = Math.max(fogSnap.extinction[0], 1e-7);
    const activeFogColor: readonly [number, number, number] = userFogColorOverride ?? [
      Math.min(1, fogSnap.scattering[0] / (ext0 * 0.96)),
      Math.min(1, fogSnap.scattering[1] / (ext0 * 0.96)),
      Math.min(1, fogSnap.scattering[2] / (ext0 * 0.96))
    ];
    ui.edit("fogEnabled", snap.controls.fogEnabled);
    ui.edit("fogColor", linearRgbToHex(activeFogColor));
    ui.edit("fogInscatterColor", linearRgbToHex(fogSnap.inscatterColor));
    ui.edit(
      "fogEmissiveColor",
      linearRgbToHex([
        fogSnap.emissiveColor[0] / FOG_EMISSIVE_UI_SCALE,
        fogSnap.emissiveColor[1] / FOG_EMISSIVE_UI_SCALE,
        fogSnap.emissiveColor[2] / FOG_EMISSIVE_UI_SCALE
      ])
    );
    ui.edit("fogVisibilityKm", visKm);
    ui.edit("fogBaseHeight", Number(fogSnap.baseHeight.toFixed(1)));
    ui.edit("fogHeightFalloff", Number(fogSnap.heightFalloff.toFixed(4)));
    ui.edit("fogSecondDensity", Number(fogSnap.secondDensity.toFixed(2)));
    ui.edit("fogSecondBaseHeight", Number(fogSnap.secondBaseHeight.toFixed(1)));
    ui.edit("fogSecondHeightFalloff", Number(fogSnap.secondHeightFalloff.toFixed(4)));
    ui.edit("fogStartDistance", Number(fogSnap.startDistance.toFixed(1)));
    ui.edit("fogMaxDistance", Number((fogSnap.maxDistance / 1000).toFixed(1)));
    ui.edit("fogMaxOpacity", Number(fogSnap.maxOpacity.toFixed(2)));
    ui.edit("fogPhaseG", Number(fogSnap.g.toFixed(2)));
    ui.edit("fogInscatterExponent", Number(fogSnap.inscatterExponent.toFixed(1)));
    ui.edit("fogSkyContribution", Number(fogSnap.skyContribution.toFixed(2)));

    // 3D Froxel Volumetric Fog
    ui.edit("froxelEnabled", snap.controls.froxelEnabled);
    ui.edit("fogQuality", snap.controls.fogQuality);
    ui.edit("froxelNear", Number(fogSnap.froxelNear.toFixed(2)));
    ui.edit("froxelMaxDistance", Math.round(fogSnap.froxelMaxDistance));
    ui.edit("fogTemporalBlend", Number(fogSnap.temporalBlend.toFixed(2)));
    ui.edit("fogNoiseStrength", Number(fogSnap.noiseStrength.toFixed(2)));
    ui.edit("fogNoiseScale", Number(fogSnap.noiseScale.toFixed(4)));
    ui.edit("fogSpatialFilter", fogSnap.spatialFilter);
    ui.edit("fogShadows", fogSnap.shadows);
    ui.edit("fogLocalLighting", fogSnap.localLighting);

    // Light Shafts
    ui.edit("lightShaftsEnabled", snap.controls.lightShaftsEnabled);
    ui.edit("shaftsIntensity", Number(shaftsSnap.intensity.toFixed(2)));
    ui.edit("shaftsDecay", Number(shaftsSnap.decay.toFixed(3)));
    ui.edit("shaftsDensity", Number(shaftsSnap.density.toFixed(2)));
    ui.edit("shaftsWeight", Number(shaftsSnap.weight.toFixed(2)));

    // Optical Lens Flare (Takram Halo & Glare)
    const lf = renderer?.lensFlare ?? DEFAULT_LENS_FLARE_SETTINGS;
    ui.edit("lensFlareEnabled", lf.enabled);
    ui.edit("lensHaloIntensity", Number(lf.haloIntensity.toFixed(2)));
    ui.edit("lensGlareIntensity", Number(lf.glareIntensity.toFixed(2)));
    ui.edit("lensGhostIntensity", Number(lf.ghostIntensity.toFixed(2)));
    ui.edit("lensHaloRadius", Number(lf.haloRadius.toFixed(2)));
    ui.edit("lensHaloThickness", Number(lf.haloThickness.toFixed(2)));
    ui.edit("lensChromaticAberration", Number(lf.chromaticAberration.toFixed(3)));

    // Volumetric Clouds & Cirrus
    const cs = cloudSnap ?? def.clouds;
    ui.edit("cloudsEnabled", snap.controls.cloudsEnabled);
    ui.edit("cloudQuality", snap.controls.cloudQuality);
    ui.edit("cloudCoverage", Number(cs.coverage.toFixed(2)));
    ui.edit("cloudType", Number(cs.cloudType.toFixed(2)));
    ui.edit("cloudBaseAltitude", Math.round(cs.cloudBaseAltitude));
    ui.edit("cloudThickness", Math.round(cs.cloudThickness));
    ui.edit("cloudDensityScale", Number(cs.densityScale.toFixed(3)));
    ui.edit("cloudShapeScale", Math.round(cs.shapeScale));
    ui.edit("cloudDetailScale", Math.round(cs.detailScale));
    ui.edit("cloudErosion", Number(cs.erosionStrength.toFixed(2)));
    ui.edit("cloudCurl", Number(cs.curlStrength.toFixed(2)));
    ui.edit("cloudPhaseG", Number(cs.phaseG.toFixed(2)));
    ui.edit("cloudMsBoost", Number(cs.multiScatterBoost.toFixed(2)));
    ui.edit("cloudMsExtinction", Number(cs.multiScatterExtinction.toFixed(2)));
    ui.edit("cloudAmbientGround", Number(cs.ambientGroundMultiplier.toFixed(2)));
    ui.edit("cloudGroundBounce", Number(cs.groundBounceScale.toFixed(2)));
    ui.edit("cloudSelfShadowDist", Math.round(cs.selfShadowDistance ?? def.clouds.selfShadowDistance));
    ui.edit("cloudWeatherTile", Math.round(cs.weatherTileMeters));
    ui.edit("cirrusCoverage", Number(cs.cirrusCoverage.toFixed(2)));
    ui.edit("cirrusAltitude", Math.round(cloudSnap?.cirrusAltitude ?? 9500));

    // Precipitation
    ui.edit("precipitationEnabled", snap.controls.precipitationEnabled);
    ui.edit("precipitationQuality", snap.controls.precipitationQuality);
    ui.edit("precipitationType", snap.controls.precipitationType ?? "preset");
    ui.edit("precipitationIntensity", Number(snap.precipitation.intensity.toFixed(2)));
    ui.edit("dropletSize", Number(snap.precipitation.dropletSize.toFixed(2)));
    ui.edit("streakLength", Number(snap.precipitation.streakLength.toFixed(2)));

    // Surface Weather (W7)
    ui.edit("surfaceWeatherEnabled", snap.controls.surfaceWeatherEnabled);
    ui.edit("surfaceWetness", Number(snap.surface.wetness.toFixed(2)));
    ui.edit("surfacePuddleLevel", Number(snap.surface.puddleLevel.toFixed(2)));
    ui.edit(
      "surfaceRippleIntensity",
      Number(
        (
          snap.surfaceTuning.rippleIntensity ??
          (snap.precipitation.type === "rain" ? snap.precipitation.intensity : 0)
        ).toFixed(2)
      )
    );
    ui.edit("surfaceSnowAccumulation", Number(snap.surface.snowAccumulation.toFixed(2)));
    ui.edit("surfaceSnowSlopeThreshold", Number(snap.surfaceTuning.snowSlopeThreshold.toFixed(2)));
    ui.edit("surfacePorosity", Number(snap.surfaceTuning.porosityDefault.toFixed(2)));
    ui.edit("surfaceSparkle", Number(snap.surfaceTuning.sparkleIntensity.toFixed(2)));

    // Lightning (W6)
    ui.edit("lightningEnabled", snap.controls.lightningEnabled);
    ui.edit("lightningFrequency", Number(snap.lightning.frequency.toFixed(2)));
    ui.edit("lightningAntiBlackout", snap.controls.exposureHoldEnabled);

    // Global Wind
    ui.edit("windSpeed", snap.controls.windSpeed ?? def.wind.speedMetersPerSecond);
    ui.edit("windDirectionDeg", snap.controls.windDirectionDeg ?? def.wind.directionDeg);
    ui.edit("windGustStrength", (userOverrides.wind.gustStrength as number | undefined) ?? def.wind.gustStrength);
    ui.edit("windGustFreq", (userOverrides.wind.gustFrequencyHz as number | undefined) ?? def.wind.gustFrequencyHz);
    syncingUi = false;
  }

  function applyShowcasePreset(presetId: WeatherPresetId, moveCamera = true, syncTime = true): void {
    const mapping = SHOWCASE_PRESETS.find((m) => m.preset === presetId);
    userOverrides = emptyOverrides();
    userFogLocalLightingOverride = undefined;
    userFogColorOverride = undefined;
    userFogVisKmOverride = undefined;
    userRayleighScale = undefined;
    userOzoneScale = undefined;
    if (mapping) {
      userOverrides.fog.froxelMaxDistance = mapping.froxelMaxDistance;
    }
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
    scene.weather.setPreset(presetId, { syncTimeOfDay: syncTime, syncSurface: true });
    if (syncTime && mapping) {
      scene.weather.setTimeOfDay(mapping.timeOfDay);
    }
    localMistEnabled = mapping?.localMist ?? false;
    localMistDensity = mapping?.localMistDensity ?? 0.75;
    publishAllOverrides();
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
      bloomEnabled: renderer?.bloom_enabled ?? true,
      lensFlareEnabled: renderer?.lens_flare_enabled ?? false,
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
    if (syncingUi) {
      return;
    }
    fn();
  };

  // --- Scene & camera bindings ---
  ui.onChange("camera", guard(() => applyCameraPose(ui.value("camera") as CameraPoseId)));
  ui.onChange("groundGridSpacing", guard(() => {
    setGroundGridSpacing(ui.value("groundGridSpacing") === "10" ? 10 : 1);
  }));
  ui.onChange("localMistEnabled", guard(() => {
    localMistEnabled = ui.flag("localMistEnabled");
    publishAllOverrides();
  }));
  ui.onChange("localMistDensity", guard(() => {
    localMistDensity = ui.number("localMistDensity");
    publishAllOverrides();
  }));

  // --- Weather State Machine bindings ---
  ui.onChange("preset", guard(() => {
    dayCycle = false;
    scene.weather.configure({ timeSpeed: 0 });
    applyShowcasePreset(ui.value("preset") as WeatherPresetId, true, true);
  }));
  ui.onChange("timeOfDay", guard(() => {
    scene.weather.setAstronomy({ override: null });
    scene.weather.setTimeOfDay(ui.number("timeOfDay"));
    publishAllOverrides();
  }));
  ui.onChange("dayCycle", guard(() => {
    dayCycle = ui.flag("dayCycle");
    scene.weather.configure({ timeSpeed: dayCycle ? 1440 : 0 });
  }));
  ui.onAction("resetPresetOverrides", () => {
    applyShowcasePreset(scene.weather.preset, false, false);
  });
  ui.onAction("disableAllWeather", () => {
    localMistEnabled = false;
    userOverrides = emptyOverrides();
    scene.weather.disableWeatherEffects();
    syncLocalEffects(false, 0);
    syncUiFromWeather();
  });

  // --- Atmosphere Optics bindings ---
  ui.onChange("rayleighScale", guard(() => {
    const s = ui.number("rayleighScale");
    userRayleighScale = s;
    userOverrides.atmosphere = {
      ...userOverrides.atmosphere,
      rayleighScattering: [0.005802 * s, 0.013558 * s, 0.0331 * s]
    };
    publishAllOverrides();
  }));
  ui.onChange("hazeTurbidity", guard(() => {
    scene.weather.configure({ hazeTurbidity: ui.number("hazeTurbidity") });
  }));
  ui.onChange("ozoneScale", guard(() => {
    const s = ui.number("ozoneScale");
    userOzoneScale = s;
    userOverrides.atmosphere = {
      ...userOverrides.atmosphere,
      ozoneAbsorption: [0.00065 * s, 0.001881 * s, 0.000085 * s]
    };
    publishAllOverrides();
  }));
  ui.onChange("sunStrength", guard(() => {
    userOverrides.sunStrength = ui.number("sunStrength");
    publishAllOverrides();
  }));
  ui.onChange("skyLuminanceScale", guard(() => {
    userOverrides.skyLuminanceScale = ui.number("skyLuminanceScale");
    publishAllOverrides();
  }));

  // --- Exponential Height Fog bindings ---
  ui.onChange("fogEnabled", guard(() => {
    scene.weather.configure({ fogEnabled: ui.flag("fogEnabled") });
    publishAllOverrides();
  }));
  ui.onChange("fogColor", guard(() => {
    userFogColorOverride = hexToLinearRgb(ui.value("fogColor"));
    syncFogScatteringFromOverrides();
    publishAllOverrides();
  }));
  ui.onChange("fogInscatterColor", guard(() => {
    userOverrides.fog.inscatterColor = hexToLinearRgb(ui.value("fogInscatterColor"));
    publishAllOverrides();
  }));
  ui.onChange("fogEmissiveColor", guard(() => {
    const lin = hexToLinearRgb(ui.value("fogEmissiveColor"));
    userOverrides.fog.emissiveColor = [
      lin[0] * FOG_EMISSIVE_UI_SCALE,
      lin[1] * FOG_EMISSIVE_UI_SCALE,
      lin[2] * FOG_EMISSIVE_UI_SCALE
    ];
    publishAllOverrides();
  }));
  ui.onChange("fogVisibilityKm", guard(() => {
    userFogVisKmOverride = Math.max(0.2, ui.number("fogVisibilityKm"));
    syncFogScatteringFromOverrides();
    publishAllOverrides();
  }));
  const bindFogNum = <K extends keyof HeightFogSettings>(uiKey: string, fogKey: K) => {
    ui.onChange(uiKey, guard(() => {
      userOverrides.fog[fogKey] = ui.number(uiKey) as HeightFogSettings[K];
      publishAllOverrides();
    }));
  };
  bindFogNum("fogBaseHeight", "baseHeight");
  bindFogNum("fogHeightFalloff", "heightFalloff");
  bindFogNum("fogSecondDensity", "secondDensity");
  bindFogNum("fogSecondBaseHeight", "secondBaseHeight");
  bindFogNum("fogSecondHeightFalloff", "secondHeightFalloff");
  bindFogNum("fogStartDistance", "startDistance");
  ui.onChange("fogMaxDistance", guard(() => {
    userOverrides.fog.maxDistance = Math.max(500, ui.number("fogMaxDistance") * 1000.0);
    publishAllOverrides();
  }));
  bindFogNum("fogMaxOpacity", "maxOpacity");
  bindFogNum("fogPhaseG", "g");
  bindFogNum("fogInscatterExponent", "inscatterExponent");
  bindFogNum("fogSkyContribution", "skyContribution");

  // --- 3D Froxel Volumetric Fog bindings ---
  ui.onChange("froxelEnabled", guard(() => {
    scene.weather.configure({ froxelEnabled: ui.flag("froxelEnabled") });
    publishAllOverrides();
  }));
  ui.onChange("fogQuality", guard(() => {
    scene.weather.configure({ fogQuality: ui.value("fogQuality") as ShowcaseFogQuality });
  }));
  bindFogNum("froxelNear", "froxelNear");
  bindFogNum("froxelMaxDistance", "froxelMaxDistance");
  bindFogNum("fogTemporalBlend", "temporalBlend");
  bindFogNum("fogNoiseStrength", "noiseStrength");
  bindFogNum("fogNoiseScale", "noiseScale");
  ui.onChange("fogSpatialFilter", guard(() => {
    userOverrides.fog.spatialFilter = ui.flag("fogSpatialFilter");
    publishAllOverrides();
  }));
  ui.onChange("fogShadows", guard(() => {
    userOverrides.fog.shadows = ui.flag("fogShadows");
    publishAllOverrides();
  }));
  ui.onChange("fogLocalLighting", guard(() => {
    userFogLocalLightingOverride = ui.flag("fogLocalLighting");
    publishAllOverrides();
  }));

  // --- Light Shafts bindings ---
  ui.onChange("lightShaftsEnabled", guard(() => {
    const enabled = ui.flag("lightShaftsEnabled");
    scene.weather.configure({ lightShaftsEnabled: enabled });
    userOverrides.lightShafts = { ...userOverrides.lightShafts, enabled };
    publishAllOverrides();
  }));
  const bindShaftNum = <K extends keyof ShowcaseLightShaftOverrides>(uiKey: string, shaftKey: K) => {
    ui.onChange(uiKey, guard(() => {
      userOverrides.lightShafts = {
        ...userOverrides.lightShafts,
        [shaftKey]: ui.number(uiKey) as ShowcaseLightShaftOverrides[K]
      };
      publishAllOverrides();
    }));
  };
  bindShaftNum("shaftsIntensity", "intensity");
  bindShaftNum("shaftsDecay", "decay");
  bindShaftNum("shaftsDensity", "density");
  bindShaftNum("shaftsWeight", "weight");

  // --- Optical Lens Flare bindings ---
  ui.onChange("lensFlareEnabled", guard(() => {
    renderer?.setLensFlare({ enabled: ui.flag("lensFlareEnabled") });
  }));
  const bindLensNum = <K extends Exclude<keyof LensFlareSettings, "enabled">>(
    uiKey: string,
    lfKey: K
  ) => {
    ui.onChange(uiKey, guard(() => {
      renderer?.setLensFlare({ [lfKey]: ui.number(uiKey) });
    }));
  };
  bindLensNum("lensHaloIntensity", "haloIntensity");
  bindLensNum("lensGlareIntensity", "glareIntensity");
  bindLensNum("lensGhostIntensity", "ghostIntensity");
  bindLensNum("lensHaloRadius", "haloRadius");
  bindLensNum("lensHaloThickness", "haloThickness");
  bindLensNum("lensChromaticAberration", "chromaticAberration");

  // --- Volumetric Clouds & Cirrus bindings ---
  ui.onChange("cloudsEnabled", guard(() => {
    scene.weather.configure({ cloudsEnabled: ui.flag("cloudsEnabled") });
  }));
  ui.onChange("cloudQuality", guard(() => {
    scene.weather.configure({ cloudQuality: ui.value("cloudQuality") as CloudQuality });
  }));
  ui.onChange("cloudCoverage", guard(() => {
    scene.weather.configure({ cloudCoverage: ui.number("cloudCoverage") });
  }));
  ui.onChange("cloudType", guard(() => {
    scene.weather.configure({ cloudType: ui.number("cloudType") });
  }));
  ui.onChange("cirrusCoverage", guard(() => {
    scene.weather.configure({ cirrusCoverage: ui.number("cirrusCoverage") });
  }));
  const bindCloudNum = <K extends keyof Omit<PhysicalWeatherSnapshot, "revision" | "field">>(
    uiKey: string,
    cloudKey: K
  ) => {
    ui.onChange(uiKey, guard(() => {
      userOverrides.clouds[cloudKey] = ui.number(uiKey) as Omit<PhysicalWeatherSnapshot, "revision" | "field">[K];
      publishAllOverrides();
    }));
  };
  bindCloudNum("cloudBaseAltitude", "cloudBaseAltitude");
  bindCloudNum("cloudThickness", "cloudThickness");
  bindCloudNum("cloudDensityScale", "densityScale");
  bindCloudNum("cloudShapeScale", "shapeScale");
  bindCloudNum("cloudDetailScale", "detailScale");
  bindCloudNum("cloudErosion", "erosionStrength");
  bindCloudNum("cloudCurl", "curlStrength");
  bindCloudNum("cloudPhaseG", "phaseG");
  bindCloudNum("cloudMsBoost", "multiScatterBoost");
  bindCloudNum("cloudMsExtinction", "multiScatterExtinction");
  bindCloudNum("cloudAmbientGround", "ambientGroundMultiplier");
  bindCloudNum("cloudGroundBounce", "groundBounceScale");
  bindCloudNum("cloudSelfShadowDist", "selfShadowDistance");
  bindCloudNum("cloudWeatherTile", "weatherTileMeters");
  bindCloudNum("cirrusAltitude", "cirrusAltitude");

  // --- Precipitation bindings ---
  ui.onChange("precipitationEnabled", guard(() => {
    scene.weather.configure({ precipitationEnabled: ui.flag("precipitationEnabled") });
  }));
  ui.onChange("precipitationQuality", guard(() => {
    scene.weather.configure({
      precipitationQuality: ui.value("precipitationQuality") as PrecipitationQuality
    });
  }));
  ui.onChange("precipitationType", guard(() => {
    const val = ui.value("precipitationType");
    scene.weather.configure({
      precipitationType: val === "preset" ? undefined : (val as PrecipitationType)
    });
  }));
  ui.onChange("precipitationIntensity", guard(() => {
    scene.weather.configure({ precipitationIntensity: ui.number("precipitationIntensity") });
  }));
  ui.onChange("dropletSize", guard(() => {
    scene.weather.configure({ dropletSize: ui.number("dropletSize") });
  }));
  ui.onChange("streakLength", guard(() => {
    scene.weather.configure({ streakLength: ui.number("streakLength") });
  }));

  // --- Surface Weather (W7) bindings ---
  ui.onChange("surfaceWeatherEnabled", guard(() => {
    scene.weather.configure({ surfaceWeatherEnabled: ui.flag("surfaceWeatherEnabled") });
  }));
  ui.onChange("surfaceWetness", guard(() => {
    scene.weather.setInertiaState({ wetness: ui.number("surfaceWetness") });
  }));
  ui.onChange("surfacePuddleLevel", guard(() => {
    scene.weather.setInertiaState({ puddleLevel: ui.number("surfacePuddleLevel") });
  }));
  ui.onChange("surfaceRippleIntensity", guard(() => {
    userOverrides.surface = { ...userOverrides.surface, rippleIntensity: ui.number("surfaceRippleIntensity") };
    publishAllOverrides();
  }));
  ui.onChange("surfaceSnowAccumulation", guard(() => {
    scene.weather.setInertiaState({ snowAccumulation: ui.number("surfaceSnowAccumulation") });
  }));
  ui.onChange("surfaceSnowSlopeThreshold", guard(() => {
    userOverrides.surface = { ...userOverrides.surface, snowSlopeThreshold: ui.number("surfaceSnowSlopeThreshold") };
    publishAllOverrides();
  }));
  ui.onChange("surfacePorosity", guard(() => {
    userOverrides.surface = { ...userOverrides.surface, porosityDefault: ui.number("surfacePorosity") };
    publishAllOverrides();
  }));
  ui.onChange("surfaceSparkle", guard(() => {
    userOverrides.surface = { ...userOverrides.surface, sparkleIntensity: ui.number("surfaceSparkle") };
    publishAllOverrides();
  }));

  // --- Lightning (W6) bindings ---
  ui.onChange("lightningEnabled", guard(() => {
    scene.weather.configure({ lightningEnabled: ui.flag("lightningEnabled") });
  }));
  ui.onChange("lightningFrequency", guard(() => {
    scene.weather.configure({ lightningFrequency: ui.number("lightningFrequency") });
  }));
  ui.onChange("lightningAntiBlackout", guard(() => {
    scene.weather.configure({ exposureHoldEnabled: ui.flag("lightningAntiBlackout") });
  }));
  ui.onAction("triggerSheetLightning", () => {
    scene.weather.triggerLightning({ type: "sheet" });
  });
  ui.onAction("triggerBoltLightning", () => {
    scene.weather.triggerLightning({ type: "cloud-to-ground" });
  });

  // --- Global Wind bindings ---
  ui.onChange("windSpeed", guard(() => {
    scene.weather.configure({ windSpeed: ui.number("windSpeed") });
  }));
  ui.onChange("windDirectionDeg", guard(() => {
    scene.weather.configure({ windDirectionDeg: ui.number("windDirectionDeg") });
  }));
  ui.onChange("windGustStrength", guard(() => {
    userOverrides.wind = { ...userOverrides.wind, gustStrength: ui.number("windGustStrength") };
    publishAllOverrides();
  }));
  ui.onChange("windGustFreq", guard(() => {
    userOverrides.wind = { ...userOverrides.wind, gustFrequencyHz: ui.number("windGustFreq") };
    publishAllOverrides();
  }));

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
      dayCycle = false;
      scene.weather.configure({ timeSpeed: 0 });
      applyShowcasePreset(id, true, syncTime);
    },
    transitionTo: (id, durationSeconds = 3.0) => {
      scene.weather.transitionTo(id, durationSeconds);
      publishAllOverrides();
      syncUiFromWeather();
    },
    setTimeOfDay: (hours) => {
      scene.weather.setAstronomy({ override: null });
      scene.weather.setTimeOfDay(hours);
      publishAllOverrides();
      syncUiFromWeather();
    },
    setMood: (id) => {
      const mapped = LEGACY_MOOD_MAP[id] ?? (id as WeatherPresetId);
      dayCycle = false;
      scene.weather.configure({ timeSpeed: 0 });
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
      syncUiFromWeather();
    },
    setFogActive: (active) => {
      scene.weather.configure({ fogEnabled: active, lightShaftsEnabled: active });
      publishAllOverrides();
      syncUiFromWeather();
    },
    setFogOverrides: (overrides) => {
      const { visibilityKm, fogColor, ...rest } = overrides;
      if (visibilityKm !== undefined) {
        userFogVisKmOverride = Math.max(0.2, visibilityKm);
      }
      if (fogColor !== undefined) {
        userFogColorOverride = [...fogColor] as readonly [number, number, number];
      }
      if (visibilityKm !== undefined || fogColor !== undefined) {
        syncFogScatteringFromOverrides();
      }
      if (rest.localLighting !== undefined) {
        userFogLocalLightingOverride = rest.localLighting;
      }
      Object.assign(userOverrides.fog, rest);
      publishAllOverrides();
      syncUiFromWeather();
    },
    setLightShaftsOverrides: (overrides) => {
      userOverrides.lightShafts = { ...userOverrides.lightShafts, ...overrides };
      publishAllOverrides();
      syncUiFromWeather();
    },
    setLensFlare: (overrides) => {
      const updated = renderer?.setLensFlare(overrides) ?? DEFAULT_LENS_FLARE_SETTINGS;
      syncUiFromWeather();
      return updated;
    },
    setCloudsActive: (active) => {
      scene.weather.configure({ cloudsEnabled: active });
      syncUiFromWeather();
    },
    setCloudQuality: (quality) => {
      scene.weather.configure({ cloudQuality: quality });
      syncUiFromWeather();
    },
    setCloudCoverage: (coverage) => {
      scene.weather.configure({ cloudCoverage: coverage });
      syncUiFromWeather();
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
      syncUiFromWeather();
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
        userOverrides.surface = {
          ...userOverrides.surface,
          ...(options.rippleIntensity !== undefined ? { rippleIntensity: options.rippleIntensity } : {}),
          ...(options.snowSlopeThreshold !== undefined ? { snowSlopeThreshold: options.snowSlopeThreshold } : {}),
          ...(options.porosityDefault !== undefined ? { porosityDefault: options.porosityDefault } : {}),
          ...(options.sparkleIntensity !== undefined ? { sparkleIntensity: options.sparkleIntensity } : {})
        };
        publishAllOverrides();
      }
      syncUiFromWeather();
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
      syncUiFromWeather();
    },
    triggerLightning: (options) => scene.weather.triggerLightning(options),
    resetLightning: () => {
      scene.weather.resetLightning();
      syncUiFromWeather();
    },
    disableAllWeather: () => {
      localMistEnabled = false;
      userOverrides = emptyOverrides();
      scene.weather.disableWeatherEffects();
      syncLocalEffects(false, 0);
      syncUiFromWeather();
    },
    setCinemaMode: (on) => {
      ui.panel.setVisible(!on);
      ui.panel.element.style.display = on ? "none" : "";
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

  // Full production stack: FSR3 + Temporal Jitter + Firefly-clamped Bloom + VSM + SSSR + 24h Auto-Exposure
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
    renderer.setLensFlare({ enabled: true });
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
      modules: ["vsm", "sssr"],
      physicalSky: true,
      nativeBaseline: false,
      resetCamera: () => applyCameraPose(activeCamera),
      release: dispose,
      report: readTelemetry,
      sky: {
        azimuth: () => scene.weather.snapshot().astronomy.sunAzimuthDeg,
        elevation: () => scene.weather.snapshot().astronomy.sunElevationDeg,
        direction: (azimuth, elevation) => {
          scene.weather.setAstronomy({ override: { sunAzimuthDeg: azimuth, sunElevationDeg: elevation } });
          publishAllOverrides();
        }
      },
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
      scene.weather.update(dt);
      if (dayCycle) {
        publishAllOverrides();
      }
      updateGroundSafeOrbitLimit();
      orbit.update();
      enforceCameraAboveGround();

      try {
        renderer.render(scene, camera, dt);
        renderedFrames++;
      } catch {
        gpuErrorCount++;
      }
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

  window.addEventListener("beforeunload", dispose);
}

void main();
