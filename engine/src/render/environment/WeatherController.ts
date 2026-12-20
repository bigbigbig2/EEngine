/**
 * W4 Unified Weather State Machine (`Scene.weather`).
 *
 * Owned directly by Scene, disabled by default so existing manually configured scenes
 * and GPU oracles remain byte-for-byte unaffected until explicitly activated.
 *
 * Strictly enforces Anchor A1 per-channel change gating: steady-state update(dt) advances
 * simulation time and inertia without incrementing opticalRevision / triggering 4-LUT rebuilds.
 */
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import type {
  AtmosphereOpticalProfile,
  GlobalWindSnapshot,
  PhysicalEnvironmentInput,
} from "./PhysicalEnvironmentState.js";
import type { CloudQuality, PhysicalWeatherSnapshot } from "./PhysicalWeather.js";
import type { PrecipitationQuality } from "../../shaders/atmosphere/precipitation.js";
import {
  LightningDirector,
  type LightningBoltGeometry,
  type LightningEvent,
  type LightningEventListener,
  type LightningStrikeType,
  type LightningTriggerOptions,
} from "./LightningDirector.js";
import {
  WEATHER_PRESETS,
  blendWeatherPresets,
  type PrecipitationType,
  type Vec3Tuple,
  type WeatherPresetDefinition,
  type WeatherPresetId,
} from "./WeatherPresets.js";
import type {
  FroxelFogQuality,
  HeightFogSettings,
  LightShaftSettings,
  SceneVolumetrics,
} from "../../scene/Scene.js";
import type { FoliageWindInput } from "../foliage/WindState.js";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EPS = 1e-5;

const BASE_RAYLEIGH: Vec3Tuple = Object.freeze([0.005802, 0.013558, 0.0331] as const);
const BASE_MIE_SCAT: Vec3Tuple = Object.freeze([0.003996, 0.003996, 0.003996] as const);
const BASE_MIE_EXT: Vec3Tuple = Object.freeze([0.00444, 0.00444, 0.00444] as const);
const BASE_OZONE: Vec3Tuple = Object.freeze([0.00065, 0.001881, 0.000085] as const);
const BALANCED_SUN_IRRADIANCE: Vec3Tuple = Object.freeze([1.474, 1.8504, 1.91198] as const);
const SNOW_GROUND_ALBEDO: Vec3Tuple = Object.freeze([0.84, 0.88, 0.94] as const);

export interface WeatherAstronomyOverride {
  readonly sunElevationDeg?: number;
  readonly sunAzimuthDeg?: number;
  readonly moonElevationDeg?: number;
  readonly moonAzimuthDeg?: number;
}

export interface WeatherAstronomyConfig {
  /** Observer latitude in degrees [-89, 89]. Default 35 deg (mid-latitude). */
  readonly latitudeDeg: number;
  /** Day of year [1, 365]. Default 172 (summer solstice). */
  readonly dayOfYear: number;
  /** World-space azimuth offset for North in degrees [0, 360) to align sunrise with architecture. */
  readonly northAzimuthDeg: number;
  /** Orbital hour offset between moon and sun [0, 24). Default 11.2 hours. */
  readonly moonOrbitalOffsetHours: number;
  /** Illuminated lunar fraction [0, 1]. Default 0.78 (waxing gibbous). */
  readonly moonPhase: number;
  /** Optional explicit elevation/azimuth override for deterministic shots. */
  readonly override: WeatherAstronomyOverride | null;
}

export interface WeatherAstronomySnapshot {
  readonly timeOfDay: number;
  readonly sunDirectionWorld: Vec3Tuple;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly moonDirectionWorld: Vec3Tuple;
  readonly moonElevationDeg: number;
  readonly moonAzimuthDeg: number;
  readonly daylightFactor: number;
  readonly nightFactor: number;
  readonly moonIntensity: number;
  readonly starIntensity: number;
}

export interface WeatherSurfaceState {
  readonly wetness: number;
  readonly puddleLevel: number;
  readonly snowAccumulation: number;
}

export interface WeatherSurfaceTuning {
  readonly snowSlopeThreshold: number;
  readonly puddleScale: number;
  readonly rippleIntensity?: number;
  readonly porosityDefault: number;
  readonly sparkleIntensity: number;
}

export interface WeatherPrecipitationState {
  readonly type: PrecipitationType;
  readonly intensity: number;
  readonly quality: PrecipitationQuality;
  readonly dropletSize: number;
  readonly streakLength: number;
}

export interface WeatherLightningState {
  readonly frequency: number;
  readonly activity: number;
  readonly active: boolean;
  readonly exposureHold: boolean;
  readonly strikeId: number;
  readonly strikeType: LightningStrikeType | null;
  readonly envelope: number;
  readonly fogFlashRgb: Vec3Tuple;
  readonly skyFlash: number;
  readonly activeBolt: LightningBoltGeometry | null;
  readonly lastEvent: LightningEvent | null;
}

export interface WeatherCoreControls {
  readonly cloudsEnabled: boolean;
  readonly cloudQuality: CloudQuality;
  readonly fogEnabled: boolean;
  readonly froxelEnabled: boolean;
  readonly fogQuality: FroxelFogQuality;
  readonly lightShaftsEnabled: boolean;
  readonly precipitationEnabled: boolean;
  readonly precipitationQuality: PrecipitationQuality;
  readonly surfaceWeatherEnabled: boolean;
  readonly lightningEnabled: boolean;
  readonly exposureHoldEnabled: boolean;
  /** Synchronize global weather wind (direction, speed, gust, clock) into Scene.wind for foliage (default true). */
  readonly syncFoliageWind?: boolean;
  readonly timeSpeed: number;
  // Optional ergonomic core overrides (undefined = follow active/blended preset)
  readonly cloudCoverage?: number;
  readonly cloudType?: number;
  readonly cirrusCoverage?: number;
  readonly fogDensity?: number;
  readonly hazeTurbidity?: number;
  readonly windSpeed?: number;
  readonly windDirectionDeg?: number;
  readonly precipitationType?: PrecipitationType;
  readonly precipitationIntensity?: number;
  readonly dropletSize?: number;
  readonly streakLength?: number;
  readonly lightningFrequency?: number;
}

export interface WeatherPhysicalOverrides {
  readonly atmosphere?: Partial<AtmosphereOpticalProfile>;
  readonly clouds?: Partial<Omit<PhysicalWeatherSnapshot, "revision" | "field">>;
  readonly fog?: Partial<HeightFogSettings>;
  readonly lightShafts?: Partial<LightShaftSettings>;
  readonly wind?: Partial<Omit<GlobalWindSnapshot, "revision">>;
  readonly surface?: Partial<WeatherSurfaceTuning>;
  readonly sunStrength?: number;
  readonly skyLuminanceScale?: number;
}

