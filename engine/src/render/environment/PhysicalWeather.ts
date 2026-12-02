/**
 * Immutable CPU weather / volumetric cloud input (W3-R WickedEngine + sebh + Takram physical clouds).
 * Distances and velocities are metres and metres per second, independent of Scene worldToUnit.
 * Changes publish atomically at the next frame boundary; invalid inputs throw immediately.
 * Enabling clouds lazily allocates World noise/BSM and View cloud buffers; disabling releases to 0 B.
 */
import { CLOUD_PARAMETERS_BYTES } from "../../shaders/clouds.js";

export { CLOUD_PARAMETERS_BYTES };

export type CloudQuality = "performance" | "balanced" | "quality";

export interface CloudQualitySpec {
  readonly viewDivisor: 2 | 4;
  readonly viewPhaseStride: 1 | 2 | 4;
  readonly maxSteps: number;
  readonly sunLightSteps: number;
}

/**
 * Explicit W3-R 3-tier quality specifications with strictly distinct VRAM & ray budgets:
 * - performance: 1/4 Res 2x2 temporal checkerboard (target <= 1.0 ms @ 1080p)
 * - balanced:    1/2 Res 2x2 temporal checkerboard (default, target <= 1.8 ms @ 1080p)
 * - quality:     1/2 Res full-rate (1x1 per frame, target <= 3.2 ms @ 1080p)
 */
export const CLOUD_QUALITY_SPECS: Readonly<Record<CloudQuality, CloudQualitySpec>> = Object.freeze({
  performance: Object.freeze({ viewDivisor: 4, viewPhaseStride: 2, maxSteps: 36, sunLightSteps: 4 }),
  balanced: Object.freeze({ viewDivisor: 2, viewPhaseStride: 2, maxSteps: 50, sunLightSteps: 4 }),
  quality: Object.freeze({ viewDivisor: 2, viewPhaseStride: 1, maxSteps: 54, sunLightSteps: 4 }),
});

export interface CloudLayerNoise {
  readonly shapeScale?: number;
  readonly detailScale?: number;
  readonly shapeStretch?: number;
  readonly shapeShear?: number;
  readonly warpAmount?: number;
  readonly warpScale?: number;
}

export interface CloudLayerInput {
  readonly altitude: number;
  readonly thickness: number;
  readonly density: number;
  readonly shape: number;
  readonly detail: number;
  readonly weatherExponent: number;
  readonly heightBias: number;
  readonly filterWidth: number;
  readonly profile: readonly [number, number, number, number];
  readonly type?: "classic" | "cumulus";
  readonly baseSharpness?: number;
  readonly heightVariation?: number;
  readonly topRoundness?: number;
  readonly noise?: CloudLayerNoise;
}

export interface AuthoredWeatherField {
  readonly width: number;
  readonly height: number;
  /** Linear RGBA8 weather field: R = coverage, G = cloud type, B = rain/density, A = 2D cirrus. */
  readonly rgba: Uint8Array<ArrayBuffer>;
}

