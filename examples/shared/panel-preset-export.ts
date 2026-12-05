import type {
  FirstPersonControls,
  HeightFogSettings,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  WeatherPhysicalOverrides
} from "../../engine/src/index.ts";
import type { PanelDirectory } from "./panel-layout.ts";

export type PresetSettingValue = string | number | boolean;

export interface BoundSettingEntry {
  readonly directory: PanelDirectory;
  readonly groupPath: string;
  readonly label: string;
  initialValue: PresetSettingValue;
  readonly read: () => PresetSettingValue;
}

export interface ChangedSettingEntry {
  readonly value: PresetSettingValue;
  readonly initial: PresetSettingValue;
}

export interface PanelSettingsSnapshot {
  readonly changedCount: number;
  readonly changed: Record<string, ChangedSettingEntry>;
  readonly panel: Record<string, Record<string, PresetSettingValue>>;
}

export interface CameraPresetSnapshot {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly forward: readonly [number, number, number];
  readonly fovDegrees: number;
  readonly near: number;
  readonly far: number;
  readonly controlsType: "orbit" | "first-person" | "none";
  readonly controls?: Record<string, number | boolean>;
}

export interface WeatherOverrideSnapshot {
  readonly dayCycle: boolean;
  readonly overrides: WeatherPhysicalOverrides;
  readonly fogVisibilityKm?: number;
  readonly fogColor?: readonly [number, number, number];
}

export interface ScenePresetExportInput {
  readonly example: string;
  readonly title?: string;
  readonly url?: string;
  readonly now?: Date;
  readonly camera?: PerspectiveCamera;
  readonly controls?: OrbitControls | FirstPersonControls;
  readonly renderer?: Renderer;
  readonly scene?: Scene;
  readonly toneMapping?: string;
  readonly presentationExposureEv?: number;
  readonly weatherOverrides?: WeatherOverrideSnapshot;
  readonly uiControls?: Record<string, PresetSettingValue>;
  readonly panelSnapshot?: PanelSettingsSnapshot;
}

export interface ScenePresetExportPayload {
  readonly schema: "eengine-scene-preset-v1";
  readonly example: string;
  readonly title?: string;
  readonly url?: string;
  readonly exportedAt: string;
  readonly camera?: CameraPresetSnapshot;
  readonly changedCount: number;
  readonly changed: Record<string, ChangedSettingEntry>;
  readonly engine: {
    readonly output?: Record<string, unknown>;
    readonly geometry?: Record<string, unknown>;
    readonly lighting?: Record<string, unknown>;
    readonly exposure?: Record<string, unknown>;
    readonly postProcess?: unknown;
    readonly environment?: Record<string, unknown>;
    readonly weather?: Record<string, unknown>;
  };
  readonly controls?: Record<string, PresetSettingValue>;
  readonly panel?: Record<string, Record<string, PresetSettingValue>>;
}

function roundNum(value: number, digits = 5): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundVec3(x: number, y: number, z: number, digits = 4): readonly [number, number, number] {
  return [roundNum(x, digits), roundNum(y, digits), roundNum(z, digits)];
}

function valuesEqual(a: PresetSettingValue, b: PresetSettingValue): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= 1e-6;
  }
  return Object.is(a, b);
}

function cloneJsonSafe<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "number") return (Number.isFinite(value) ? value : 0) as T;
  if (typeof value !== "object") return value;
  if (ArrayBuffer.isView(value)) {
    return Array.from(value as unknown as ArrayLike<number>, (n) => roundNum(Number(n), 5)) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonSafe(item)) as unknown as T;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "function" || entry === undefined) continue;
    result[key] = cloneJsonSafe(entry);
  }
  return result as T;
}

function nonEmptyRecord<T extends Record<string, unknown>>(obj: T | undefined): T | undefined {
  if (!obj) return undefined;
  return Object.keys(obj).length > 0 ? obj : undefined;
}

