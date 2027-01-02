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

/** Byte length of the uniform buffer matching WGSL `PhysicalEnvironmentParameters`. */
export const PHYSICAL_ATMOSPHERE_UNIFORM_BYTES = 208;

/** Dynamic Hillaire 2020 Earth optical profile (distances in km, coefficients in 1/km). */
export interface AtmosphereOpticalProfile {
  readonly bottomRadiusKm: number;
  readonly topRadiusKm: number;
  readonly rayleighScattering: readonly [number, number, number];
  readonly rayleighScaleHeightKm: number;
  readonly mieScattering: readonly [number, number, number];
  readonly mieExtinction: readonly [number, number, number];
  readonly mieScaleHeightKm: number;
  readonly miePhaseG: number;
  readonly ozoneAbsorption: readonly [number, number, number];
  readonly groundAlbedo: readonly [number, number, number];
  readonly aerialStartDistanceKm: number;
  readonly aerialMaxDistanceKm: number;
}

/** Dynamic lunar / night-sky parameters (smoothly active when sun dips below horizon). */
export interface AtmosphereCelestialState {
  readonly moonDirectionWorld: readonly [number, number, number];
  readonly moonIntensity: number;
  readonly nightAirglow: readonly [number, number, number];
  readonly starIntensity: number;
  readonly lightningSkyFlash: number;
}

/** Shared global wind contract (W1 CPU snapshot contract, W2 GPU GlobalWindField consumer). */
export interface GlobalWindSnapshot {
  readonly revision: number;
  readonly direction: readonly [number, number];
  readonly speedMetersPerSecond: number;
  readonly gustStrength: number;
  readonly gustFrequencyHz: number;
}

export const DEFAULT_ATMOSPHERE_OPTICAL_PROFILE: AtmosphereOpticalProfile = Object.freeze({
  bottomRadiusKm: 6360.0,
  topRadiusKm: 6460.0,
  rayleighScattering: Object.freeze([0.005802, 0.013558, 0.0331] as const),
  rayleighScaleHeightKm: 8.0,
  mieScattering: Object.freeze([0.003996, 0.003996, 0.003996] as const),
  mieExtinction: Object.freeze([0.00444, 0.00444, 0.00444] as const),
  mieScaleHeightKm: 1.2,
  miePhaseG: 0.8,
  ozoneAbsorption: Object.freeze([0.00065, 0.001881, 0.000085] as const),
  groundAlbedo: Object.freeze([0.1, 0.1, 0.1] as const),
  aerialStartDistanceKm: 0.0,
  aerialMaxDistanceKm: 32.0,
});

export const DEFAULT_ATMOSPHERE_CELESTIAL_STATE: AtmosphereCelestialState = Object.freeze({
  moonDirectionWorld: Object.freeze([-0.39036003, -0.8922514, -0.22306285] as const),
  moonIntensity: 0.0,
  nightAirglow: Object.freeze([0.00018, 0.00028, 0.00052] as const),
  starIntensity: 0.0,
  lightningSkyFlash: 0.0,
});

export const DEFAULT_GLOBAL_WIND: GlobalWindSnapshot = Object.freeze({
  revision: 0,
  direction: Object.freeze([1.0, 0.0] as const),
  speedMetersPerSecond: 6.0,
  gustStrength: 0.25,
  gustFrequencyHz: 0.15,
});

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
  readonly opticalRevision?: number;
  readonly celestialRevision?: number;
  readonly windRevision?: number;
  readonly optical?: AtmosphereOpticalProfile;
  readonly celestial?: AtmosphereCelestialState;
  readonly wind?: GlobalWindSnapshot;
  readonly worldToUnit: number;
  /** Unit vector from a world point toward the sun, not light travel direction. */
  readonly sunDirectionWorld: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  /** Actual finite emitter angular radius, independent of the visibility route. */
  readonly sunAngularRadius?: number;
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

export function resolveAtmosphereOpticalProfile(
  snapshot: Pick<PhysicalEnvironmentSnapshot, "optical">
): AtmosphereOpticalProfile {
  return snapshot.optical ?? DEFAULT_ATMOSPHERE_OPTICAL_PROFILE;
}