export interface PhysicalWeatherSnapshot {
  readonly enabled: boolean;
  readonly revision: number;
  readonly quality: CloudQuality;
  readonly coverage: number;
  readonly cloudType: number;
  readonly cirrusCoverage: number;
  readonly cloudBaseAltitude: number;
  readonly cloudThickness: number;
  readonly cirrusAltitude: number;
  readonly densityScale: number;
  readonly erosionStrength: number;
  readonly curlStrength: number;
  readonly phaseG: number;
  /** Retained in snapshot type for transitional callers; ignored by W3-R energy-conserving MS. */
  readonly silverLiningBoost: number;
  /** Multi-scattering per-octave scattering decay factor a in [0, 0.85] (W3-R energy-conserving). */
  readonly multiScatterBoost: number;
  /** Multi-scattering per-octave extinction decay factor b in [0.2, 0.85]. */
  readonly multiScatterExtinction?: number;
  /** WickedEngine ambientGroundMultiplier in [0, 0.85] for height-weighted sky irradiance. */
  readonly ambientGroundMultiplier?: number;
  readonly groundBounceScale: number;
  readonly weatherTileMeters: number;
  readonly wind: readonly [number, number];
  readonly layers: readonly CloudLayerInput[];
  readonly scattering: number;
  readonly absorption: number;
  readonly field: AuthoredWeatherField | null;
  /** Retained for transitional caller compatibility until W4 WeatherController cleanup. */
  readonly prefixBudgetBytes: number;
  readonly shapeScale?: number;
  readonly detailScale?: number;
  readonly marchStepScale?: number;
  readonly marchLightScale?: number;
  readonly viewDivisor?: 1 | 2 | 3 | 4;
  readonly shapeStretch?: number;
  readonly shapeShear?: number;
  readonly warpAmount?: number;
  readonly warpScale?: number;
  readonly viewPhaseStride?: 1 | 2 | 4 | 8;
  readonly cloudUpsample?: "smooth" | "sharp" | "cubic";
  readonly selfShadowSteps?: number;
  readonly selfShadowDistance?: number;
  readonly skyOcclusion?: number;
  readonly noiseFilter?: number;
  readonly marchJitter?: boolean | "spatial";
  readonly historySamples?: number;
  readonly cloudSharpness?: number;
  readonly cloudReactive?: number;
  // W6 pre-allocated intra-cloud lightning point light slot (0 when inactive)
  readonly lightningPosition?: readonly [number, number, number];
  readonly lightningRadius?: number;
  readonly lightningColor?: readonly [number, number, number];
  readonly lightningIntensity?: number;
}

const layer = (altitude: number, thickness: number, density: number, detail = 1): CloudLayerInput =>
  Object.freeze({
    altitude,
    thickness,
    density,
    shape: 1,
    detail,
    weatherExponent: 1,
    heightBias: 0.35,
    filterWidth: 0.6,
    profile: Object.freeze([0, 0, 0.75, 0.25] as const),
  });

export const CLOUD_SHAPE_SCALE_DEFAULT = 3600;
export const CLOUD_DETAIL_SCALE_DEFAULT = 640;
export const CLOUD_VIEW_DIVISOR_DEFAULT = 2;
export const CLOUD_VIEW_PHASE_STRIDE_DEFAULT = 2;

export function resolveCloudGridSpec(
  weather: Pick<PhysicalWeatherSnapshot, "quality" | "viewDivisor" | "viewPhaseStride" | "selfShadowSteps">
): CloudQualitySpec {
  const base = CLOUD_QUALITY_SPECS[weather.quality ?? "balanced"];
  const divisor: 2 | 4 =
    weather.viewDivisor === 2 ? 2 : weather.viewDivisor === 4 ? 4 : base.viewDivisor;
  const stride: 1 | 2 | 4 =
    weather.viewPhaseStride === 1
      ? 1
      : weather.viewPhaseStride === 4
        ? 4
        : weather.viewPhaseStride === 2
          ? 2
          : base.viewPhaseStride;
  const sunSteps =
    weather.selfShadowSteps !== undefined
      ? Math.max(3, Math.min(6, Math.round(weather.selfShadowSteps)))
      : base.sunLightSteps;
  return {
    viewDivisor: divisor,
    viewPhaseStride: stride,
    maxSteps: base.maxSteps,
    sunLightSteps: sunSteps,
  };
}

export function cloudUpsampleMode(weather: {
  readonly cloudUpsample?: "smooth" | "sharp" | "cubic";
  readonly viewDivisor?: number;
}): number {
  const divisor = weather.viewDivisor ?? CLOUD_VIEW_DIVISOR_DEFAULT;
  const mode = weather.cloudUpsample ?? (divisor >= 4 ? "smooth" : "sharp");
  if (mode === "sharp") {
    return divisor >= 4 ? 0 : 1;
  }
  return mode === "cubic" ? 2 : 0;
}

const validScale = (value: number | undefined, low: number, high: number): boolean =>
  value === undefined || (Number.isFinite(value) && value >= low && value <= high);

