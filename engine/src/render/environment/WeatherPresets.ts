/**
 * W4 physically calibrated weather preset catalog & 24-hour auto-exposure policy.
 *
 * Presets cover:
 * - 7 active Phase 1 regimes (clear, fairCumulus, partlyCloudy, overcast, morningMist, goldenDusk, moonlitNight)
 * - 4 Phase 2/3 forward-compatible regimes (lightRain, storm, snowfall, blizzard) that drive
 *   Phase 1 atmosphere/clouds/fog/wind + physical inertia today and hand off precipitation/lightning/surface
 *   targets cleanly to W5-W7 with zero ABI churn.
 */
import type { ExposureSettings } from "../temporal/ExposureSettings.js";

export const WEATHER_PRESET_IDS = Object.freeze([
  "clear",
  "fairCumulus",
  "partlyCloudy",
  "overcast",
  "morningMist",
  "goldenDusk",
  "moonlitNight",
  "lightRain",
  "storm",
  "snowfall",
  "blizzard",
] as const);

export type WeatherPresetId = (typeof WEATHER_PRESET_IDS)[number];

export type PrecipitationType = "none" | "rain" | "snow";

export type Vec3Tuple = readonly [number, number, number];

export interface WeatherAtmospherePreset {
  readonly rayleighScale: number;
  readonly hazeTurbidity: number;
  readonly ozoneScale: number;
  readonly groundAlbedo: Vec3Tuple;
}

export interface WeatherCloudPreset {
  readonly enabled: boolean;
  readonly coverage: number;
  readonly cloudType: number;
  readonly cirrusCoverage: number;
  readonly cloudBaseAltitude: number;
  readonly cloudThickness: number;
  readonly densityScale: number;
  readonly shapeScale: number;
  readonly detailScale: number;
  readonly erosionStrength: number;
  readonly curlStrength: number;
  readonly phaseG: number;
  readonly multiScatterBoost: number;
  readonly multiScatterExtinction: number;
  readonly ambientGroundMultiplier: number;
  readonly groundBounceScale: number;
  readonly selfShadowDistance: number;
  readonly weatherTileMeters: number;
}

export interface WeatherFogPreset {
  readonly enabled: boolean;
  readonly froxelEnabled: boolean;
  readonly visibilityKm: number;
  readonly baseHeight: number;
  readonly heightFalloff: number;
  readonly secondDensity: number;
  readonly secondBaseHeight: number;
  readonly secondHeightFalloff: number;
  readonly phaseG: number;
  readonly noiseStrength: number;
  readonly noiseScale: number;
  readonly skyContribution: number;
  readonly startDistance: number;
  readonly maxDistance: number;
  readonly maxOpacity: number;
  readonly fogColor: Vec3Tuple;
  readonly inscatterColor: Vec3Tuple;
  readonly inscatterExponent: number;
  readonly emissiveColor: Vec3Tuple;
  readonly shadows: boolean;
}

export interface WeatherLightShaftsPreset {
  readonly enabled: boolean;
  readonly intensity: number;
  readonly decay: number;
  readonly density: number;
}

export interface WeatherWindPreset {
  readonly directionDeg: number;
  readonly speedMetersPerSecond: number;
  readonly gustStrength: number;
  readonly gustFrequencyHz: number;
}

export interface WeatherPrecipitationPreset {
  readonly type: PrecipitationType;
  readonly intensity: number;
}

export interface WeatherLightningPreset {
  readonly frequency: number;
  readonly activity: number;
}

export interface WeatherPresetDefinition {
  readonly id: WeatherPresetId;
  readonly label: string;
  readonly recommendedTimeOfDay: number;
  readonly sunStrength: number;
  readonly skyLuminanceScale: number;
  readonly atmosphere: WeatherAtmospherePreset;
  readonly clouds: WeatherCloudPreset;
  readonly fog: WeatherFogPreset;
  readonly lightShafts: WeatherLightShaftsPreset;
  readonly wind: WeatherWindPreset;
  readonly precipitation: WeatherPrecipitationPreset;
  readonly lightning: WeatherLightningPreset;
}