export function resolveAtmosphereCelestialState(
  snapshot: Pick<PhysicalEnvironmentSnapshot, "celestial" | "sunDirectionWorld">
): AtmosphereCelestialState {
  if (snapshot.celestial !== undefined) {
    return snapshot.celestial;
  }
  // Smooth automatic twilight/night defaults if caller only drives sunDirectionWorld.
  const sunY = snapshot.sunDirectionWorld[1];
  const nightFactor = smoothstep(-0.02, -0.18, sunY);
  const moonDir: [number, number, number] = [
    -snapshot.sunDirectionWorld[0],
    -snapshot.sunDirectionWorld[1],
    -snapshot.sunDirectionWorld[2],
  ];
  return {
    moonDirectionWorld: moonDir,
    moonIntensity: nightFactor * (moonDir[1] > -0.05 ? 1.0 : 0.0),
    nightAirglow: [
      DEFAULT_ATMOSPHERE_CELESTIAL_STATE.nightAirglow[0] * nightFactor,
      DEFAULT_ATMOSPHERE_CELESTIAL_STATE.nightAirglow[1] * nightFactor,
      DEFAULT_ATMOSPHERE_CELESTIAL_STATE.nightAirglow[2] * nightFactor,
    ],
    starIntensity: nightFactor,
    lightningSkyFlash: 0.0,
  };
}

/**
 * Exact 64-step Hillaire 2020 ground-level optical transmittance matching
 * `HILLAIRE_TRANSMITTANCE_WGSL` at `r = bottom + 0.0001 km`.
 * Allows Pass 2B to evaluate physical sun/moon irradiance from the uniform buffer
 * with zero `air_transmittance` texture/sampler slots.
 */
function computeGroundOpticalTransmittance(
  optical: AtmosphereOpticalProfile,
  muIn: number
): readonly [number, number, number] {
  const bottom = optical.bottomRadiusKm;
  const top = optical.topRadiusKm;
  const r = bottom + 0.0001;
  const mu = Math.max(-1.0, Math.min(1.0, muIn));
  const radial = (r - bottom) * (r + bottom);
  if (mu < 0.0 && (r * mu) * (r * mu) - radial >= 0.0) {
    // Below geometric horizon: evaluate at horizon limb for smoothstep continuity.
    const sinH = bottom / r;
    const cosH = -Math.sqrt(Math.max(1.0 - sinH * sinH, 0.0));
    if (mu < cosH - 0.02) {
      return [0.0, 0.0, 0.0];
    }
  }
  const disc = r * r * (mu * mu - 1.0) + top * top;
  const tMax = Math.max(-r * mu + Math.sqrt(Math.max(disc, 0.0)), 0.0);
  if (tMax <= 0.0) {
    return [1.0, 1.0, 1.0];
  }
  const dx = Math.sqrt(Math.max(1.0 - mu * mu, 0.0));
  const dy = mu;
  const steps = 64;
  const dt = tMax / steps;
  const invRay = 1.0 / optical.rayleighScaleHeightKm;
  const invMie = 1.0 / optical.mieScaleHeightKm;
  let tauR = 0.0;
  let tauG = 0.0;
  let tauB = 0.0;
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * dt;
    const px = dx * t;
    const py = r + dy * t;
    const h = Math.max(Math.hypot(px, py) - bottom, 0.0);
    const dRay = Math.exp(-h * invRay);
    const dMie = Math.exp(-h * invMie);
    const dOzo = Math.max(0.0, Math.min(1.0, 1.0 - Math.abs(h - 25.0) / 15.0));
    const extR = Math.max(
      dRay * optical.rayleighScattering[0] + dMie * optical.mieExtinction[0] + dOzo * optical.ozoneAbsorption[0],
      1e-7
    );
    const extG = Math.max(
      dRay * optical.rayleighScattering[1] + dMie * optical.mieExtinction[1] + dOzo * optical.ozoneAbsorption[1],
      1e-7
    );
    const extB = Math.max(
      dRay * optical.rayleighScattering[2] + dMie * optical.mieExtinction[2] + dOzo * optical.ozoneAbsorption[2],
      1e-7
    );
    tauR += extR * dt;
    tauG += extG * dt;
    tauB += extB * dt;
  }
  return [
    Math.max(0.0, Math.min(1.0, Math.exp(-tauR))),
    Math.max(0.0, Math.min(1.0, Math.exp(-tauG))),
    Math.max(0.0, Math.min(1.0, Math.exp(-tauB)))
  ];
}