export class PhysicalWeatherInput {
  private value: PhysicalWeatherSnapshot = Object.freeze({
    enabled: false,
    revision: 0,
    quality: "balanced",
    coverage: 0.52,
    cloudType: 0.58,
    cirrusCoverage: 0.30,
    cloudBaseAltitude: 1500,
    cloudThickness: 3200,
    cirrusAltitude: 10200,
    densityScale: 0.056,
    erosionStrength: 0.68,
    curlStrength: 0.48,
    phaseG: 0.76,
    silverLiningBoost: 0.0,
    multiScatterBoost: 0.78,
    multiScatterExtinction: 0.22,
    ambientGroundMultiplier: 0.38,
    groundBounceScale: 1.0,
    weatherTileMeters: 42000,
    wind: Object.freeze([10, 0] as const),
    layers: Object.freeze([layer(1500, 3200, 0.2), layer(5000, 2000, 0.12), layer(10200, 500, 0.03, 0.2)]),
    scattering: 1,
    absorption: 0.01,
    field: null,
    prefixBudgetBytes: 16 * 1024 * 1024,
    shapeScale: CLOUD_SHAPE_SCALE_DEFAULT,
    detailScale: CLOUD_DETAIL_SCALE_DEFAULT,
    marchStepScale: 1,
  });

  snapshot(): PhysicalWeatherSnapshot {
    return this.value.field
      ? Object.freeze({
          ...this.value,
          field: Object.freeze({ ...this.value.field, rgba: this.value.field.rgba.slice() }),
        })
      : this.value;
  }