/**
 * Calibrated 24-hour GpuRadiometryPass auto-exposure policy for EEngine physical sky & weather.
 * Uses the native 4-point UE-style compensationCurve so bright sunlit cumulus stays crisp without
 * highlight clipping, golden hour keeps rich contrast, and moonlit nights stay authentically dark
 * with crisp stars instead of lifting midnight into grey daylight.
 */
export const WEATHER_AUTO_EXPOSURE_SETTINGS: Readonly<Partial<ExposureSettings>> = Object.freeze({
  minLogLuminance: -12,
  maxLogLuminance: 16,
  lowPercentile: 0.35,
  highPercentile: 0.88,
  highlightPercentile: 0.99,
  highlightHeadroom: 3.2,
  keyValue: 0.18,
  speedUp: 2.5,
  speedDown: 1.2,
  minAdaptedLogLuminance: -7.2,
  maxAdaptedLogLuminance: 6.0,
  meteringCenterWeight: 0.35,
  highlightBand: 0.02,
  compensationCurve: Object.freeze([
    Object.freeze([-7.2, -1.15] as const),
    Object.freeze([-4.6, 0.55] as const),
    Object.freeze([-3.0, 1.35] as const),
    Object.freeze([-1.5, 2.30] as const),
  ] as const),
});

const BASE_CLOUDS: WeatherCloudPreset = Object.freeze({
  enabled: true,
  coverage: 0.50,
  cloudType: 0.54,
  cirrusCoverage: 0.42,
  cloudBaseAltitude: 1480,
  cloudThickness: 4500,
  densityScale: 0.074,
  shapeScale: 3000,
  detailScale: 480,
  erosionStrength: 0.72,
  curlStrength: 0.54,
  phaseG: 0.80,
  multiScatterBoost: 0.80,
  multiScatterExtinction: 0.30,
  ambientGroundMultiplier: 0.44,
  groundBounceScale: 0.24,
  selfShadowDistance: 3600,
  weatherTileMeters: 56000,
});

const BASE_FOG: WeatherFogPreset = Object.freeze({
  enabled: true,
  froxelEnabled: true,
  visibilityKm: 20.0,
  baseHeight: 30,
  heightFalloff: 0.015,
  secondDensity: 0.5,
  secondBaseHeight: 5,
  secondHeightFalloff: 0.05,
  phaseG: 0.64,
  noiseStrength: 0.18,
  noiseScale: 0.018,
  skyContribution: 1.0,
  startDistance: 0,
  maxDistance: 100000,
  maxOpacity: 1.0,
  fogColor: Object.freeze([0.94, 0.97, 1.0] as const),
  inscatterColor: Object.freeze([1.0, 0.96, 0.88] as const),
  inscatterExponent: 6.0,
  emissiveColor: Object.freeze([0.0, 0.0, 0.0] as const),
  shadows: true,
});

const BASE_ATMOSPHERE: WeatherAtmospherePreset = Object.freeze({
  rayleighScale: 1.0,
  hazeTurbidity: 0.9,
  ozoneScale: 1.05,
  groundAlbedo: Object.freeze([0.09, 0.11, 0.13] as const),
});