export function packPhysicalAtmosphereUniform(
  snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
  _generation: number
): ArrayBuffer {
  const optical = resolveAtmosphereOpticalProfile(snapshot);
  const celestial = resolveAtmosphereCelestialState(snapshot);
  const buffer = new ArrayBuffer(PHYSICAL_ATMOSPHERE_UNIFORM_BYTES);
  const f32 = new Float32Array(buffer);
  const u32 = new Uint32Array(buffer);

  // 0..15
  f32[0] = snapshot.sunDirectionWorld[0];
  f32[1] = snapshot.sunDirectionWorld[1];
  f32[2] = snapshot.sunDirectionWorld[2];
  f32[3] = snapshot.worldToUnit;

  // 16..31
  f32[4] = snapshot.sunIrradiance[0];
  f32[5] = snapshot.sunIrradiance[1];
  f32[6] = snapshot.sunIrradiance[2];
  // The old GPU generation float had no consumer; publish the actual source
  // angular extent in that same word. CPU publication generation is unchanged.
  f32[7] = snapshot.sunAngularRadius ?? ATMOSPHERE_SUN_ANGULAR_RADIUS;

  // 32..47
  f32[8] = snapshot.skyLuminanceScale;
  u32[9] = PHYSICAL_LIGHTING_DIAGNOSTICS[snapshot.lightingDiagnostic];
  u32[10] = Number(!(snapshot.source === "physical" && snapshot.aerialPerspectiveEnabled));
  u32[11] = Number(!snapshot.solarEnabled);

  // 48..63
  f32[12] = snapshot.skyIblScale ?? 1.0;
  f32[13] = optical.bottomRadiusKm;
  f32[14] = optical.topRadiusKm;
  f32[15] = optical.miePhaseG;

  // 64..79
  f32[16] = optical.rayleighScattering[0];
  f32[17] = optical.rayleighScattering[1];
  f32[18] = optical.rayleighScattering[2];
  f32[19] = 1.0 / optical.rayleighScaleHeightKm;

  // 80..95
  f32[20] = optical.mieScattering[0];
  f32[21] = optical.mieScattering[1];
  f32[22] = optical.mieScattering[2];
  f32[23] = 1.0 / optical.mieScaleHeightKm;

  // 96..111
  f32[24] = optical.mieExtinction[0];
  f32[25] = optical.mieExtinction[1];
  f32[26] = optical.mieExtinction[2];
  f32[27] = optical.aerialStartDistanceKm;

  // 112..127
  f32[28] = optical.ozoneAbsorption[0];
  f32[29] = optical.ozoneAbsorption[1];
  f32[30] = optical.ozoneAbsorption[2];
  f32[31] = optical.aerialMaxDistanceKm;

  // 128..143
  f32[32] = optical.groundAlbedo[0];
  f32[33] = optical.groundAlbedo[1];
  f32[34] = optical.groundAlbedo[2];
  f32[35] = celestial.moonIntensity;

  // 144..159
  f32[36] = celestial.moonDirectionWorld[0];
  f32[37] = celestial.moonDirectionWorld[1];
  f32[38] = celestial.moonDirectionWorld[2];
  f32[39] = celestial.starIntensity;

  // 160..175
  f32[40] = celestial.nightAirglow[0];
  f32[41] = celestial.nightAirglow[1];
  f32[42] = celestial.nightAirglow[2];
  f32[43] = celestial.lightningSkyFlash;

  // 176..191: Precomputed ground-level solar transmittance (eliminates Pass 2B LUT tap).
  // w = 1.0 marks an authored sun so direct lighting uses exact sunIrradiance without
  // Earth atmospheric transmittance or Hillaire solar-radiance luminance rescaling.
  if (snapshot.source === "authored") {
    f32[44] = 1.0;
    f32[45] = 1.0;
    f32[46] = 1.0;
    f32[47] = 1.0;
  } else {
    const sunLen = Math.hypot(
      snapshot.sunDirectionWorld[0],
      snapshot.sunDirectionWorld[1],
      snapshot.sunDirectionWorld[2]
    );
    const sunMu = sunLen > 1e-6 ? snapshot.sunDirectionWorld[1] / sunLen : 0.0;
    const sunTrans = computeGroundOpticalTransmittance(optical, sunMu);
    f32[44] = sunTrans[0];
    f32[45] = sunTrans[1];
    f32[46] = sunTrans[2];
    f32[47] = 0.0;
  }

  // 192..207: Precomputed ground-level lunar transmittance
  const moonLen = Math.hypot(
    celestial.moonDirectionWorld[0],
    celestial.moonDirectionWorld[1],
    celestial.moonDirectionWorld[2]
  );
  const moonMu = moonLen > 1e-6 ? celestial.moonDirectionWorld[1] / moonLen : 0.0;
  const moonTrans =
    celestial.moonIntensity > 0.0 ? computeGroundOpticalTransmittance(optical, moonMu) : ([0.0, 0.0, 0.0] as const);
  f32[48] = moonTrans[0];
  f32[49] = moonTrans[1];
  f32[50] = moonTrans[2];
  f32[51] = 0.0;

  return buffer;
}

