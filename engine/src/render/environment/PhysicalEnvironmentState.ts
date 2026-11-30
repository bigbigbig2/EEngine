import { PhysicalWeatherInput, type PhysicalWeatherSnapshot } from "./PhysicalWeather.js";
export type EnvironmentSource = "physical" | "authored" | "none";

export const PHYSICAL_LIGHTING_DIAGNOSTICS = Object.freeze({
  all: 0,
  "background-only": 1,
  "diffuse-only": 2,
  "specular-only": 3,
  "direct-only": 4,
  "aerial-only": 5,
  "base-specular-only": 6,
  "coat-only": 7,
  "emissive-only": 8,
});
export type PhysicalLightingDiagnostic = keyof typeof PHYSICAL_LIGHTING_DIAGNOSTICS;

/**
 * Shared Non-Geospatial environment publication. The atmosphere equations use
 * kilometres internally; scene positions remain in EEngine world units and are
 * converted by the published worldToUnit scale at the consumer boundary.
 * A generation is immutable for a frame, so Sun, Sky and aerial consumers
 * cannot observe mixed LUT/parameter versions.
 */
export interface PhysicalEnvironmentSnapshot {
  readonly generation: number;
  readonly solarEnabled: boolean;
  readonly source: EnvironmentSource;
  readonly timeSeconds: number;
  readonly weather?: PhysicalWeatherSnapshot;
  readonly mediaEnabled?: boolean;
  readonly lutGeneration: number;
  readonly worldToUnit: number;
  /** Unit vector from a world point toward the sun, not light travel direction. */
  readonly sunDirectionWorld: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly skyLuminanceScale: number;
  /** Extra scale on surface sky light only, on top of skyLuminanceScale: the
   * baked sky IBL (diffuse + specular atlas) and GI sky-ray misses, so GI and
   * its IBL fallback stay energy-consistent. The visible background, aerial
   * perspective and SSSR are unaffected. Absent means 1. */
  readonly skyIblScale?: number;
  readonly lightingDiagnostic: PhysicalLightingDiagnostic;
  readonly aerialPerspectiveEnabled: boolean;
  readonly shadowLength: readonly [number, number];
}

/** Authoritative scene/world input for the pinned Earth atmosphere profile. */
export class PhysicalEnvironmentInput {
  readonly weather = new PhysicalWeatherInput();
  /** Background and IBL share this source. Authored requires Scene.lights.environment.
   * Source changes invalidate View color histories; no GPU resources are owned here. */
  private sourceValue: EnvironmentSource = "physical";
  get source(): EnvironmentSource {
    return this.sourceValue;
  }
  set source(source: EnvironmentSource) {
    this.setSource(source);
  }
  private solarValue = true;
  get solarEnabled(): boolean {
    return this.solarValue;
  }
  set solarEnabled(enabled: boolean) {
    this.setSolarEnabled(enabled);
  }
  /** Absolute simulation time in seconds; rendering never advances this clock. */
  private timeValue = 0;
  get timeSeconds(): number {
    return this.timeValue;
  }
  set timeSeconds(value: number) {
    this.setTimeSeconds(value);
  }

  setSource(source: EnvironmentSource): void {
    if (source !== "physical" && source !== "authored" && source !== "none") {
      throw new RangeError("Unknown environment source");
    }
    this.sourceValue = source;
    this.revision++;
  }

  setTimeSeconds(timeSeconds: number): void {
    if (!Number.isFinite(timeSeconds)) {
      throw new RangeError("Environment time must be finite");
    }
    this.timeValue = timeSeconds;
    this.revision++;
  }

  setSolarEnabled(enabled: boolean): void {
    if (typeof enabled !== "boolean") {
      throw new TypeError("Solar enabled must be boolean");
    }
    this.solarValue = enabled;
    this.revision++;
  }

  readonly profile = "takram-earth-default" as const;
  worldToUnit = 0.001;
  sunDirectionWorld: [number, number, number] = [0.39036003, 0.8922514, 0.22306285];
  sunIrradiance: [number, number, number] = [1.474, 1.8504, 1.91198];
  skyLuminanceScale = 1;
  skyIblScale = 1;
  lightingDiagnostic: PhysicalLightingDiagnostic = "all";
  aerialPerspectiveEnabled = true;
  shadowLength: [number, number] = [0, 0];
  revision = 0;

  setSun(direction: readonly [number, number, number], irradiance: readonly [number, number, number]): void {
    this.sunDirectionWorld = [...direction] as [number, number, number];
    this.sunIrradiance = [...irradiance] as [number, number, number];
    this.revision++;
  }

  setWorldScale(worldToUnit: number): void {
    if (!Number.isFinite(worldToUnit) || worldToUnit <= 0)
      throw new RangeError("worldToUnit must be positive");
    this.worldToUnit = worldToUnit;
    this.revision++;
  }

  setSkyLuminanceScale(scale: number): void {
    if (!Number.isFinite(scale) || scale < 0)
      throw new RangeError("sky luminance scale must be non-negative");
    this.skyLuminanceScale = scale;
    this.revision++;
  }