function makePreset(
  id: WeatherPresetId,
  label: string,
  recommendedTimeOfDay: number,
  spec: {
    sunStrength?: number;
    skyLuminanceScale?: number;
    atmosphere?: Partial<WeatherAtmospherePreset>;
    clouds?: Partial<WeatherCloudPreset>;
    fog?: Partial<WeatherFogPreset>;
    lightShafts?: Partial<WeatherLightShaftsPreset>;
    wind?: Partial<WeatherWindPreset>;
    precipitation?: Partial<WeatherPrecipitationPreset>;
    lightning?: Partial<WeatherLightningPreset>;
  }
): WeatherPresetDefinition {
  const atmosphere: WeatherAtmospherePreset = Object.freeze({
    ...BASE_ATMOSPHERE,
    ...spec.atmosphere,
    groundAlbedo: Object.freeze([
      ...(spec.atmosphere?.groundAlbedo ?? BASE_ATMOSPHERE.groundAlbedo),
    ] as const),
  });
  const clouds: WeatherCloudPreset = Object.freeze({
    ...BASE_CLOUDS,
    ...spec.clouds,
  });
  const fog: WeatherFogPreset = Object.freeze({
    ...BASE_FOG,
    ...spec.fog,
    fogColor: Object.freeze([
      ...(spec.fog?.fogColor ?? BASE_FOG.fogColor),
    ] as const),
    inscatterColor: Object.freeze([
      ...(spec.fog?.inscatterColor ?? BASE_FOG.inscatterColor),
    ] as const),
    emissiveColor: Object.freeze([
      ...(spec.fog?.emissiveColor ?? BASE_FOG.emissiveColor),
    ] as const),
  });
  const lightShafts: WeatherLightShaftsPreset = Object.freeze({
    enabled: false,
    intensity: 0.32,
    decay: 0.94,
    density: 0.85,
    ...spec.lightShafts,
  });
  const wind: WeatherWindPreset = Object.freeze({
    directionDeg: 40,
    speedMetersPerSecond: 6.0,
    gustStrength: 0.25,
    gustFrequencyHz: 0.15,
    ...spec.wind,
  });
  const precipitation: WeatherPrecipitationPreset = Object.freeze({
    type: "none",
    intensity: 0.0,
    ...spec.precipitation,
  });
  const lightning: WeatherLightningPreset = Object.freeze({
    frequency: 0.0,
    activity: 0.0,
    ...spec.lightning,
  });

  return Object.freeze({
    id,
    label,
    recommendedTimeOfDay,
    sunStrength: spec.sunStrength ?? 1.8,
    skyLuminanceScale: spec.skyLuminanceScale ?? 1.5,
    atmosphere,
    clouds,
    fog,
    lightShafts,
    wind,
    precipitation,
    lightning,
  });
}