export function formatPresetFilename(exampleId: string, now: Date = new Date()): string {
  const safeId = exampleId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "scene";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${safeId}-preset-${stamp}.json`;
}

export function collectPanelSettingsSnapshot(
  entries: readonly BoundSettingEntry[]
): PanelSettingsSnapshot {
  const panel: Record<string, Record<string, PresetSettingValue>> = {};
  const changed: Record<string, ChangedSettingEntry> = {};
  let changedCount = 0;

  for (const entry of entries) {
    let current: PresetSettingValue;
    try {
      current = entry.read();
    } catch {
      continue;
    }
    const normalized = typeof current === "number" ? roundNum(current, 5) : current;
    const normalizedInitial =
      typeof entry.initialValue === "number" ? roundNum(entry.initialValue, 5) : entry.initialValue;
    const bucket = (panel[entry.groupPath] ??= {});
    bucket[entry.label] = normalized;

    if (!valuesEqual(normalized, normalizedInitial)) {
      changed[`${entry.groupPath}/${entry.label}`] = {
        value: normalized,
        initial: normalizedInitial
      };
      changedCount++;
    }
  }

  return { changedCount, changed, panel };
}

export function extractCameraPreset(
  camera: PerspectiveCamera,
  controls?: OrbitControls | FirstPersonControls
): CameraPresetSnapshot {
  const pos = roundVec3(camera.position.x, camera.position.y, camera.position.z, 4);
  // EEngine cameras look along local +Z (column 2 of column-major worldMatrix).
  const m = camera.worldMatrix;
  let fx = m[8] ?? 0;
  let fy = m[9] ?? 0;
  let fz = m[10] ?? 1;
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen > 1e-6) {
    fx /= fLen;
    fy /= fLen;
    fz /= fLen;
  } else {
    fx = 0;
    fy = 0;
    fz = 1;
  }
  const forward = roundVec3(fx, fy, fz, 5);

  if (controls && "target" in controls) {
    const t = controls.target;
    return {
      position: pos,
      target: roundVec3(t.x, t.y, t.z, 4),
      forward,
      fovDegrees: roundNum(camera.fovDegrees, 2),
      near: roundNum(camera.near, 4),
      far: roundNum(camera.far, 2),
      controlsType: "orbit",
      controls: {
        enableDamping: controls.enableDamping,
        dampingFactor: roundNum(controls.dampingFactor, 4),
        rotateSpeed: roundNum(controls.rotateSpeed, 3)
      }
    };
  }

  const defaultDist = 10;
  const target = roundVec3(
    camera.position.x + fx * defaultDist,
    camera.position.y + fy * defaultDist,
    camera.position.z + fz * defaultDist,
    4
  );

  if (controls) {
    return {
      position: pos,
      target,
      forward,
      fovDegrees: roundNum(camera.fovDegrees, 2),
      near: roundNum(camera.near, 4),
      far: roundNum(camera.far, 2),
      controlsType: "first-person",
      controls: {
        movementSpeed: roundNum(controls.movementSpeed, 3),
        lookSpeed: roundNum(controls.lookSpeed, 3),
        dampingFactor: roundNum(controls.dampingFactor, 4),
        autoForward: controls.autoForward
      }
    };
  }

  return {
    position: pos,
    target,
    forward,
    fovDegrees: roundNum(camera.fovDegrees, 2),
    near: roundNum(camera.near, 4),
    far: roundNum(camera.far, 2),
    controlsType: "none"
  };
}

function cleanWeatherOverrides(
  raw: WeatherOverrideSnapshot | undefined
): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const ov = raw.overrides;
  const nested: Record<string, unknown> = {};
  const atm = nonEmptyRecord(ov.atmosphere as Record<string, unknown> | undefined);
  const clouds = nonEmptyRecord(ov.clouds as Record<string, unknown> | undefined);
  const fog = nonEmptyRecord(ov.fog as Partial<HeightFogSettings> as Record<string, unknown> | undefined);
  const lightShafts = nonEmptyRecord(ov.lightShafts as Record<string, unknown> | undefined);
  const wind = nonEmptyRecord(ov.wind as Record<string, unknown> | undefined);
  const surface = nonEmptyRecord(ov.surface as Record<string, unknown> | undefined);
  if (atm) nested.atmosphere = cloneJsonSafe(atm);
  if (clouds) nested.clouds = cloneJsonSafe(clouds);
  if (fog) nested.fog = cloneJsonSafe(fog);
  if (lightShafts) nested.lightShafts = cloneJsonSafe(lightShafts);
  if (wind) nested.wind = cloneJsonSafe(wind);
  if (surface) nested.surface = cloneJsonSafe(surface);
  if (ov.sunStrength !== undefined) nested.sunStrength = roundNum(ov.sunStrength, 4);
  if (ov.skyLuminanceScale !== undefined) nested.skyLuminanceScale = roundNum(ov.skyLuminanceScale, 4);

  const out: Record<string, unknown> = {
    dayCycle: raw.dayCycle
  };
  if (raw.fogVisibilityKm !== undefined) out.fogVisibilityKm = roundNum(raw.fogVisibilityKm, 3);
  if (raw.fogColor !== undefined) {
    out.fogColor = roundVec3(raw.fogColor[0], raw.fogColor[1], raw.fogColor[2], 4);
  }
  if (Object.keys(nested).length > 0) out.overrides = nested;
  return out;
}

export function buildScenePresetExport(input: ScenePresetExportInput): ScenePresetExportPayload {
  const { renderer, scene, camera, controls } = input;
  const now = input.now ?? new Date();
  const panelSnap = input.panelSnapshot;

  const output = renderer
    ? {
        fsr3Enabled: renderer.fsr3_enabled,
        internalResolutionScale: roundNum(renderer.internal_resolution_scale, 3),
        temporalJitterEnabled: renderer.temporal_jitter_enabled,
        bloomEnabled: renderer.bloom_enabled,
        autoExposureEnabled: renderer.autoExposureEnabled,
        fixedExposure: roundNum(renderer.fixedExposure, 4),
        ...(input.presentationExposureEv !== undefined
          ? { presentationExposureEv: roundNum(input.presentationExposureEv, 3) }
          : {}),
        ...(input.toneMapping !== undefined ? { toneMapping: input.toneMapping } : {})
      }
    : undefined;

  const geometry = renderer
    ? {
        sseThreshold: roundNum(renderer.packed_visibility_sse_threshold, 3),
        hzbEnabled: renderer.packed_visibility_hzb_enabled,
        currentHzbLateRecheck: renderer.packed_visibility_current_hzb_late_recheck_enabled,
        motionSseScale: roundNum(renderer.packed_visibility_motion_sse_scale, 3),
        ...(scene
          ? {
              impostorSwitchPixels: roundNum(scene.impostorSwitchPixels, 2),
              impostorHysteresis: roundNum(scene.impostorHysteresis, 3),
              minInstancePixels: roundNum(scene.minInstancePixels, 2)
            }
          : {})
      }
    : undefined;

  const lighting =
    renderer || scene
      ? {
          ...(renderer
            ? {
                shadowVisibilityEnabled: renderer.shadowVisibilityEnabled,
                vsm: cloneJsonSafe(renderer.vsmSettings),
                ao: cloneJsonSafe(renderer.ambientOcclusionSettings),
                sssr: cloneJsonSafe(renderer.screenSpaceReflectionsSettings),
                gi: cloneJsonSafe(renderer.globalIlluminationSettings)
              }
            : {}),
          ...(scene?.contactShadows ? { contactShadows: cloneJsonSafe(scene.contactShadows) } : {})
        }
      : undefined;

  const exposure = renderer ? cloneJsonSafe(renderer.exposureSettings as unknown as Record<string, unknown>) : undefined;
  const postProcess = scene?.postProcess ? cloneJsonSafe(scene.postProcess.snapshot) : undefined;

  let environment: Record<string, unknown> | undefined;
  if (scene) {
    const env = scene.physical_environment;
    const vol = scene.volumetrics;
    const dirLights = scene.lights?.elements
      ?.filter((light) => (light as typeof light & { isDirectionalLight?: boolean }).isDirectionalLight)
      .map((light, index) => ({
        name: light.name || `DirectionalLight ${index + 1}`,
        intensity: roundNum(light.intensity, 4),
        color: roundVec3(light.color.r, light.color.g, light.color.b, 4)
      }));

    environment = {
      ...(env
        ? {
            physicalEnvironment: {
              solarEnabled: env.solarEnabled,
              sunDirectionWorld: cloneJsonSafe(env.sunDirectionWorld),
              sunIrradiance: cloneJsonSafe(env.sunIrradiance),
              skyLuminanceScale: roundNum(env.skyLuminanceScale, 4),
              skyIblScale: roundNum(env.skyIblScale, 4),
              aerialPerspectiveEnabled: env.aerialPerspectiveEnabled,
              optical: cloneJsonSafe(env.optical),
              wind: cloneJsonSafe(env.wind)
            }
          }
        : {}),
      ...(vol
        ? {
            volumetrics: {
              enabled: vol.enabled,
              lightShaftsEnabled: vol.lightShaftsEnabled,
              heightFog: cloneJsonSafe(vol.heightFog),
              lightShafts: cloneJsonSafe(vol.lightShafts)
            }
          }
        : {}),
      ...(renderer
        ? {
            clearSkyIbl: {
              updatesEnabled: renderer.physical_clear_sky_ibl_updates_enabled,
              probeSpacingMeters: cloneJsonSafe(renderer.physical_clear_sky_probe_spacing_meters)
            }
          }
        : {}),
      ...(dirLights && dirLights.length > 0 ? { directionalLights: dirLights } : {})
    };
  }

  let weather: Record<string, unknown> | undefined;
  if (scene?.weather) {
    const wSnap = scene.weather.snapshot();
    if (wSnap.enabled || input.weatherOverrides) {
      weather = {
        enabled: wSnap.enabled,
        preset: wSnap.preset,
        astronomyConfig: cloneJsonSafe(scene.weather.astronomyConfigSnapshot),
        astronomy: cloneJsonSafe(wSnap.astronomy),
        controls: cloneJsonSafe(wSnap.controls),
        surface: cloneJsonSafe(wSnap.surface),
        surfaceTuning: cloneJsonSafe(wSnap.surfaceTuning),
        precipitation: cloneJsonSafe(wSnap.precipitation),
        ...(cleanWeatherOverrides(input.weatherOverrides) ?? {})
      };
    }
  }

  return {
    schema: "eengine-scene-preset-v1",
    example: input.example,
    ...(input.title ? { title: input.title } : {}),
    ...(input.url ? { url: input.url } : {}),
    exportedAt: now.toISOString(),
    ...(camera ? { camera: extractCameraPreset(camera, controls) } : {}),
    changedCount: panelSnap?.changedCount ?? 0,
    changed: panelSnap?.changed ?? {},
    engine: {
      ...(output ? { output } : {}),
      ...(geometry ? { geometry } : {}),
      ...(lighting ? { lighting } : {}),
      ...(exposure ? { exposure } : {}),
      ...(postProcess !== undefined ? { postProcess } : {}),
      ...(environment ? { environment } : {}),
      ...(weather ? { weather } : {})
    },
    ...(input.uiControls && Object.keys(input.uiControls).length > 0 ? { controls: input.uiControls } : {}),
    ...(panelSnap && Object.keys(panelSnap.panel).length > 0 ? { panel: panelSnap.panel } : {})
  };
}