/** Authoritative scene/world input for the dynamic Hillaire 2020 Earth atmosphere profile. */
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

  private opticalValue: AtmosphereOpticalProfile = DEFAULT_ATMOSPHERE_OPTICAL_PROFILE;
  private celestialValue: AtmosphereCelestialState | null = null;
  private windValue: GlobalWindSnapshot = DEFAULT_GLOBAL_WIND;

  opticalRevision = 0;
  celestialRevision = 0;
  windRevision = 0;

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
    this.celestialRevision++;
    this.revision++;
  }

  readonly profile = "hillaire-earth-dynamic" as const;
  worldToUnit = 0.001;
  sunDirectionWorld: [number, number, number] = [0.39036003, 0.8922514, 0.22306285];
  sunIrradiance: [number, number, number] = [1.474, 1.8504, 1.91198];
  skyLuminanceScale = 1;
  skyIblScale = 1;
  lightingDiagnostic: PhysicalLightingDiagnostic = "all";
  aerialPerspectiveEnabled = true;
  shadowLength: [number, number] = [0, 0];
  revision = 0;

  get optical(): AtmosphereOpticalProfile {
    return this.opticalValue;
  }

  get celestial(): AtmosphereCelestialState | null {
    return this.celestialValue;
  }

  get wind(): GlobalWindSnapshot {
    return this.windValue;
  }

  setSun(direction: readonly [number, number, number], irradiance: readonly [number, number, number]): void {
    this.sunDirectionWorld = [...direction] as [number, number, number];
    this.sunIrradiance = [...irradiance] as [number, number, number];
    this.celestialRevision++;
    this.revision++;
  }

  setOpticalProfile(patch: Partial<AtmosphereOpticalProfile>): void {
    const next: AtmosphereOpticalProfile = Object.freeze({
      bottomRadiusKm: patch.bottomRadiusKm ?? this.opticalValue.bottomRadiusKm,
      topRadiusKm: patch.topRadiusKm ?? this.opticalValue.topRadiusKm,
      rayleighScattering: Object.freeze([
        ...(patch.rayleighScattering ?? this.opticalValue.rayleighScattering),
      ]) as readonly [number, number, number],
      rayleighScaleHeightKm: patch.rayleighScaleHeightKm ?? this.opticalValue.rayleighScaleHeightKm,
      mieScattering: Object.freeze([
        ...(patch.mieScattering ?? this.opticalValue.mieScattering),
      ]) as readonly [number, number, number],
      mieExtinction: Object.freeze([
        ...(patch.mieExtinction ?? this.opticalValue.mieExtinction),
      ]) as readonly [number, number, number],
      mieScaleHeightKm: patch.mieScaleHeightKm ?? this.opticalValue.mieScaleHeightKm,
      miePhaseG: patch.miePhaseG ?? this.opticalValue.miePhaseG,
      ozoneAbsorption: Object.freeze([
        ...(patch.ozoneAbsorption ?? this.opticalValue.ozoneAbsorption),
      ]) as readonly [number, number, number],
      groundAlbedo: Object.freeze([
        ...(patch.groundAlbedo ?? this.opticalValue.groundAlbedo),
      ]) as readonly [number, number, number],
      aerialStartDistanceKm: patch.aerialStartDistanceKm ?? this.opticalValue.aerialStartDistanceKm,
      aerialMaxDistanceKm: patch.aerialMaxDistanceKm ?? this.opticalValue.aerialMaxDistanceKm,
    });
    validateOpticalProfile(next);
    this.opticalValue = next;
    this.opticalRevision++;
    this.revision++;
  }

  setCelestial(patch: Partial<AtmosphereCelestialState> | null): void {
    if (patch === null) {
      this.celestialValue = null;
      this.celestialRevision++;
      this.revision++;
      return;
    }
    const base = this.celestialValue ?? DEFAULT_ATMOSPHERE_CELESTIAL_STATE;
    const next: AtmosphereCelestialState = Object.freeze({
      moonDirectionWorld: Object.freeze([
        ...(patch.moonDirectionWorld ?? base.moonDirectionWorld),
      ]) as readonly [number, number, number],
      moonIntensity: patch.moonIntensity ?? base.moonIntensity,
      nightAirglow: Object.freeze([
        ...(patch.nightAirglow ?? base.nightAirglow),
      ]) as readonly [number, number, number],
      starIntensity: patch.starIntensity ?? base.starIntensity,
      lightningSkyFlash: patch.lightningSkyFlash ?? base.lightningSkyFlash,
    });
    validateCelestialState(next);
    this.celestialValue = next;
    this.celestialRevision++;
    this.revision++;
  }

  setWind(patch: Partial<Omit<GlobalWindSnapshot, "revision">>): void {
    const dir = patch.direction ?? this.windValue.direction;
    if (dir.length !== 2 || !dir.every(Number.isFinite)) {
      throw new RangeError("Global wind direction must be a finite 2D vector");
    }
    const len = Math.hypot(dir[0], dir[1]);
    if (len <= 1e-6) {
      throw new RangeError("Global wind direction must be non-zero");
    }
    const speed = patch.speedMetersPerSecond ?? this.windValue.speedMetersPerSecond;
    const gustStrength = patch.gustStrength ?? this.windValue.gustStrength;
    const gustFrequencyHz = patch.gustFrequencyHz ?? this.windValue.gustFrequencyHz;
    if (
      !Number.isFinite(speed) ||
      speed < 0 ||
      !Number.isFinite(gustStrength) ||
      gustStrength < 0 ||
      !Number.isFinite(gustFrequencyHz) ||
      gustFrequencyHz < 0
    ) {
      throw new RangeError("Global wind parameters must be finite and non-negative");
    }
    this.windRevision++;
    this.windValue = Object.freeze({
      revision: this.windRevision,
      direction: Object.freeze([dir[0] / len, dir[1] / len]) as readonly [number, number],
      speedMetersPerSecond: speed,
      gustStrength,
      gustFrequencyHz,
    });
    this.revision++;
  }

  setWorldScale(worldToUnit: number): void {
    if (!Number.isFinite(worldToUnit) || worldToUnit <= 0) {
      throw new RangeError("worldToUnit must be positive");
    }
    this.worldToUnit = worldToUnit;
    this.revision++;
  }

  setSkyLuminanceScale(scale: number): void {
    if (!Number.isFinite(scale) || scale < 0) {
      throw new RangeError("sky luminance scale must be non-negative");
    }
    this.skyLuminanceScale = scale;
    this.revision++;
  }

  /** Scales only the sky IBL used for surface lighting (not the visible sky). */
  setSkyIblScale(scale: number): void {
    if (!Number.isFinite(scale) || scale < 0) {
      throw new RangeError("sky IBL scale must be non-negative");
    }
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
      lutGeneration: 1 + this.opticalRevision,
      opticalRevision: this.opticalRevision,
      celestialRevision: this.celestialRevision,
      windRevision: this.windRevision,
      optical: this.opticalValue,
      celestial: this.celestialValue ?? undefined,
      wind: this.windValue,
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
    if (!this.pending.lutReady) {
      throw new Error("Environment LUT generation is not ready");
    }
    this.current = Object.freeze({ generation, snapshot: this.pending.snapshot, lutReady: true });
    this.pending = null;
    this.nextGeneration++;
    return this.current;
  }

  abort(generation: number): void {
    if (this.pending?.snapshot.generation !== generation) {
      throw new Error("Environment generation is stale");
    }
    this.pending = null;
  }
}