export const WEATHER_PRESETS: Readonly<Record<WeatherPresetId, WeatherPresetDefinition>> = Object.freeze({
  clear: makePreset("clear", "晴空万里", 13.0, {
    atmosphere: { hazeTurbidity: 0.65, ozoneScale: 1.1 },
    clouds: { coverage: 0.14, cloudType: 0.32, cirrusCoverage: 0.16, densityScale: 0.044 },
    fog: { visibilityKm: 36.0, secondDensity: 0.15, noiseStrength: 0.08, phaseG: 0.56 },
    wind: { directionDeg: 45, speedMetersPerSecond: 3.5, gustStrength: 0.15 },
  }),

  fairCumulus: makePreset("fairCumulus", "晴空 · 蓬松积云", 13.5, {
    atmosphere: { hazeTurbidity: 0.82, ozoneScale: 1.12 },
    clouds: {
      coverage: 0.48,
      cloudType: 0.54,
      cirrusCoverage: 0.42,
      cloudBaseAltitude: 1480,
      cloudThickness: 4600,
      densityScale: 0.076,
    },
    fog: { visibilityKm: 24.0, secondDensity: 0.40, noiseStrength: 0.14, phaseG: 0.64 },
    wind: { directionDeg: 45, speedMetersPerSecond: 5.5, gustStrength: 0.22 },
  }),

  partlyCloudy: makePreset("partlyCloudy", "多云间晴 · 银边云海", 10.2, {
    atmosphere: { hazeTurbidity: 0.96, ozoneScale: 1.15 },
    clouds: {
      coverage: 0.56,
      cloudType: 0.58,
      cirrusCoverage: 0.48,
      cloudBaseAltitude: 1450,
      cloudThickness: 4800,
      densityScale: 0.078,
      erosionStrength: 0.72,
      curlStrength: 0.54,
      detailScale: 480,
      phaseG: 0.82,
      multiScatterBoost: 0.81,
      multiScatterExtinction: 0.29,
      ambientGroundMultiplier: 0.42,
      groundBounceScale: 0.22,
    },
    fog: { visibilityKm: 18.0, secondDensity: 0.68, noiseStrength: 0.18, phaseG: 0.68 },
    lightShafts: { enabled: true, intensity: 0.24, decay: 0.94, density: 0.82 },
    wind: { directionDeg: 52, speedMetersPerSecond: 7.2, gustStrength: 0.3 },
  }),

  overcast: makePreset("overcast", "厚云阴天", 14.5, {
    sunStrength: 1.35,
    skyLuminanceScale: 1.35,
    atmosphere: { hazeTurbidity: 1.45, ozoneScale: 0.95 },
    clouds: {
      coverage: 0.86,
      cloudType: 0.44,
      cirrusCoverage: 0.55,
      cloudBaseAltitude: 1200,
      cloudThickness: 3000,
      densityScale: 0.078,
      erosionStrength: 0.64,
      ambientGroundMultiplier: 0.42,
    },
    fog: { visibilityKm: 6.5, secondDensity: 1.4, noiseStrength: 0.28, phaseG: 0.55, skyContribution: 0.9 },
    wind: { directionDeg: 65, speedMetersPerSecond: 8.5, gustStrength: 0.35 },
  }),

  morningMist: makePreset("morningMist", "日出 · 晨雾体积光", 7.15, {
    atmosphere: { hazeTurbidity: 1.18, ozoneScale: 1.32 },
    clouds: {
      coverage: 0.48,
      cloudType: 0.48,
      cirrusCoverage: 0.52,
      cloudBaseAltitude: 1500,
      cloudThickness: 3800,
      densityScale: 0.068,
      ambientGroundMultiplier: 0.40,
      groundBounceScale: 0.42,
    },
    fog: {
      visibilityKm: 3.6,
      baseHeight: 28,
      heightFalloff: 0.025,
      secondDensity: 3.2,
      secondBaseHeight: 7,
      secondHeightFalloff: 0.085,
      phaseG: 0.78,
      noiseStrength: 0.30,
      noiseScale: 0.024,
      skyContribution: 0.95,
      inscatterColor: [1.0, 0.88, 0.68],
      inscatterExponent: 8.0,
    },
    lightShafts: { enabled: true, intensity: 0.34, decay: 0.95, density: 0.86 },
    wind: { directionDeg: 35, speedMetersPerSecond: 5.5, gustStrength: 0.26 },
  }),

  goldenDusk: makePreset("goldenDusk", "金色黄昏", 16.92, {
    atmosphere: { hazeTurbidity: 1.38, ozoneScale: 1.48 },
    clouds: {
      coverage: 0.56,
      cloudType: 0.58,
      cirrusCoverage: 0.58,
      cloudBaseAltitude: 1450,
      cloudThickness: 4600,
      densityScale: 0.074,
      phaseG: 0.82,
      multiScatterBoost: 0.81,
      multiScatterExtinction: 0.29,
      ambientGroundMultiplier: 0.42,
      groundBounceScale: 0.22,
    },
    fog: {
      visibilityKm: 5.8,
      baseHeight: 28,
      heightFalloff: 0.022,
      secondDensity: 2.2,
      secondBaseHeight: 6,
      secondHeightFalloff: 0.07,
      phaseG: 0.78,
      noiseStrength: 0.26,
      skyContribution: 0.95,
      fogColor: [0.99, 0.95, 0.90],
      inscatterColor: [1.0, 0.78, 0.54],
      inscatterExponent: 9.0,
    },
    lightShafts: { enabled: true, intensity: 0.32, decay: 0.95, density: 0.86 },
    wind: { directionDeg: 25, speedMetersPerSecond: 5.2, gustStrength: 0.22 },
  }),

  moonlitNight: makePreset("moonlitNight", "月夜 · 繁星流云", 23.25, {
    sunStrength: 1.2,
    skyLuminanceScale: 1.2,
    atmosphere: { hazeTurbidity: 0.95, ozoneScale: 1.0 },
    clouds: {
      coverage: 0.44,
      cloudType: 0.42,
      cirrusCoverage: 0.36,
      cloudBaseAltitude: 1500,
      cloudThickness: 2200,
      densityScale: 0.032,
    },
    fog: {
      visibilityKm: 5.5,
      baseHeight: 34,
      heightFalloff: 0.024,
      secondDensity: 1.2,
      secondBaseHeight: 6,
      secondHeightFalloff: 0.045,
      phaseG: 0.6,
      noiseStrength: 0.28,
      noiseScale: 0.022,
      skyContribution: 0.9,
      shadows: false,
    },
    wind: { directionDeg: 210, speedMetersPerSecond: 4.8, gustStrength: 0.2 },
  }),

  // Phase 2/3 forward-compatible meteorological regimes
  lightRain: makePreset("lightRain", "细雨微雾", 15.0, {
    sunStrength: 1.25,
    skyLuminanceScale: 1.25,
    atmosphere: { hazeTurbidity: 1.7, ozoneScale: 0.95 },
    clouds: {
      coverage: 0.84,
      cloudType: 0.55,
      cirrusCoverage: 0.5,
      cloudBaseAltitude: 950,
      cloudThickness: 3200,
      densityScale: 0.082,
      ambientGroundMultiplier: 0.42,
    },
    fog: { visibilityKm: 4.2, secondDensity: 1.8, noiseStrength: 0.34, phaseG: 0.58, skyContribution: 0.82 },
    wind: { directionDeg: 75, speedMetersPerSecond: 9.5, gustStrength: 0.42 },
    precipitation: { type: "rain", intensity: 0.35 },
  }),

  storm: makePreset("storm", "雷暴积雨云", 16.5, {
    sunStrength: 1.05,
    skyLuminanceScale: 1.05,
    atmosphere: { hazeTurbidity: 2.1, ozoneScale: 1.05 },
    clouds: {
      coverage: 0.82,
      cloudType: 0.94,
      cirrusCoverage: 0.62,
      cloudBaseAltitude: 1050,
      cloudThickness: 5400,
      densityScale: 0.098,
      erosionStrength: 0.68,
      curlStrength: 0.66,
      ambientGroundMultiplier: 0.40,
      groundBounceScale: 0.22,
    },
    fog: { visibilityKm: 2.4, secondDensity: 2.6, noiseStrength: 0.44, phaseG: 0.62, skyContribution: 0.72 },
    wind: { directionDeg: 95, speedMetersPerSecond: 16.5, gustStrength: 0.75, gustFrequencyHz: 0.28 },
    precipitation: { type: "rain", intensity: 0.9 },
    lightning: { frequency: 0.85, activity: 0.9 },
  }),

  snowfall: makePreset("snowfall", "静谧降雪", 11.0, {
    sunStrength: 1.5,
    skyLuminanceScale: 1.5,
    atmosphere: { hazeTurbidity: 1.15, ozoneScale: 1.08, groundAlbedo: [0.8, 0.85, 0.92] },
    clouds: {
      coverage: 0.66,
      cloudType: 0.36,
      cirrusCoverage: 0.45,
      cloudBaseAltitude: 1100,
      cloudThickness: 2000,
      densityScale: 0.052,
      ambientGroundMultiplier: 0.78,
    },
    fog: {
      visibilityKm: 4.5,
      secondDensity: 1.35,
      noiseStrength: 0.28,
      phaseG: 0.52,
      inscatterColor: [0.94, 0.97, 1.0],
      inscatterExponent: 4.0,
    },
    wind: { directionDeg: 15, speedMetersPerSecond: 5.0, gustStrength: 0.25 },
    precipitation: { type: "snow", intensity: 0.5 },
  }),

  blizzard: makePreset("blizzard", "暴风雪", 14.0, {
    sunStrength: 1.35,
    skyLuminanceScale: 1.65,
    atmosphere: { hazeTurbidity: 2.0, ozoneScale: 1.0, groundAlbedo: [0.86, 0.9, 0.95] },
    clouds: {
      coverage: 0.9,
      cloudType: 0.55,
      cirrusCoverage: 0.6,
      cloudBaseAltitude: 850,
      cloudThickness: 2300,
      densityScale: 0.054,
      ambientGroundMultiplier: 0.84,
    },
    fog: {
      visibilityKm: 0.85,
      secondDensity: 3.8,
      noiseStrength: 0.48,
      phaseG: 0.48,
      skyContribution: 0.95,
      inscatterColor: [0.94, 0.97, 1.0],
      inscatterExponent: 3.0,
    },
    wind: { directionDeg: 350, speedMetersPerSecond: 19.0, gustStrength: 0.85, gustFrequencyHz: 0.32 },
    precipitation: { type: "snow", intensity: 1.0 },
  }),
});

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpVec3(a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple {
  return Object.freeze([lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)] as const);
}