  /** Scales only the sky IBL used for surface lighting (not the visible sky). */
  setSkyIblScale(scale: number): void {
    if (!Number.isFinite(scale) || scale < 0) throw new RangeError("sky IBL scale must be non-negative");
    this.skyIblScale = scale;
    this.revision++;
  }

  /** Diagnostic lobe isolation; normal rendering is "all" with aerial enabled.
   * Does not alter sky radiance, material parameters or IBL cache identity. */
  setLightingDiagnostic(mode: PhysicalLightingDiagnostic, aerialPerspectiveEnabled = true): void {
    if (
      !Object.hasOwn(PHYSICAL_LIGHTING_DIAGNOSTICS, mode) ||
      typeof aerialPerspectiveEnabled !== "boolean"
    ) {
      throw new RangeError("Invalid physical lighting diagnostic");
    }
    this.lightingDiagnostic = mode;
    this.aerialPerspectiveEnabled = aerialPerspectiveEnabled;
    this.revision++;
  }

  setShadowLength(length: readonly [number, number]): void {
    if (length.length !== 2 || length.some((value) => !Number.isFinite(value) || value < 0)) {
      throw new RangeError("shadow lengths must be finite and non-negative");
    }
    if (length[0] !== 0 || length[1] !== 0) {
      throw new RangeError("Nonzero atmosphere shadow length requires the Phase 4 VSM producer");
    }
    this.shadowLength = [...length] as [number, number];
    this.revision++;
  }

  snapshot(): Omit<PhysicalEnvironmentSnapshot, "generation"> {
    return Object.freeze({
      solarEnabled: this.solarEnabled,
      source: this.source,
      timeSeconds: this.timeSeconds,
      weather: this.weather.snapshot(),
      lutGeneration: 1,
      worldToUnit: this.worldToUnit,
      sunDirectionWorld: Object.freeze([...this.sunDirectionWorld]) as readonly [number, number, number],
      sunIrradiance: Object.freeze([...this.sunIrradiance]) as readonly [number, number, number],
      skyLuminanceScale: this.skyLuminanceScale,
      skyIblScale: this.skyIblScale,
      lightingDiagnostic: this.lightingDiagnostic,
      aerialPerspectiveEnabled: this.aerialPerspectiveEnabled,
      shadowLength: Object.freeze([...this.shadowLength]) as readonly [number, number],
    });
  }
}

export type EnvironmentPublication = Readonly<{
  readonly generation: number;
  readonly snapshot: PhysicalEnvironmentSnapshot;
  readonly lutReady: boolean;
}>;

/** Single publication point consumed by Surface, Sky and aerial work. */
export class PhysicalEnvironmentState {
  private nextGeneration = 1;
  private current: EnvironmentPublication | null = null;
  private pending: { snapshot: PhysicalEnvironmentSnapshot; lutReady: boolean } | null = null;

  get active(): EnvironmentPublication | null {
    return this.current;
  }

  stage(snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">, lutReady: boolean): number {
    validateSnapshot(snapshot);
    if (!Number.isInteger(snapshot.lutGeneration) || snapshot.lutGeneration < 0) {
      throw new RangeError("Environment LUT generation must be non-negative");
    }
    if (this.pending !== null) {
      throw new Error("Environment publication is already staged");
    }
    const immutable = Object.freeze({
      ...snapshot,
      generation: this.nextGeneration,
      sunDirectionWorld: Object.freeze([...snapshot.sunDirectionWorld]) as readonly [number, number, number],
      sunIrradiance: Object.freeze([...snapshot.sunIrradiance]) as readonly [number, number, number],
      shadowLength: Object.freeze([...snapshot.shadowLength]) as readonly [number, number],
    });
    this.pending = { snapshot: immutable, lutReady };
    return this.nextGeneration;
  }

  /** Publish only a complete generation; callers invoke after queue submission. */
  commit(generation: number): EnvironmentPublication {
    if (this.pending === null || this.pending.snapshot.generation !== generation) {
      throw new Error("Environment generation is stale or incomplete");
    }
    if (!this.pending.lutReady) throw new Error("Environment LUT generation is not ready");
    this.current = Object.freeze({ generation, snapshot: this.pending.snapshot, lutReady: true });
    this.pending = null;
    this.nextGeneration++;
    return this.current;
  }

  abort(generation: number): void {
    if (this.pending?.snapshot.generation !== generation) throw new Error("Environment generation is stale");
    this.pending = null;
  }
}