export interface WeatherTransitionSnapshot {
  readonly active: boolean;
  readonly from: WeatherPresetId;
  readonly to: WeatherPresetId;
  readonly progress: number;
  readonly durationSeconds: number;
}

export interface WeatherStateSnapshot {
  readonly enabled: boolean;
  readonly revision: number;
  readonly timeSeconds: number;
  readonly preset: WeatherPresetId;
  readonly astronomy: WeatherAstronomySnapshot;
  readonly precipitation: WeatherPrecipitationState;
  readonly lightning: WeatherLightningState;
  readonly surface: WeatherSurfaceState;
  readonly surfaceTuning: WeatherSurfaceTuning;
  readonly controls: WeatherCoreControls;
  readonly transition: WeatherTransitionSnapshot;
}

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) {
    return lo;
  }
  if (v > hi) {
    return hi;
  }
  return v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function wrapHours(h: number): number {
  const m = h % 24;
  return m < 0 ? m + 24 : m;
}

function wrapDeg(d: number): number {
  const m = d % 360;
  return m < 0 ? m + 360 : m;
}

function dirFromElAz(elDeg: number, azDeg: number): Vec3Tuple {
  const el = elDeg * DEG2RAD;
  const az = azDeg * DEG2RAD;
  const c = Math.cos(el);
  return Object.freeze([Math.sin(az) * c, Math.sin(el), Math.cos(az) * c] as const);
}

function computeCelestialAngles(
  timeOfDay: number,
  latitudeDeg: number,
  declinationDeg: number,
  northAzimuthDeg: number
): { elevationDeg: number; azimuthDeg: number } {
  const lat = latitudeDeg * DEG2RAD;
  const dec = declinationDeg * DEG2RAD;
  const hourAngle = (timeOfDay - 12.0) * 15.0 * DEG2RAD;

  const sinEl = clamp(
    Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(hourAngle),
    -1,
    1
  );
  const elRad = Math.asin(sinEl);
  const cosEl = Math.max(Math.cos(elRad), 1e-6);

  // Geographic azimuth measured clockwise from North: East=90, South=180, West=270.
  const sinAz = (-Math.cos(dec) * Math.sin(hourAngle)) / cosEl;
  const cosAz = (Math.sin(dec) - Math.sin(lat) * sinEl) / (Math.max(Math.cos(lat), 1e-6) * cosEl);
  const geoAzDeg = Math.atan2(sinAz, cosAz) * RAD2DEG;
  // Convert geographic North (-Z = 180 deg in EEngine sin(az)/cos(az) convention) plus scene offset
  const worldAzDeg = wrapDeg(180.0 - geoAzDeg + northAzimuthDeg);
  return {
    elevationDeg: elRad * RAD2DEG,
    azimuthDeg: worldAzDeg,
  };
}

/** Pure analytic 0-24h solar & lunar ephemeris (deterministic, continuous across horizon). */
export function evaluateWeatherAstronomy(
  timeOfDay: number,
  config: WeatherAstronomyConfig
): WeatherAstronomySnapshot {
  const t = wrapHours(timeOfDay);
  const sunDec = 23.44 * Math.sin(((2 * Math.PI) * (config.dayOfYear - 81)) / 365);
  const sunAngles = computeCelestialAngles(t, config.latitudeDeg, sunDec, config.northAzimuthDeg);

  const moonTime = wrapHours(t + config.moonOrbitalOffsetHours);
  const moonDec = -sunDec * 0.6 + 5.14 * Math.sin(((2 * Math.PI) * config.dayOfYear) / 27.32);
  const moonAngles = computeCelestialAngles(moonTime, config.latitudeDeg, moonDec, config.northAzimuthDeg);

  const ov = config.override;
  const sunElevationDeg = ov?.sunElevationDeg ?? sunAngles.elevationDeg;
  const sunAzimuthDeg = wrapDeg(ov?.sunAzimuthDeg ?? sunAngles.azimuthDeg);
  const moonElevationDeg = ov?.moonElevationDeg ?? moonAngles.elevationDeg;
  const moonAzimuthDeg = wrapDeg(ov?.moonAzimuthDeg ?? moonAngles.azimuthDeg);

  const sunDirectionWorld = dirFromElAz(sunElevationDeg, sunAzimuthDeg);
  const moonDirectionWorld = dirFromElAz(moonElevationDeg, moonAzimuthDeg);

  const daylightFactor = smoothstep(-6.0, 12.0, sunElevationDeg);
  const nightFactor = 1.0 - smoothstep(-12.0, 4.0, sunElevationDeg);
  const moonAbove = smoothstep(-2.0, 8.0, moonElevationDeg);
  const moonIntensity = nightFactor * moonAbove * (0.35 + 0.65 * config.moonPhase);
  const starIntensity = nightFactor * 2.2;

  return Object.freeze({
    timeOfDay: t,
    sunDirectionWorld,
    sunElevationDeg,
    sunAzimuthDeg,
    moonDirectionWorld,
    moonElevationDeg,
    moonAzimuthDeg,
    daylightFactor,
    nightFactor,
    moonIntensity,
    starIntensity,
  });
}

function approxEq(a: number, b: number, eps = EPS): boolean {
  return Math.abs(a - b) <= eps;
}

function approxArrEq(a: readonly number[] | undefined, b: readonly number[] | undefined, eps = EPS): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i]! - b[i]!) > eps) {
      return false;
    }
  }
  return true;
}