  configure(input: Partial<Omit<PhysicalWeatherSnapshot, "revision" | "field">>): void {
    const next = { ...this.value, ...input, revision: this.value.revision + 1 };
    if (
      typeof next.enabled !== "boolean" ||
      !(next.quality === "performance" || next.quality === "balanced" || next.quality === "quality") ||
      !Number.isFinite(next.coverage) ||
      next.coverage < 0 ||
      next.coverage > 1 ||
      !Number.isFinite(next.cloudType) ||
      next.cloudType < 0 ||
      next.cloudType > 1 ||
      !Number.isFinite(next.cirrusCoverage) ||
      next.cirrusCoverage < 0 ||
      next.cirrusCoverage > 1 ||
      !Number.isFinite(next.cloudBaseAltitude) ||
      next.cloudBaseAltitude < 200 ||
      next.cloudBaseAltitude > 20000 ||
      !Number.isFinite(next.cloudThickness) ||
      next.cloudThickness < 200 ||
      next.cloudThickness > 20000 ||
      !Number.isFinite(next.cirrusAltitude) ||
      next.cirrusAltitude < 5000 ||
      next.cirrusAltitude > 25000 ||
      !Number.isFinite(next.densityScale) ||
      next.densityScale < 0 ||
      next.densityScale > 1 ||
      !Number.isFinite(next.erosionStrength) ||
      next.erosionStrength < 0 ||
      next.erosionStrength > 1.5 ||
      !Number.isFinite(next.curlStrength) ||
      next.curlStrength < 0 ||
      next.curlStrength > 2 ||
      !Number.isFinite(next.phaseG) ||
      next.phaseG < 0 ||
      next.phaseG > 0.95 ||
      !Number.isFinite(next.silverLiningBoost) ||
      next.silverLiningBoost < 0 ||
      next.silverLiningBoost > 3 ||
      !Number.isFinite(next.multiScatterBoost) ||
      next.multiScatterBoost < 0 ||
      next.multiScatterBoost > 3 ||
      !validScale(next.multiScatterExtinction, 0.1, 0.95) ||
      !validScale(next.ambientGroundMultiplier, 0.0, 0.95) ||
      !Number.isFinite(next.groundBounceScale) ||
      next.groundBounceScale < 0 ||
      next.groundBounceScale > 2 ||
      !Number.isFinite(next.weatherTileMeters) ||
      next.weatherTileMeters < 4000 ||
      next.weatherTileMeters > 300000 ||
      next.wind.length !== 2 ||
      next.wind.some((v) => !Number.isFinite(v)) ||
      !Number.isInteger(next.prefixBudgetBytes) ||
      next.prefixBudgetBytes < 512 ||
      next.prefixBudgetBytes > 256 * 1024 * 1024 ||
      next.prefixBudgetBytes % 512 !== 0 ||
      next.layers.length !== 3 ||
      !Number.isFinite(next.scattering) ||
      next.scattering < 0 ||
      !Number.isFinite(next.absorption) ||
      next.absorption < 0 ||
      !validScale(next.shapeScale, 500, 200000) ||
      !validScale(next.detailScale, 50, 50000) ||
      !validScale(next.marchStepScale, 0.1, 4) ||
      !validScale(next.marchLightScale, 0.1, 4) ||
      !(
        next.viewDivisor === undefined ||
        next.viewDivisor === 1 ||
        next.viewDivisor === 2 ||
        next.viewDivisor === 3 ||
        next.viewDivisor === 4
      ) ||
      !validScale(next.shapeStretch, 1, 16) ||
      !validScale(next.shapeShear, -5000, 5000) ||
      !validScale(next.warpAmount, 0, 20000) ||
      !validScale(next.warpScale, 100, 200000) ||
      !(
        next.viewPhaseStride === undefined ||
        next.viewPhaseStride === 1 ||
        next.viewPhaseStride === 2 ||
        next.viewPhaseStride === 4 ||
        next.viewPhaseStride === 8
      ) ||
      !(
        next.cloudUpsample === undefined ||
        next.cloudUpsample === "smooth" ||
        next.cloudUpsample === "sharp" ||
        next.cloudUpsample === "cubic"
      ) ||
      !(
        next.selfShadowSteps === undefined ||
        (Number.isInteger(next.selfShadowSteps) && next.selfShadowSteps >= 2 && next.selfShadowSteps <= 8)
      ) ||
      !validScale(next.selfShadowDistance, 100, 10000) ||
      !validScale(next.skyOcclusion, 0, 20) ||
      !validScale(next.noiseFilter, 0, 8) ||
      !(next.marchJitter === undefined || typeof next.marchJitter === "boolean" || next.marchJitter === "spatial") ||
      !validScale(next.cloudSharpness, 0, 1) ||
      !validScale(next.cloudReactive, 0, 1) ||
      !(
        next.historySamples === undefined ||
        (Number.isInteger(next.historySamples) && next.historySamples >= 1 && next.historySamples <= 63)
      ) ||
      !validScale(next.lightningRadius, 0, 50000) ||
      !validScale(next.lightningIntensity, 0, 1000)
    ) {
      throw new RangeError("Invalid physical weather input");
    }
    const layers = next.layers.map((l) => {
      const { type, noise, ...numeric } = l;
      if (
        !(type === undefined || type === "classic" || type === "cumulus") ||
        (noise !== undefined &&
          (typeof noise !== "object" ||
            !validScale(noise.shapeScale, 500, 200000) ||
            !validScale(noise.detailScale, 50, 50000) ||
            !validScale(noise.shapeStretch, 1, 16) ||
            !validScale(noise.shapeShear, -5000, 5000) ||
            !validScale(noise.warpAmount, 0, 20000) ||
            !validScale(noise.warpScale, 100, 200000))) ||
        Object.values(numeric)
          .flat()
          .some((v) => !Number.isFinite(v)) ||
        !validScale(l.baseSharpness, 0.005, 0.8) ||
        !validScale(l.heightVariation, 0, 0.95) ||
        !validScale(l.topRoundness, 0.5, 12) ||
        l.altitude < 0 ||
        l.thickness <= 0 ||
        l.altitude + l.thickness > 60000 ||
        l.density < 0 ||
        l.shape < 0 ||
        l.shape > 1 ||
        l.detail < 0 ||
        l.detail > 1 ||
        l.weatherExponent <= 0 ||
        l.heightBias <= 0 ||
        l.filterWidth <= 0 ||
        l.filterWidth > 1 ||
        l.profile.length !== 4
      ) {
        throw new RangeError("Invalid cloud layer input");
      }
      return Object.freeze({
        ...l,
        profile: Object.freeze([...l.profile]) as CloudLayerInput["profile"],
        ...(l.noise ? { noise: Object.freeze({ ...l.noise }) } : {}),
      });
    });

    // Sync explicit layers[0] altitude/thickness if caller mutated legacy layers without cloudBaseAltitude
    const cloudBaseAltitude =
      input.cloudBaseAltitude !== undefined
        ? next.cloudBaseAltitude
        : input.layers !== undefined
          ? Math.max(200, layers[0]!.altitude)
          : next.cloudBaseAltitude;
    const cloudThickness =
      input.cloudThickness !== undefined
        ? next.cloudThickness
        : input.layers !== undefined
          ? Math.max(200, layers[0]!.thickness)
          : next.cloudThickness;

    this.value = Object.freeze({
      ...next,
      cloudBaseAltitude,
      cloudThickness,
      layers: Object.freeze(layers),
      wind: Object.freeze([...next.wind]) as readonly [number, number],
    });
  }