function validateOpticalProfile(profile: AtmosphereOpticalProfile): void {
  if (
    !Number.isFinite(profile.bottomRadiusKm) ||
    !Number.isFinite(profile.topRadiusKm) ||
    profile.bottomRadiusKm <= 0 ||
    profile.topRadiusKm <= profile.bottomRadiusKm
  ) {
    throw new RangeError("Atmosphere planet radii must satisfy 0 < bottomRadiusKm < topRadiusKm");
  }
  if (
    !Number.isFinite(profile.rayleighScaleHeightKm) ||
    profile.rayleighScaleHeightKm <= 0 ||
    !Number.isFinite(profile.mieScaleHeightKm) ||
    profile.mieScaleHeightKm <= 0
  ) {
    throw new RangeError("Atmosphere scale heights must be positive");
  }
  if (!Number.isFinite(profile.miePhaseG) || profile.miePhaseG <= -1 || profile.miePhaseG >= 1) {
    throw new RangeError("Atmosphere Mie phase g must be in (-1, 1)");
  }
  if (
    !Number.isFinite(profile.aerialStartDistanceKm) ||
    profile.aerialStartDistanceKm < 0 ||
    !Number.isFinite(profile.aerialMaxDistanceKm) ||
    profile.aerialMaxDistanceKm <= profile.aerialStartDistanceKm
  ) {
    throw new RangeError("Atmosphere aerial range must satisfy 0 <= start < max");
  }
  const vectors = [
    profile.rayleighScattering,
    profile.mieScattering,
    profile.mieExtinction,
    profile.ozoneAbsorption,
    profile.groundAlbedo,
  ];
  for (const vec of vectors) {
    if (vec.length !== 3 || vec.some((v) => !Number.isFinite(v) || v < 0)) {
      throw new RangeError("Atmosphere optical vectors must have 3 non-negative finite components");
    }
  }
  for (let i = 0; i < 3; i++) {
    if (profile.mieExtinction[i]! < profile.mieScattering[i]!) {
      throw new RangeError("Atmosphere Mie extinction must be >= Mie scattering");
    }
  }
}