function shallowRecordChanged(
  prev: Record<string, unknown> | null,
  next: Record<string, unknown>
): boolean {
  if (prev === null) {
    return true;
  }
  const keys = Object.keys(next);
  if (keys.length !== Object.keys(prev).length) {
    return true;
  }
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const a = prev[k];
    const b = next[k];
    if (a === b) {
      continue;
    }
    if (typeof a === "number" && typeof b === "number") {
      if (!approxEq(a, b)) {
        return true;
      }
      continue;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (!approxArrEq(a, b)) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

export class WeatherController {
  private readonly environment: PhysicalEnvironmentInput;
  private readonly volumetrics: SceneVolumetrics;
  private readonly foliageWind: FoliageWindInput | null;

  private isEnabled = false;
  private revision = 0;
  private simTimeSeconds = 0;
  private timeOfDayHours = 13.5;

  private activePresetId: WeatherPresetId = "fairCumulus";
  private basePreset: WeatherPresetDefinition = WEATHER_PRESETS.fairCumulus;
  private transitionFromId: WeatherPresetId = "fairCumulus";
  private transitionToId: WeatherPresetId = "fairCumulus";
  private transitionFromDef: WeatherPresetDefinition = WEATHER_PRESETS.fairCumulus;
  private transitionToDef: WeatherPresetDefinition = WEATHER_PRESETS.fairCumulus;
  private transitionElapsed = 0;
  private transitionDuration = 0;

  private astronomyConfig: WeatherAstronomyConfig = Object.freeze({
    latitudeDeg: 35.0,
    dayOfYear: 305,
    northAzimuthDeg: 180.0,
    moonOrbitalOffsetHours: 12.2,
    moonPhase: 0.78,
    override: null,
  });

  private coreControls: WeatherCoreControls = Object.freeze({
    cloudsEnabled: true,
    cloudQuality: "balanced",
    fogEnabled: true,
    froxelEnabled: true,
    fogQuality: "balanced",
    lightShaftsEnabled: true,
    precipitationEnabled: true,
    precipitationQuality: "balanced",
    surfaceWeatherEnabled: true,
    lightningEnabled: true,
    exposureHoldEnabled: true,
    syncFoliageWind: true,
    timeSpeed: 0,
  });

  private readonly lightningDirector = new LightningDirector();

  private overrides: WeatherPhysicalOverrides | null = null;
  private surfaceState: WeatherSurfaceState = Object.freeze({
    wetness: 0,
    puddleLevel: 0,
    snowAccumulation: 0,
  });

  // A1 per-channel publication caches (prevent spurious LUT / fog / cloud revision bumps)
  private publishedSource = false;
  private lastOptical: Record<string, unknown> | null = null;
  private lastCelestial: Record<string, unknown> | null = null;
  private lastSun: Record<string, unknown> | null = null;
  private lastWind: Record<string, unknown> | null = null;
  private lastFoliageWind: Record<string, unknown> | null = null;
  private lastFoliageWindTime = NaN;
  private lastClouds: Record<string, unknown> | null = null;
  private lastFog: Record<string, unknown> | null = null;
  private lastShafts: Record<string, unknown> | null = null;
  private lastSkyScale = NaN;

  private cachedSnapshot: WeatherStateSnapshot | null = null;

  constructor(
    environment: PhysicalEnvironmentInput,
    volumetrics: SceneVolumetrics,
    foliageWind?: FoliageWindInput
  ) {
    this.environment = environment;
    this.volumetrics = volumetrics;
    this.foliageWind = foliageWind ?? null;
  }

  get enabled(): boolean {
    return this.isEnabled;
  }

  get preset(): WeatherPresetId {
    return this.activePresetId;
  }

  get timeOfDay(): number {
    return this.timeOfDayHours;
  }

  /** Read-only observer and ephemeris configuration. */
  get astronomyConfigSnapshot(): Readonly<WeatherAstronomyConfig> {
    return this.astronomyConfig;
  }

  /** Activates Scene.weather control and publishes immediately. */
  enable(preset?: WeatherPresetId, options?: { syncTimeOfDay?: boolean }): WeatherStateSnapshot {
    this.isEnabled = true;
    if (preset !== undefined) {
      this.setPreset(preset, options);
      return this.snapshot();
    }
    return this.apply();
  }

  /** Stops Scene.weather from writing to environment/volumetrics on future update() calls. */
  disable(): void {
    this.isEnabled = false;
    this.cachedSnapshot = null;
    this.revision++;
  }

  /**
   * Anchor A5 one-click weather effect disable: turns off clouds, fog, light shafts,
   * precipitation, and surface wetness/snow while keeping physical sky active,
   * releasing all weather GPU buffers to 0 B.
   */
  disableWeatherEffects(): WeatherStateSnapshot {
    this.isEnabled = true;
    this.lightningDirector.reset();
    this.coreControls = Object.freeze({
      ...this.coreControls,
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      lightningEnabled: false,
      windSpeed: 0,
    });
    this.surfaceState = Object.freeze({
      wetness: 0,
      puddleLevel: 0,
      snowAccumulation: 0,
    });
    return this.apply();
  }

  /** Sets deterministic PRNG seed for spontaneous & manual lightning strikes. */
  setLightningSeed(seed: number): void {
    this.lightningDirector.setSeed(seed);
    this.cachedSnapshot = null;
  }

  /** Supplies main-view camera pose (world meters) so lightning strikes spawn inside the forward cone. */
  setCameraContext(positionWorld: Vec3Tuple, forwardWorld: Vec3Tuple): void {
    this.lightningDirector.setCameraContext(positionWorld, forwardWorld);
  }

  /** Subscribes to pure-data `LightningEvent` notifications (zero audio engine dependency). */
  onLightning(listener: LightningEventListener): () => void {
    return this.lightningDirector.onLightning(listener);
  }

  /** Immediately triggers a deterministic lightning strike and publishes all 4 photometric slots. */
  triggerLightning(options: LightningTriggerOptions = {}): LightningEvent {
    const resolved = this.resolveCurrentPreset();
    const astro = evaluateWeatherAstronomy(this.timeOfDayHours, this.astronomyConfig);
    const event = this.lightningDirector.trigger({
      cloudBaseAltitudeM: resolved.clouds.cloudBaseAltitude,
      cloudThicknessM: resolved.clouds.cloudThickness,
      daylightFactor: astro.daylightFactor,
      ...options,
    });
    this.isEnabled = true;
    if (!this.coreControls.lightningEnabled) {
      this.coreControls = Object.freeze({
        ...this.coreControls,
        lightningEnabled: true,
      });
    }
    this.apply();
    return event;
  }

  /** Clears any active lightning strike and exposure-hold tail window immediately. */
  resetLightning(): WeatherStateSnapshot {
    this.lightningDirector.reset();
    if (this.isEnabled) {
      return this.apply();
    }
    this.cachedSnapshot = null;
    return this.snapshot();
  }

  setPreset(
    id: WeatherPresetId,
    options?: { syncTimeOfDay?: boolean; syncSurface?: boolean }
  ): WeatherStateSnapshot {
    const def = WEATHER_PRESETS[id];
    if (!def) {
      throw new RangeError(`Unknown weather preset: ${String(id)}`);
    }
    this.isEnabled = true;
    this.activePresetId = id;
    this.basePreset = def;
    this.transitionFromId = id;
    this.transitionToId = id;
    this.transitionFromDef = def;
    this.transitionToDef = def;
    this.transitionElapsed = 0;
    this.transitionDuration = 0;
    if (options?.syncTimeOfDay) {
      this.timeOfDayHours = def.recommendedTimeOfDay;
    }
    if (options?.syncSurface) {
      const pType = def.precipitation.type;
      const pInt = def.precipitation.intensity;
      if (pType === "rain" && pInt > 0.01) {
        const wetness = clamp(0.35 + pInt * 0.65, 0, 1);
        const puddleLevel = clamp(((wetness - 0.45) / 0.55) * pInt, 0, 1);
        this.surfaceState = Object.freeze({ wetness, puddleLevel, snowAccumulation: 0 });
      } else if (pType === "snow" && pInt > 0.01) {
        const snowAccumulation = clamp(0.25 + pInt * 0.75, 0, 1);
        this.surfaceState = Object.freeze({ wetness: 0, puddleLevel: 0, snowAccumulation });
      } else {
        this.surfaceState = Object.freeze({ wetness: 0, puddleLevel: 0, snowAccumulation: 0 });
      }
    }
    return this.apply();
  }

  /** Smoothly transitions from the current resolved preset state to `targetId` over `durationSeconds`. */
  transitionTo(
    targetId: WeatherPresetId,
    durationSeconds: number,
    options?: { syncTimeOfDay?: boolean }
  ): WeatherStateSnapshot {
    const targetDef = WEATHER_PRESETS[targetId];
    if (!targetDef) {
      throw new RangeError(`Unknown weather preset: ${String(targetId)}`);
    }
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
      throw new RangeError("Weather transition duration must be finite and >= 0");
    }
    if (durationSeconds === 0) {
      return this.setPreset(targetId, options);
    }
    this.isEnabled = true;
    const currentResolved = this.resolveCurrentPreset();
    this.transitionFromId = this.activePresetId;
    this.transitionToId = targetId;
    this.transitionFromDef = currentResolved;
    this.transitionToDef = targetDef;
    this.transitionElapsed = 0;
    this.transitionDuration = durationSeconds;
    if (options?.syncTimeOfDay) {
      this.timeOfDayHours = targetDef.recommendedTimeOfDay;
    }
    return this.apply();
  }

  /** Pure deterministic blend between two presets (ideal for timeline scrubbing and tests). */
  blendPresets(fromId: WeatherPresetId, toId: WeatherPresetId, t: number): WeatherStateSnapshot {
    const fromDef = WEATHER_PRESETS[fromId];
    const toDef = WEATHER_PRESETS[toId];
    if (!fromDef || !toDef) {
      throw new RangeError(`Unknown weather preset in blend: ${String(fromId)} -> ${String(toId)}`);
    }
    if (!Number.isFinite(t)) {
      throw new RangeError("Weather blend factor must be finite");
    }
    const clampedT = clamp(t, 0, 1);
    this.isEnabled = true;
    this.transitionFromId = fromId;
    this.transitionToId = toId;
    this.transitionFromDef = fromDef;
    this.transitionToDef = toDef;
    this.transitionDuration = 0;
    this.transitionElapsed = 0;
    this.basePreset = blendWeatherPresets(fromDef, toDef, clampedT);
    this.activePresetId = clampedT < 0.5 ? fromId : toId;
    return this.apply();
  }

  setTimeOfDay(hours: number): WeatherStateSnapshot {
    if (!Number.isFinite(hours)) {
      throw new RangeError("timeOfDay must be finite");
    }
    this.isEnabled = true;
    this.timeOfDayHours = wrapHours(hours);
    return this.apply();
  }

  setAstronomy(patch: Partial<WeatherAstronomyConfig>): WeatherStateSnapshot {
    const next: WeatherAstronomyConfig = {
      ...this.astronomyConfig,
      ...patch,
      override: patch.override !== undefined ? patch.override : this.astronomyConfig.override,
    };
    if (
      !Number.isFinite(next.latitudeDeg) ||
      next.latitudeDeg < -89 ||
      next.latitudeDeg > 89 ||
      !Number.isFinite(next.dayOfYear) ||
      next.dayOfYear < 1 ||
      next.dayOfYear > 365 ||
      !Number.isFinite(next.northAzimuthDeg) ||
      !Number.isFinite(next.moonOrbitalOffsetHours) ||
      !Number.isFinite(next.moonPhase) ||
      next.moonPhase < 0 ||
      next.moonPhase > 1
    ) {
      throw new RangeError("Invalid weather astronomy config");
    }
    if (next.override) {
      for (const v of [
        next.override.sunElevationDeg,
        next.override.sunAzimuthDeg,
        next.override.moonElevationDeg,
        next.override.moonAzimuthDeg,
      ]) {
        if (v !== undefined && !Number.isFinite(v)) {
          throw new RangeError("Invalid astronomy override angle");
        }
      }
    }
    this.isEnabled = true;
    this.astronomyConfig = Object.freeze({
      ...next,
      northAzimuthDeg: wrapDeg(next.northAzimuthDeg),
      moonOrbitalOffsetHours: wrapHours(next.moonOrbitalOffsetHours),
      override: next.override ? Object.freeze({ ...next.override }) : null,
    });
    return this.apply();
  }

  configure(patch: Partial<WeatherCoreControls>): WeatherStateSnapshot {
    const next: WeatherCoreControls = { ...this.coreControls, ...patch };
    const unitValid = (v: number | undefined, lo: number, hi: number): boolean =>
      v === undefined || (Number.isFinite(v) && v >= lo && v <= hi);
    if (
      typeof next.cloudsEnabled !== "boolean" ||
      typeof next.fogEnabled !== "boolean" ||
      typeof next.froxelEnabled !== "boolean" ||
      typeof next.lightShaftsEnabled !== "boolean" ||
      typeof next.precipitationEnabled !== "boolean" ||
      typeof next.surfaceWeatherEnabled !== "boolean" ||
      typeof next.lightningEnabled !== "boolean" ||
      typeof next.exposureHoldEnabled !== "boolean" ||
      (next.syncFoliageWind !== undefined && typeof next.syncFoliageWind !== "boolean") ||
      !(next.cloudQuality === "performance" || next.cloudQuality === "balanced" || next.cloudQuality === "quality") ||
      !(next.fogQuality === "performance" || next.fogQuality === "balanced" || next.fogQuality === "quality") ||
      !(
        next.precipitationQuality === "performance" ||
        next.precipitationQuality === "balanced" ||
        next.precipitationQuality === "quality"
      ) ||
      !(
        next.precipitationType === undefined ||
        next.precipitationType === "none" ||
        next.precipitationType === "rain" ||
        next.precipitationType === "snow"
      ) ||
      !Number.isFinite(next.timeSpeed) ||
      next.timeSpeed < -86400 ||
      next.timeSpeed > 86400 ||
      !unitValid(next.cloudCoverage, 0, 1) ||
      !unitValid(next.cloudType, 0, 1) ||
      !unitValid(next.cirrusCoverage, 0, 1) ||
      !unitValid(next.fogDensity, 0, 5) ||
      !unitValid(next.hazeTurbidity, 0.1, 5) ||
      !unitValid(next.windSpeed, 0, 60) ||
      !unitValid(next.windDirectionDeg, -720, 720) ||
      !unitValid(next.precipitationIntensity, 0, 1) ||
      !unitValid(next.dropletSize, 0.4, 2.5) ||
      !unitValid(next.streakLength, 0.4, 2.5) ||
      !unitValid(next.lightningFrequency, 0, 3)
    ) {
      throw new RangeError("Invalid weather core controls");
    }
    this.isEnabled = true;
    if (!next.lightningEnabled) {
      this.lightningDirector.reset();
    }
    this.coreControls = Object.freeze(next);
    return this.apply();
  }

  /** Clears all optional core slider overrides so preset values take full effect again. */
  clearSliderOverrides(): WeatherStateSnapshot {
    this.coreControls = Object.freeze({
      cloudsEnabled: this.coreControls.cloudsEnabled,
      cloudQuality: this.coreControls.cloudQuality,
      fogEnabled: this.coreControls.fogEnabled,
      froxelEnabled: this.coreControls.froxelEnabled,
      fogQuality: this.coreControls.fogQuality,
      lightShaftsEnabled: this.coreControls.lightShaftsEnabled,
      precipitationEnabled: this.coreControls.precipitationEnabled,
      precipitationQuality: this.coreControls.precipitationQuality,
      surfaceWeatherEnabled: this.coreControls.surfaceWeatherEnabled,
      lightningEnabled: this.coreControls.lightningEnabled,
      exposureHoldEnabled: this.coreControls.exposureHoldEnabled,
      syncFoliageWind: this.coreControls.syncFoliageWind ?? true,
      timeSpeed: this.coreControls.timeSpeed,
    });
    if (this.isEnabled) {
      return this.apply();
    }
    return this.snapshot();
  }

  setOverrides(overrides: WeatherPhysicalOverrides | null): WeatherStateSnapshot {
    this.overrides = overrides ? Object.freeze({ ...overrides }) : null;
    if (this.isEnabled) {
      return this.apply();
    }
    return this.snapshot();
  }

  setInertiaState(patch: Partial<WeatherSurfaceState>): WeatherStateSnapshot {
    const wetness = patch.wetness ?? this.surfaceState.wetness;
    const puddleLevel = patch.puddleLevel ?? this.surfaceState.puddleLevel;
    const snowAccumulation = patch.snowAccumulation ?? this.surfaceState.snowAccumulation;
    if (
      ![wetness, puddleLevel, snowAccumulation].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
    ) {
      throw new RangeError("Surface weather inertia values must be in [0, 1]");
    }
    this.surfaceState = Object.freeze({ wetness, puddleLevel, snowAccumulation });
    if (this.isEnabled) {
      return this.apply();
    }
    return this.snapshot();
  }

  /**
   * Advances weather simulation time, preset transitions, astronomical clock, and physical
   * wetness/snow inertia, then publishes only changed channels (Anchor A1).
   */
  update(dtSeconds: number): WeatherStateSnapshot {
    if (!Number.isFinite(dtSeconds) || dtSeconds < 0) {
      throw new RangeError("WeatherController.update dtSeconds must be finite and >= 0");
    }
    if (!this.isEnabled) {
      return this.snapshot();
    }
    if (dtSeconds > 0) {
      this.simTimeSeconds += dtSeconds;
      this.environment.setTimeSeconds(this.simTimeSeconds);

      if (this.coreControls.timeSpeed !== 0) {
        this.timeOfDayHours = wrapHours(this.timeOfDayHours + (dtSeconds * this.coreControls.timeSpeed) / 3600.0);
      }

      if (this.transitionDuration > 0) {
        this.transitionElapsed = Math.min(this.transitionDuration, this.transitionElapsed + dtSeconds);
        const progress = this.transitionElapsed / this.transitionDuration;
        if (progress >= 1) {
          this.activePresetId = this.transitionToId;
          this.basePreset = this.transitionToDef;
          this.transitionDuration = 0;
          this.transitionElapsed = 0;
        }
      }

      const resolved = this.resolveCurrentPreset();
      const astro = evaluateWeatherAstronomy(this.timeOfDayHours, this.astronomyConfig);
      const effPrecipType: PrecipitationType = this.coreControls.precipitationEnabled
        ? (this.coreControls.precipitationType ?? resolved.precipitation.type)
        : "none";
      const precipIntensity =
        effPrecipType === "none"
          ? 0
          : (this.coreControls.precipitationIntensity ?? resolved.precipitation.intensity);
      const windSpeed = this.coreControls.windSpeed ?? resolved.wind.speedMetersPerSecond;
      this.advanceInertia(dtSeconds, effPrecipType, precipIntensity, astro.daylightFactor, windSpeed);
      const effLightningFrequency = this.coreControls.lightningFrequency ?? resolved.lightning.frequency;
      this.lightningDirector.update(dtSeconds, {
        enabled: this.coreControls.lightningEnabled,
        frequency: effLightningFrequency,
        activity: resolved.lightning.activity,
        cloudBaseAltitudeM: resolved.clouds.cloudBaseAltitude,
        cloudThicknessM: resolved.clouds.cloudThickness,
        daylightFactor: astro.daylightFactor,
      });
    }

    return this.apply();
  }

  /** Evaluates full state and incrementally publishes changed channels to Scene environment/volumetrics. */
  apply(): WeatherStateSnapshot {
    const resolved = this.resolveCurrentPreset();
    const astro = evaluateWeatherAstronomy(this.timeOfDayHours, this.astronomyConfig);
    const ctrl = this.coreControls;
    const ov = this.overrides;

    if (!this.publishedSource) {
      this.environment.setSource("physical");
      this.environment.setSolarEnabled(true);
      this.environment.aerialPerspectiveEnabled = true;
      this.publishedSource = true;
    }

    // 1. Optical profile (strictly A1 gated so steady frames trigger 0 World 4-LUT rebuilds)
    const haze = ctrl.hazeTurbidity ?? resolved.atmosphere.hazeTurbidity;
    const ray = resolved.atmosphere.rayleighScale;
    const oz = resolved.atmosphere.ozoneScale;
    // Quantize snow inertia to 5% steps for atmosphere groundAlbedo so gradual snowfall does not
    // bump opticalRevision (and rebuild World 4-LUTs / Sky IBL / GI sky probes) every single frame (A1).
    const snow = Math.round(this.surfaceState.snowAccumulation * 20) / 20;
    const baseAlb = resolved.atmosphere.groundAlbedo;
    const groundAlbedo: Vec3Tuple = [
      baseAlb[0] + (SNOW_GROUND_ALBEDO[0] - baseAlb[0]) * snow,
      baseAlb[1] + (SNOW_GROUND_ALBEDO[1] - baseAlb[1]) * snow,
      baseAlb[2] + (SNOW_GROUND_ALBEDO[2] - baseAlb[2]) * snow,
    ];
    const opticalPayload: Partial<AtmosphereOpticalProfile> = {
      rayleighScattering: [BASE_RAYLEIGH[0] * ray, BASE_RAYLEIGH[1] * ray, BASE_RAYLEIGH[2] * ray],
      mieScattering: [BASE_MIE_SCAT[0] * haze, BASE_MIE_SCAT[1] * haze, BASE_MIE_SCAT[2] * haze],
      mieExtinction: [BASE_MIE_EXT[0] * haze, BASE_MIE_EXT[1] * haze, BASE_MIE_EXT[2] * haze],
      ozoneAbsorption: [BASE_OZONE[0] * oz, BASE_OZONE[1] * oz, BASE_OZONE[2] * oz],
      groundAlbedo,
      ...ov?.atmosphere,
    };
    const opticalRec = opticalPayload as Record<string, unknown>;
    if (shallowRecordChanged(this.lastOptical, opticalRec)) {
      this.environment.setOpticalProfile(opticalPayload);
      this.lastOptical = { ...opticalRec };
    }

    // 2. Solar irradiance & sky scale
    const sunStrength = ov?.sunStrength ?? resolved.sunStrength;
    const skyScale = ov?.skyLuminanceScale ?? resolved.skyLuminanceScale;
    const sunIrr: Vec3Tuple = [
      BALANCED_SUN_IRRADIANCE[0] * sunStrength,
      BALANCED_SUN_IRRADIANCE[1] * sunStrength,
      BALANCED_SUN_IRRADIANCE[2] * sunStrength,
    ];
    const sunRec: Record<string, unknown> = {
      dir: astro.sunDirectionWorld,
      irr: sunIrr,
    };
    if (shallowRecordChanged(this.lastSun, sunRec)) {
      this.environment.setSun(astro.sunDirectionWorld, sunIrr);
      this.lastSun = { dir: [...astro.sunDirectionWorld], irr: [...sunIrr] };
    }
    if (!approxEq(this.lastSkyScale, skyScale)) {
      this.environment.setSkyLuminanceScale(skyScale);
      this.lastSkyScale = skyScale;
    }

    // 3. Celestial (moon + stars + W6 lightning sky/IBL flash; strictly does NOT bump opticalRevision)
    const lightningState = ctrl.lightningEnabled ? this.lightningDirector.state() : null;
    const rawSkyFlash = lightningState?.skyFlash ?? 0;
    // Normalize sky flash when skyLuminanceScale > 1.5 (e.g. overcast low-sun presets) so flash stays physical
    const skyFlash = skyScale > 1.5 ? rawSkyFlash / (skyScale / 1.5) : rawSkyFlash;
    const celestialRec: Record<string, unknown> = {
      moonDirectionWorld: astro.moonDirectionWorld,
      moonIntensity: astro.moonIntensity,
      starIntensity: astro.starIntensity,
      lightningSkyFlash: skyFlash,
    };
    if (shallowRecordChanged(this.lastCelestial, celestialRec)) {
      this.environment.setCelestial({
        moonDirectionWorld: astro.moonDirectionWorld,
        moonIntensity: astro.moonIntensity,
        starIntensity: astro.starIntensity,
        lightningSkyFlash: skyFlash,
      });
      this.lastCelestial = {
        moonDirectionWorld: [...astro.moonDirectionWorld],
        moonIntensity: astro.moonIntensity,
        starIntensity: astro.starIntensity,
        lightningSkyFlash: skyFlash,
      };
    }

    // 4. Global wind field
    const windDeg = wrapDeg(ctrl.windDirectionDeg ?? resolved.wind.directionDeg);
    const windRad = windDeg * DEG2RAD;
    const windSpeed = ctrl.windSpeed ?? resolved.wind.speedMetersPerSecond;
    const windPayload: Partial<Omit<GlobalWindSnapshot, "revision">> = {
      direction: [Math.cos(windRad), Math.sin(windRad)],
      speedMetersPerSecond: windSpeed,
      gustStrength: resolved.wind.gustStrength,
      gustFrequencyHz: resolved.wind.gustFrequencyHz,
      ...ov?.wind,
    };
    const windRec = windPayload as Record<string, unknown>;
    if (shallowRecordChanged(this.lastWind, windRec)) {
      this.environment.setWind(windPayload);
      this.lastWind = {
        ...windRec,
        direction: windPayload.direction ? [...windPayload.direction] : undefined,
      };
    }
    if (this.foliageWind !== null && (ctrl.syncFoliageWind ?? true)) {
      const fDir = windPayload.direction ?? [Math.cos(windRad), Math.sin(windRad)];
      const fSpeed = clamp(windPayload.speedMetersPerSecond ?? windSpeed, 0, 100);
      const fGust = fSpeed > 0 ? clamp(windPayload.gustStrength ?? resolved.wind.gustStrength, 0, 4) : 0;
      const foliageRec: Record<string, unknown> = {
        direction: fDir,
        speed: fSpeed,
        gust: fGust,
      };
      const paramsChanged = shallowRecordChanged(this.lastFoliageWind, foliageRec);
      const clockChanged =
        (fSpeed > 0 || fGust > 0) &&
        (!Number.isFinite(this.lastFoliageWindTime) || this.simTimeSeconds !== this.lastFoliageWindTime);
      if (paramsChanged || clockChanged) {
        this.foliageWind.configure({
          direction: [fDir[0], fDir[1]],
          speed: fSpeed,
          gust: fGust,
          timeSeconds: this.simTimeSeconds,
        });
        this.lastFoliageWind = {
          direction: [fDir[0], fDir[1]],
          speed: fSpeed,
          gust: fGust,
        };
        this.lastFoliageWindTime = this.simTimeSeconds;
      }
    }

    // 5. Volumetric clouds & cirrus (W3-R cleaned ABI + W5 virga bottom absorption coupling)
    const effPrecipType: PrecipitationType = ctrl.precipitationEnabled
      ? (ctrl.precipitationType ?? resolved.precipitation.type)
      : "none";
    const effPrecipIntensity =
      effPrecipType === "none" ? 0 : (ctrl.precipitationIntensity ?? resolved.precipitation.intensity);
    const virgaAbsorption = effPrecipIntensity > 1e-4 ? 0.01 + effPrecipIntensity * 0.16 : 0.01;
    const cloudsPayload: Partial<Omit<PhysicalWeatherSnapshot, "revision" | "field">> = {
      enabled: ctrl.cloudsEnabled && resolved.clouds.enabled,
      quality: ctrl.cloudQuality,
      coverage: ctrl.cloudCoverage ?? resolved.clouds.coverage,
      cloudType: ctrl.cloudType ?? resolved.clouds.cloudType,
      cirrusCoverage: ctrl.cirrusCoverage ?? resolved.clouds.cirrusCoverage,
      cloudBaseAltitude: resolved.clouds.cloudBaseAltitude,
      cloudThickness: resolved.clouds.cloudThickness,
      densityScale: resolved.clouds.densityScale,
      shapeScale: resolved.clouds.shapeScale,
      detailScale: resolved.clouds.detailScale,
      erosionStrength: resolved.clouds.erosionStrength,
      curlStrength: resolved.clouds.curlStrength,
      phaseG: resolved.clouds.phaseG,
      multiScatterBoost: resolved.clouds.multiScatterBoost,
      multiScatterExtinction: resolved.clouds.multiScatterExtinction,
      ambientGroundMultiplier: resolved.clouds.ambientGroundMultiplier,
      groundBounceScale: resolved.clouds.groundBounceScale,
      selfShadowDistance: resolved.clouds.selfShadowDistance,
      weatherTileMeters: resolved.clouds.weatherTileMeters,
      absorption: virgaAbsorption,
      wind: [Math.cos(windRad) * windSpeed, Math.sin(windRad) * windSpeed],
      lightningPosition: lightningState?.cloudLight.position ?? [0, 0, 0],
      lightningRadius: lightningState?.cloudLight.radius ?? 0,
      lightningColor: lightningState?.cloudLight.color ?? [0.74, 0.85, 1.0],
      lightningIntensity: lightningState?.cloudLight.intensity ?? 0,
      lightningBoltTop: lightningState?.activeBolt?.topPosition ?? [0, 0, 0],
      lightningBoltGround: lightningState?.activeBolt?.groundPosition ?? [0, 0, 0],
      lightningBoltIntensity:
        lightningState?.activeBolt && lightningState.envelope > 0
          ? lightningState.envelope * Math.max(lightningState.cloudLight.intensity, 1.0)
          : 0,
      ...ov?.clouds,
    };
    const cloudsRec = cloudsPayload as Record<string, unknown>;
    if (shallowRecordChanged(this.lastClouds, cloudsRec)) {
      this.environment.weather.configure(cloudsPayload);
      this.lastClouds = {
        ...cloudsRec,
        wind: cloudsPayload.wind ? [...cloudsPayload.wind] : undefined,
        lightningPosition: cloudsPayload.lightningPosition ? [...cloudsPayload.lightningPosition] : undefined,
        lightningColor: cloudsPayload.lightningColor ? [...cloudsPayload.lightningColor] : undefined,
        lightningBoltTop: cloudsPayload.lightningBoltTop ? [...cloudsPayload.lightningBoltTop] : undefined,
        lightningBoltGround: cloudsPayload.lightningBoltGround ? [...cloudsPayload.lightningBoltGround] : undefined,
      };
    }

    // 6. Three-segment unified fog (W2-R) + M5 Marshall-Palmer (1948) rain/snow optical extinction coupling
    const revertClipmapCoat = captureAmortizationOff("revert.m5-weather-clipmap-coat");
    const precipExtinctionAdd =
      !revertClipmapCoat && effPrecipIntensity > 1e-4
        ? effPrecipType === "rain"
          ? 0.0026 * Math.pow(clamp(effPrecipIntensity, 0, 1), 0.63)
          : effPrecipType === "snow"
            ? 0.0042 * Math.pow(clamp(effPrecipIntensity, 0, 1), 0.75)
            : 0
        : 0;
    const fogMult = ctrl.fogDensity ?? 1.0;
    const effVisKm = clamp(resolved.fog.visibilityKm / Math.max(fogMult, 0.05), 0.4, 80.0);
    const baseSigmaT = 3.912 / (effVisKm * 1000.0);
    const sigmaT = baseSigmaT + precipExtinctionAdd;
    const precipAlbedo = effPrecipType === "snow" ? 0.99 : 0.96;
    const sigmaS = baseSigmaT * 0.96 + precipExtinctionAdd * precipAlbedo;
    const fc = resolved.fog.fogColor;
    const fogPayload: Partial<HeightFogSettings> = {
      enabled: ctrl.fogEnabled && resolved.fog.enabled && fogMult > 0,
      froxelEnabled: ctrl.froxelEnabled && resolved.fog.froxelEnabled,
      froxelQuality: ctrl.fogQuality,
      scattering: [
        Math.min(sigmaS * clamp(fc[0], 0, 1.03), sigmaT * 0.99),
        Math.min(sigmaS * clamp(fc[1], 0, 1.03), sigmaT * 0.99),
        Math.min(sigmaS * clamp(fc[2], 0, 1.03), sigmaT * 0.99),
      ],
      extinction: [sigmaT, sigmaT, sigmaT],
      baseHeight: resolved.fog.baseHeight,
      heightFalloff: resolved.fog.heightFalloff,
      secondDensity: resolved.fog.secondDensity * fogMult,
      secondBaseHeight: resolved.fog.secondBaseHeight,
      secondHeightFalloff: resolved.fog.secondHeightFalloff,
      g: resolved.fog.phaseG,
      noiseStrength: resolved.fog.noiseStrength,
      noiseScale: resolved.fog.noiseScale,
      skyContribution: resolved.fog.skyContribution,
      startDistance: resolved.fog.startDistance,
      maxDistance: resolved.fog.maxDistance,
      maxOpacity: resolved.fog.maxOpacity,
      inscatterColor: [...resolved.fog.inscatterColor],
      inscatterExponent: resolved.fog.inscatterExponent,
      emissiveColor: [...resolved.fog.emissiveColor],
      shadows: resolved.fog.shadows && astro.sunElevationDeg > -1.0,
      solarLighting: true,
      ...ov?.fog,
    };
    const fogRec = fogPayload as Record<string, unknown>;
    if (shallowRecordChanged(this.lastFog, fogRec)) {
      this.volumetrics.configureHeight(fogPayload);
      this.lastFog = {
        ...fogRec,
        scattering: fogPayload.scattering ? [...fogPayload.scattering] : undefined,
        extinction: fogPayload.extinction ? [...fogPayload.extinction] : undefined,
        inscatterColor: fogPayload.inscatterColor ? [...fogPayload.inscatterColor] : undefined,
        emissiveColor: fogPayload.emissiveColor ? [...fogPayload.emissiveColor] : undefined,
      };
    }

    // 7. Far sun light shafts (W2-R)
    const shaftsAutoAllowed = astro.sunElevationDeg > 0.5 && astro.sunElevationDeg < 35.0;
    const shaftsPayload: Partial<LightShaftSettings> = {
      enabled:
        ctrl.lightShaftsEnabled &&
        resolved.lightShafts.enabled &&
        shaftsAutoAllowed &&
        resolved.lightShafts.intensity > 1e-4,
      intensity: resolved.lightShafts.intensity,
      decay: resolved.lightShafts.decay,
      density: resolved.lightShafts.density,
      ...ov?.lightShafts,
    };
    const shaftsRec = shaftsPayload as Record<string, unknown>;
    if (shallowRecordChanged(this.lastShafts, shaftsRec)) {
      this.volumetrics.configureLightShafts(shaftsPayload);
      this.lastShafts = { ...shaftsRec };
    }

    this.revision++;
    this.cachedSnapshot = this.buildSnapshot(resolved, astro);
    return this.cachedSnapshot;
  }

  snapshot(): WeatherStateSnapshot {
    if (this.cachedSnapshot) {
      return this.cachedSnapshot;
    }
    const resolved = this.resolveCurrentPreset();
    const astro = evaluateWeatherAstronomy(this.timeOfDayHours, this.astronomyConfig);
    this.cachedSnapshot = this.buildSnapshot(resolved, astro);
    return this.cachedSnapshot;
  }

  private resolveCurrentPreset(): WeatherPresetDefinition {
    if (this.transitionDuration > 0) {
      const progress = clamp(this.transitionElapsed / this.transitionDuration, 0, 1);
      const smooth = progress * progress * (3 - 2 * progress);
      return blendWeatherPresets(this.transitionFromDef, this.transitionToDef, smooth);
    }
    return this.basePreset;
  }

  private advanceInertia(
    dt: number,
    precipType: PrecipitationType,
    precipIntensity: number,
    daylightFactor: number,
    windSpeed: number
  ): void {
    let { wetness, puddleLevel, snowAccumulation } = this.surfaceState;

    // Rain wetness builds quickly (~20s tau) and evaporates slowly (~180s tau modulated by sun & wind)
    if (precipType === "rain" && precipIntensity > 0.01) {
      const targetWet = clamp(0.35 + precipIntensity * 0.65, 0, 1);
      const wetRate = 1.0 - Math.exp((-dt * (0.5 + precipIntensity)) / 20.0);
      wetness += (targetWet - wetness) * wetRate;
    } else if (wetness > 0) {
      const dryTau = 180.0 / (1.0 + 0.8 * daylightFactor + 0.04 * windSpeed);
      wetness *= Math.exp(-dt / dryTau);
      if (wetness < 1e-4) {
        wetness = 0;
      }
    }

    // Puddles form once surface is saturated (> 0.45) and drain faster than surface dampness dries
    if (precipType === "rain" && wetness > 0.45 && precipIntensity > 0.1) {
      const targetPuddle = clamp((wetness - 0.45) / 0.55 * precipIntensity, 0, 1);
      puddleLevel += (targetPuddle - puddleLevel) * (1.0 - Math.exp(-dt / 45.0));
    } else if (puddleLevel > 0) {
      puddleLevel *= Math.exp(-dt / 90.0);
      if (puddleLevel < 1e-4) {
        puddleLevel = 0;
      }
    }

    // Snow accumulates slowly (~120s tau) and melts slowly (~240s tau)
    if (precipType === "snow" && precipIntensity > 0.01) {
      const targetSnow = clamp(0.25 + precipIntensity * 0.75, 0, 1);
      snowAccumulation += (targetSnow - snowAccumulation) * (1.0 - Math.exp((-dt * precipIntensity) / 120.0));
    } else if (snowAccumulation > 0) {
      const meltTau = 240.0 / (1.0 + 0.9 * daylightFactor);
      snowAccumulation *= Math.exp(-dt / meltTau);
      if (snowAccumulation < 1e-4) {
        snowAccumulation = 0;
      }
    }

    this.surfaceState = Object.freeze({
      wetness: clamp(wetness, 0, 1),
      puddleLevel: clamp(puddleLevel, 0, 1),
      snowAccumulation: clamp(snowAccumulation, 0, 1),
    });
  }

  private buildSnapshot(
    resolved: WeatherPresetDefinition,
    astro: WeatherAstronomySnapshot
  ): WeatherStateSnapshot {
    const precipType: PrecipitationType = this.coreControls.precipitationEnabled
      ? (this.coreControls.precipitationType ?? resolved.precipitation.type)
      : "none";
    const precipIntensity =
      precipType === "none"
        ? 0
        : (this.coreControls.precipitationIntensity ?? resolved.precipitation.intensity);
    const transitionActive = this.transitionDuration > 0;
    const progress = transitionActive ? clamp(this.transitionElapsed / this.transitionDuration, 0, 1) : 1;

    const lState = this.coreControls.lightningEnabled ? this.lightningDirector.state() : null;
    const effLightningFrequency = this.coreControls.lightningFrequency ?? resolved.lightning.frequency;

    return Object.freeze({
      enabled: this.isEnabled,
      revision: this.revision,
      timeSeconds: this.simTimeSeconds,
      preset: this.activePresetId,
      astronomy: astro,
      precipitation: Object.freeze({
        type: precipType,
        intensity: precipIntensity,
        quality: this.coreControls.precipitationQuality,
        dropletSize: this.coreControls.dropletSize ?? 1.0,
        streakLength: this.coreControls.streakLength ?? 1.0,
      }),
      lightning: Object.freeze({
        frequency: effLightningFrequency,
        activity: resolved.lightning.activity,
        active: lState?.active ?? false,
        exposureHold: lState?.exposureHold ?? false,
        strikeId: lState?.strikeId ?? 0,
        strikeType: lState?.strikeType ?? null,
        envelope: lState?.envelope ?? 0,
        fogFlashRgb: lState?.fogFlashRgb ?? Object.freeze([0, 0, 0] as const),
        skyFlash: lState?.skyFlash ?? 0,
        activeBolt: lState?.activeBolt ?? null,
        lastEvent: lState?.lastEvent ?? null,
      }),
      surface: this.surfaceState,
      surfaceTuning: Object.freeze({
        snowSlopeThreshold: clamp(this.overrides?.surface?.snowSlopeThreshold ?? 0.62, 0.3, 0.96),
        puddleScale: clamp(this.overrides?.surface?.puddleScale ?? 1.0 / 7.5, 0.02, 1.0),
        ...(this.overrides?.surface?.rippleIntensity !== undefined
          ? { rippleIntensity: clamp(this.overrides.surface.rippleIntensity, 0, 1) }
          : {}),
        porosityDefault: clamp(this.overrides?.surface?.porosityDefault ?? 0.65, 0, 1),
        sparkleIntensity: clamp(this.overrides?.surface?.sparkleIntensity ?? 0.65, 0, 1),
      }),
      controls: this.coreControls,
      transition: Object.freeze({
        active: transitionActive,
        from: this.transitionFromId,
        to: this.transitionToId,
        progress,
        durationSeconds: this.transitionDuration,
      }),
    });
  }
}