  setField(field: AuthoredWeatherField | null): void {
    if (
      field &&
      (!Number.isInteger(field.width) ||
        !Number.isInteger(field.height) ||
        field.width < 1 ||
        field.height < 1 ||
        field.width > 4096 ||
        field.height > 4096 ||
        field.rgba.length !== field.width * field.height * 4)
    ) {
      throw new RangeError("Weather field requires complete RGBA8 coverage within 4096 squared");
    }
    this.value = Object.freeze({
      ...this.value,
      revision: this.value.revision + 1,
      field: field ? Object.freeze({ ...field, rgba: field.rgba.slice() }) : null,
    });
  }
}

export interface PackCloudParametersOptions {
  readonly windAdvectXZ?: readonly [number, number];
  readonly windDir?: readonly [number, number];
  readonly moonDirection?: readonly [number, number, number];
  readonly moonIntensity?: number;
  readonly groundAlbedo?: readonly [number, number, number];
  readonly skyLuminanceScale?: number;
  readonly lightX?: readonly [number, number, number];
  readonly lightY?: readonly [number, number, number];
  readonly lightZ?: readonly [number, number, number];
  readonly cascade0Anchor?: readonly [number, number, number];
  readonly cascade1Anchor?: readonly [number, number, number];
  readonly cascade0Extent?: number;
  readonly cascade1Extent?: number;
}

/**
 * Packs the 288-byte (18 vec4f) W3-R CloudParameters uniform matching CLOUD_TYPES_WGSL.
 */