function lerpAngleDeg(a: number, b: number, t: number): number {
  const delta = ((((b - a) % 360) + 540) % 360) - 180;
  return (((a + delta * t) % 360) + 360) % 360;
}

/**
 * Pure deterministic preset interpolation across all atmosphere, cloud, fog, wind,
 * precipitation, and lightning channels.
 */
export function blendWeatherPresets(
  from: WeatherPresetDefinition,
  to: WeatherPresetDefinition,
  tIn: number
): WeatherPresetDefinition {
  const t = Math.max(0, Math.min(1, tIn));
  if (t <= 0) {
    return from;
  }
  if (t >= 1) {
    return to;
  }
  const precipType: PrecipitationType =
    to.precipitation.type !== "none" && (from.precipitation.type === "none" || t >= 0.5)
      ? to.precipitation.type
      : from.precipitation.type;
  const precipIntensity =
    from.precipitation.type === to.precipitation.type
      ? lerp(from.precipitation.intensity, to.precipitation.intensity, t)
      : t < 0.5
        ? lerp(from.precipitation.intensity, 0, t * 2)
        : lerp(0, to.precipitation.intensity, (t - 0.5) * 2);

  return Object.freeze({
    id: t < 0.5 ? from.id : to.id,
    label: t < 0.5 ? from.label : to.label,
    recommendedTimeOfDay: lerp(from.recommendedTimeOfDay, to.recommendedTimeOfDay, t),
    sunStrength: lerp(from.sunStrength, to.sunStrength, t),
    skyLuminanceScale: lerp(from.skyLuminanceScale, to.skyLuminanceScale, t),
    atmosphere: Object.freeze({
      rayleighScale: lerp(from.atmosphere.rayleighScale, to.atmosphere.rayleighScale, t),
      hazeTurbidity: lerp(from.atmosphere.hazeTurbidity, to.atmosphere.hazeTurbidity, t),
      ozoneScale: lerp(from.atmosphere.ozoneScale, to.atmosphere.ozoneScale, t),
      groundAlbedo: lerpVec3(from.atmosphere.groundAlbedo, to.atmosphere.groundAlbedo, t),
    }),
    clouds: Object.freeze({
      enabled: from.clouds.enabled || to.clouds.enabled,
      coverage: lerp(from.clouds.coverage, to.clouds.coverage, t),
      cloudType: lerp(from.clouds.cloudType, to.clouds.cloudType, t),
      cirrusCoverage: lerp(from.clouds.cirrusCoverage, to.clouds.cirrusCoverage, t),
      cloudBaseAltitude: lerp(from.clouds.cloudBaseAltitude, to.clouds.cloudBaseAltitude, t),
      cloudThickness: lerp(from.clouds.cloudThickness, to.clouds.cloudThickness, t),
      densityScale: lerp(from.clouds.densityScale, to.clouds.densityScale, t),
      shapeScale: lerp(from.clouds.shapeScale, to.clouds.shapeScale, t),
      detailScale: lerp(from.clouds.detailScale, to.clouds.detailScale, t),
      erosionStrength: lerp(from.clouds.erosionStrength, to.clouds.erosionStrength, t),
      curlStrength: lerp(from.clouds.curlStrength, to.clouds.curlStrength, t),
      phaseG: lerp(from.clouds.phaseG, to.clouds.phaseG, t),
      multiScatterBoost: lerp(from.clouds.multiScatterBoost, to.clouds.multiScatterBoost, t),
      multiScatterExtinction: lerp(from.clouds.multiScatterExtinction, to.clouds.multiScatterExtinction, t),
      ambientGroundMultiplier: lerp(from.clouds.ambientGroundMultiplier, to.clouds.ambientGroundMultiplier, t),
      groundBounceScale: lerp(from.clouds.groundBounceScale, to.clouds.groundBounceScale, t),
      selfShadowDistance: lerp(from.clouds.selfShadowDistance, to.clouds.selfShadowDistance, t),
      weatherTileMeters: lerp(from.clouds.weatherTileMeters, to.clouds.weatherTileMeters, t),
    }),
    fog: Object.freeze({
      enabled: from.fog.enabled || to.fog.enabled,
      froxelEnabled: from.fog.froxelEnabled || to.fog.froxelEnabled,
      visibilityKm: lerp(from.fog.visibilityKm, to.fog.visibilityKm, t),
      baseHeight: lerp(from.fog.baseHeight, to.fog.baseHeight, t),
      heightFalloff: lerp(from.fog.heightFalloff, to.fog.heightFalloff, t),
      secondDensity: lerp(from.fog.secondDensity, to.fog.secondDensity, t),
      secondBaseHeight: lerp(from.fog.secondBaseHeight, to.fog.secondBaseHeight, t),
      secondHeightFalloff: lerp(from.fog.secondHeightFalloff, to.fog.secondHeightFalloff, t),
      phaseG: lerp(from.fog.phaseG, to.fog.phaseG, t),
      noiseStrength: lerp(from.fog.noiseStrength, to.fog.noiseStrength, t),
      noiseScale: lerp(from.fog.noiseScale, to.fog.noiseScale, t),
      skyContribution: lerp(from.fog.skyContribution, to.fog.skyContribution, t),
      startDistance: lerp(from.fog.startDistance, to.fog.startDistance, t),
      maxDistance: lerp(from.fog.maxDistance, to.fog.maxDistance, t),
      maxOpacity: lerp(from.fog.maxOpacity, to.fog.maxOpacity, t),
      fogColor: lerpVec3(from.fog.fogColor, to.fog.fogColor, t),
      inscatterColor: lerpVec3(from.fog.inscatterColor, to.fog.inscatterColor, t),
      inscatterExponent: lerp(from.fog.inscatterExponent, to.fog.inscatterExponent, t),
      emissiveColor: lerpVec3(from.fog.emissiveColor, to.fog.emissiveColor, t),
      shadows: t < 0.5 ? from.fog.shadows : to.fog.shadows,
    }),
    lightShafts: Object.freeze({
      enabled: from.lightShafts.enabled || to.lightShafts.enabled,
      intensity: lerp(
        from.lightShafts.enabled ? from.lightShafts.intensity : 0,
        to.lightShafts.enabled ? to.lightShafts.intensity : 0,
        t
      ),
      decay: lerp(from.lightShafts.decay, to.lightShafts.decay, t),
      density: lerp(from.lightShafts.density, to.lightShafts.density, t),
    }),
    wind: Object.freeze({
      directionDeg: lerpAngleDeg(from.wind.directionDeg, to.wind.directionDeg, t),
      speedMetersPerSecond: lerp(from.wind.speedMetersPerSecond, to.wind.speedMetersPerSecond, t),
      gustStrength: lerp(from.wind.gustStrength, to.wind.gustStrength, t),
      gustFrequencyHz: lerp(from.wind.gustFrequencyHz, to.wind.gustFrequencyHz, t),
    }),
    precipitation: Object.freeze({
      type: precipType,
      intensity: precipIntensity,
    }),
    lightning: Object.freeze({
      frequency: lerp(from.lightning.frequency, to.lightning.frequency, t),
      activity: lerp(from.lightning.activity, to.lightning.activity, t),
    }),
  });
}