function validateCelestialState(celestial: AtmosphereCelestialState): void {
  if (celestial.moonDirectionWorld.length !== 3 || !celestial.moonDirectionWorld.every(Number.isFinite)) {
    throw new RangeError("Moon direction must be a finite 3D vector");
  }
  const len = Math.hypot(...celestial.moonDirectionWorld);
  if (Math.abs(len - 1) > 1e-3) {
    throw new RangeError("Moon direction must be normalized");
  }
  if (
    !Number.isFinite(celestial.moonIntensity) ||
    celestial.moonIntensity < 0 ||
    !Number.isFinite(celestial.starIntensity) ||
    celestial.starIntensity < 0 ||
    !Number.isFinite(celestial.lightningSkyFlash) ||
    celestial.lightningSkyFlash < 0
  ) {
    throw new RangeError("Celestial scalar intensities must be finite and non-negative");
  }
  if (
    celestial.nightAirglow.length !== 3 ||
    celestial.nightAirglow.some((v) => !Number.isFinite(v) || v < 0)
  ) {
    throw new RangeError("Night airglow must have 3 non-negative finite components");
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
  ) {
    throw new RangeError("Environment vectors have invalid dimensions");
  }
  for (const value of [...snapshot.sunDirectionWorld, ...snapshot.sunIrradiance, ...snapshot.shadowLength]) {
    if (!Number.isFinite(value)) {
      throw new RangeError("Environment snapshot contains a non-finite value");
    }
  }
  const length = Math.hypot(...snapshot.sunDirectionWorld);
  if (Math.abs(length - 1) > 1e-3) {
    throw new RangeError("Sun direction must be normalized");
  }
  if (snapshot.shadowLength[0] < 0 || snapshot.shadowLength[1] < 0) {
    throw new RangeError("Shadow lengths must be non-negative");
  }
  if (snapshot.shadowLength[0] !== 0 || snapshot.shadowLength[1] !== 0) {
    throw new RangeError("Nonzero atmosphere shadow length requires the Phase 4 VSM producer");
  }
  if(snapshot.sunAngularRadius!==undefined&&!(Number.isFinite(snapshot.sunAngularRadius)&&snapshot.sunAngularRadius>0&&snapshot.sunAngularRadius<Math.PI/2))
    throw new RangeError("Invalid actual solar angular radius");
  if (snapshot.optical !== undefined) {
    validateOpticalProfile(snapshot.optical);
  }
  if (snapshot.celestial !== undefined) {
    validateCelestialState(snapshot.celestial);
  }
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export const ATMOSPHERE_SUN_ANGULAR_RADIUS = 0.004675;
const ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE = [98242.786222, 69954.398112, 66475.012354] as const;
/** Scale mapping photometric cd/m² / lux into EEngine's default EV100-normalized physical atmosphere units. */
export const ATMOSPHERE_LUMINANCE_SCALE = 0.000013207021769386792;

/**
 * Converts top-of-atmosphere spectral `sunIrradiance` into ground-level linear RGB
 * irradiance matching `atmosphere_sun_irradiance` (`shaders/atmosphere/runtime.ts`),
 * so GI Surface Cache sun bounces share the exact same color & energy as NativeSurface.
 */
export function physicalGroundSunIrradiance(
  sunIrradiance: readonly [number, number, number],
  sunCosine: number,
  optical: AtmosphereOpticalProfile = DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
  radius=ATMOSPHERE_SUN_ANGULAR_RADIUS
): [number, number, number] {
  const mu = Math.max(-1, Math.min(1, sunCosine));
  const t = Math.max(0, Math.min(1, (mu + radius) / (2 * radius)));
  const horizon = t * t * (3 - 2 * t);
  if (horizon <= 0) {
    return [0, 0, 0];
  }

  const r = optical.bottomRadiusKm;
  const topR = optical.topRadiusKm;
  const disc = Math.max(0, r * r * (mu * mu - 1) + topR * topR);
  const dist = Math.max(0, -r * mu + Math.sqrt(disc));
  const steps = 40;
  const dx = dist / steps;
  let odRayleigh = 0;
  let odMie = 0;
  let odOzone = 0;
  const rayScale = 1 / optical.rayleighScaleHeightKm;
  const mieScale = 1 / optical.mieScaleHeightKm;
  for (let i = 0; i <= steps; i++) {
    const s = i * dx;
    const ri = Math.sqrt(s * s + 2 * r * mu * s + r * r);
    const h = Math.max(0, ri - r);
    const w = i === 0 || i === steps ? 0.5 * dx : dx;
    odRayleigh += Math.exp(-h * rayScale) * w;
    odMie += Math.exp(-h * mieScale) * w;
    const ozone = Math.max(0, Math.min(1, 1 - Math.abs(h - 25) / 15));
    odOzone += ozone * w;
  }

  return [0, 1, 2].map((c) => {
    const tau =
      optical.rayleighScattering[c]! * odRayleigh +
      optical.mieExtinction[c]! * odMie +
      optical.ozoneAbsorption[c]! * odOzone;
    return (
      sunIrradiance[c]! *
      Math.exp(-tau) *
      horizon *
      ATMOSPHERE_SUN_RADIANCE_TO_LUMINANCE[c]! *
      ATMOSPHERE_LUMINANCE_SCALE
    );
  }) as [number, number, number];
}