export function packCloudParameters(
  weather: PhysicalWeatherSnapshot,
  time: number,
  worldToUnit: number,
  sun: readonly number[],
  irradiance: readonly number[],
  anchor: readonly number[],
  options?: PackCloudParametersOptions
): Float32Array<ArrayBuffer> {
  const data = new Float32Array(CLOUD_PARAMETERS_BYTES / 4);
  const spec = resolveCloudGridSpec(weather);
  const densityScale = weather.densityScale * Math.max(weather.scattering, 0);
  const absRatio =
    weather.scattering + weather.absorption > 1e-6
      ? Math.min(0.45, Math.max(0.01, weather.absorption / (weather.scattering + weather.absorption)))
      : 0.01;

  const advect = options?.windAdvectXZ ?? [weather.wind[0] * time, weather.wind[1] * time];
  const wLen = Math.hypot(weather.wind[0], weather.wind[1]);
  const wDir = options?.windDir ?? (wLen > 1e-4 ? [weather.wind[0] / wLen, weather.wind[1] / wLen] : [1, 0]);
  const moonDir = options?.moonDirection ?? [0, -1, 0];
  const moonInt = options?.moonIntensity ?? 0;
  const gAlbedo = options?.groundAlbedo ?? [0.1, 0.1, 0.1];
  const skyScale = options?.skyLuminanceScale ?? 1.0;

  const lx = options?.lightX ?? [1, 0, 0];
  const ly = options?.lightY ?? [0, 0, 1];
  const lz = options?.lightZ ?? [sun[0] ?? 0, sun[1] ?? 1, sun[2] ?? 0];
  const c0 = options?.cascade0Anchor ?? [anchor[0] ?? 0, anchor[1] ?? 0, anchor[2] ?? 0];
  const c1 = options?.cascade1Anchor ?? c0;
  const ext0 = options?.cascade0Extent ?? 14000;
  const ext1 = options?.cascade1Extent ?? 65000;

  // Strictly energy-conserving multi-scattering decay factors (a <= 0.82, b in [0.15, 0.85])
  const msScattering = Math.max(0.0, Math.min(0.82, weather.multiScatterBoost > 0.9 ? 0.78 : weather.multiScatterBoost));
  const msExtinction = Math.max(0.15, Math.min(0.85, weather.multiScatterExtinction ?? 0.22));
  const ambientGroundMult = Math.max(0.0, Math.min(0.85, weather.ambientGroundMultiplier ?? 0.38));

  const jitterMode = weather.marchJitter === false ? 0 : weather.marchJitter === "spatial" ? 2 : 1;
  const lPos = weather.lightningPosition ?? [0, 0, 0];
  const lCol = weather.lightningColor ?? [0.7, 0.85, 1.0];

  // 0: control
  data.set([Number(weather.enabled), weather.coverage, time, worldToUnit], 0);
  // 1: sun_scattering
  data.set([sun[0] ?? 0, sun[1] ?? 1, sun[2] ?? 0, densityScale], 4);
  // 2: irradiance_absorption
  data.set([irradiance[0] ?? 0, irradiance[1] ?? 0, irradiance[2] ?? 0, absRatio], 8);
  // 3: shell_and_cirrus
  data.set(
    [
      weather.cloudBaseAltitude,
      weather.cloudBaseAltitude + weather.cloudThickness,
      weather.cirrusAltitude,
      weather.cirrusCoverage,
    ],
    12
  );
  // 4: shaping
  data.set(
    [
      weather.cloudType,
      weather.erosionStrength,
      weather.curlStrength,
      weather.shapeScale ?? CLOUD_SHAPE_SCALE_DEFAULT,
    ],
    16
  );
  // 5: detail_and_wind
  data.set(
    [
      weather.detailScale ?? CLOUD_DETAIL_SCALE_DEFAULT,
      weather.weatherTileMeters,
      advect[0],
      advect[1],
    ],
    20
  );
  // 6: wind_shear (w = energy-conserving MS scattering decay factor a)
  data.set([wDir[0], wDir[1], weather.shapeShear ?? 520, msScattering], 24);
  // 7: lighting (w = energy-conserving MS extinction decay factor b)
  data.set(
    [
      spec.sunLightSteps,
      weather.selfShadowDistance ?? 2600,
      weather.phaseG,
      msExtinction,
    ],
    28
  );
  // 8: march
  data.set([spec.maxSteps, 2.5, jitterMode, weather.cloudReactive ?? 0.35], 32);
  // 9: light_x
  data.set([lx[0], lx[1], lx[2], ext0], 36);
  // 10: light_y
  data.set([ly[0], ly[1], ly[2], ext1], 40);
  // 11: light_z (w = WickedEngine ambientGroundMultiplier)
  data.set([lz[0], lz[1], lz[2], ambientGroundMult], 44);
  // 12: cascade0_anchor (w = BSM extinction scale)
  data.set([c0[0], c0[1], c0[2], 1.0], 48);
  // 13: cascade1_anchor (w = groundBounceScale)
  data.set([c1[0], c1[1], c1[2], weather.groundBounceScale], 52);
  // 14: ambient_and_moon
  data.set([moonDir[0], moonDir[1], moonDir[2], moonInt], 56);
  // 15: ground_albedo_and_sky
  data.set([gAlbedo[0], gAlbedo[1], gAlbedo[2], skyScale], 60);
  // 16: lightning_pos_radius
  data.set([lPos[0], lPos[1], lPos[2], weather.lightningRadius ?? 0], 64);
  // 17: lightning_color_intensity
  data.set([lCol[0], lCol[1], lCol[2], weather.lightningIntensity ?? 0], 68);

  return data;
}