function validateSnapshot(snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">): void {
  if (
    typeof snapshot.solarEnabled !== "boolean" ||
    !["physical", "authored", "none"].includes(snapshot.source) ||
    !Number.isFinite(snapshot.timeSeconds) ||
    !Object.hasOwn(PHYSICAL_LIGHTING_DIAGNOSTICS, snapshot.lightingDiagnostic) ||
    typeof snapshot.aerialPerspectiveEnabled !== "boolean"
  ) {
    throw new RangeError("Invalid physical lighting diagnostic snapshot");
  }
  if (!Number.isFinite(snapshot.worldToUnit) || snapshot.worldToUnit <= 0) {
    throw new RangeError("Environment worldToUnit must be positive");
  }
  if (!Number.isFinite(snapshot.skyLuminanceScale) || snapshot.skyLuminanceScale < 0) {
    throw new RangeError("Environment sky luminance scale must be non-negative");
  }
  if (
    snapshot.skyIblScale !== undefined &&
    (!Number.isFinite(snapshot.skyIblScale) || snapshot.skyIblScale < 0)
  ) {
    throw new RangeError("Environment sky IBL scale must be non-negative");
  }
  if (
    snapshot.sunDirectionWorld.length !== 3 ||
    snapshot.sunIrradiance.length !== 3 ||
    snapshot.shadowLength.length !== 2
  )
    throw new RangeError("Environment vectors have invalid dimensions");
  for (const value of [...snapshot.sunDirectionWorld, ...snapshot.sunIrradiance, ...snapshot.shadowLength]) {
    if (!Number.isFinite(value)) throw new RangeError("Environment snapshot contains a non-finite value");
  }
  const length = Math.hypot(...snapshot.sunDirectionWorld);
  if (Math.abs(length - 1) > 1e-3) throw new RangeError("Sun direction must be normalized");
  if (snapshot.shadowLength[0] < 0 || snapshot.shadowLength[1] < 0) {
    throw new RangeError("Shadow lengths must be non-negative");
  }
  if (snapshot.shadowLength[0] !== 0 || snapshot.shadowLength[1] !== 0) {
    throw new RangeError("Nonzero atmosphere shadow length requires the Phase 4 VSM producer");
  }
}

const ATMOSPHERE_BOTTOM_RADIUS = 6360.0;
const ATMOSPHERE_TOP_RADIUS = 6420.0;
const ATMOSPHERE_SUN_ANGULAR_RADIUS = 0.004675;
const ATMOSPHERE_RAYLEIGH_EXTINCTION = [0.005802, 0.013558, 0.0331] as const;
const ATMOSPHERE_MIE_EXTINCTION = 0.00444;
const ATMOSPHERE_OZONE_EXTINCTION = [0.00065, 0.001881, 0.000085] as const;
const ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE = [98242.786222, 69954.398112, 66475.012354] as const;
const ATMOSPHERE_LUMINANCE_SCALE = 0.000013207021769386792;

/**
 * Converts top-of-atmosphere spectral `sunIrradiance` into ground-level linear RGB
 * irradiance matching `atmosphere_sun_irradiance` (`shaders/atmosphere/runtime.ts`),
 * so GI Surface Cache sun bounces share the exact same color & energy as NativeSurface.
 */
export function physicalGroundSunIrradiance(
  sunIrradiance: readonly [number, number, number],
  sunCosine: number
): [number, number, number] {
  const mu = Math.max(-1, Math.min(1, sunCosine));
  const t = Math.max(0, Math.min(1, (mu + ATMOSPHERE_SUN_ANGULAR_RADIUS) / (2 * ATMOSPHERE_SUN_ANGULAR_RADIUS)));
  const horizon = t * t * (3 - 2 * t);
  if (horizon <= 0) return [0, 0, 0];

  const r = ATMOSPHERE_BOTTOM_RADIUS;
  const disc = Math.max(0, r * r * (mu * mu - 1) + ATMOSPHERE_TOP_RADIUS * ATMOSPHERE_TOP_RADIUS);
  const dist = Math.max(0, -r * mu + Math.sqrt(disc));
  const steps = 32;
  const dx = dist / steps;
  let odRayleigh = 0;
  let odMie = 0;
  let odOzone = 0;
  for (let i = 0; i <= steps; i++) {
    const s = i * dx;
    const ri = Math.sqrt(s * s + 2 * r * mu * s + r * r);
    const h = Math.max(0, ri - ATMOSPHERE_BOTTOM_RADIUS);
    const w = i === 0 || i === steps ? 0.5 * dx : dx;
    odRayleigh += Math.exp(-h * 0.125) * w;
    odMie += Math.exp(-h * 0.8333333333333334) * w;
    const ozone = h < 25 ? Math.max(0, Math.min(1, h / 15 - 2 / 3)) : Math.max(0, Math.min(1, -h / 15 + 8 / 3));
    odOzone += ozone * w;
  }

  return [0, 1, 2].map((c) => {
    const tau =
      ATMOSPHERE_RAYLEIGH_EXTINCTION[c]! * odRayleigh +
      ATMOSPHERE_MIE_EXTINCTION * odMie +
      ATMOSPHERE_OZONE_EXTINCTION[c]! * odOzone;
    return (
      sunIrradiance[c]! *
      Math.exp(-tau) *
      horizon *
      ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE[c]! *
      ATMOSPHERE_LUMINANCE_SCALE
    );
  }) as [number, number, number];
}
