/**
 * Unified declarative Post-Processing configuration stack (`Scene.postProcess`).
 * Covers L0 (Color Grading + Film Finish), L1 (Jimenez 13-tap Bloom + Optical Lens Flare),
 * L2 (Diaphragm DoF + McGuire Motion Blur), and L3 (UE5 3D Bilateral Grid Local Exposure).
 * Every sub-block honors Anchor A5: disabled => 0 Pass / 0 B.
 */
import type { CubeLut3D, RgbTuple } from "./CubeLutParser.js";
import {
  DEFAULT_LENS_FLARE_SETTINGS,
  normalizeLensFlareSettings,
  type LensFlareSettings
} from "../passes/BloomPass.js";

export type ToneMappingMode = "engine" | "agx" | "agx-punchy" | "aces" | "neutral" | "reinhard";

export type BloomCompositeMode = "scatter" | "additive";

export type LutApplicationSpace = "srgb" | "logc";

export interface ColorGradingSettings {
  readonly toneMapping: ToneMappingMode;
  readonly exposureOffsetEv: number;
  readonly temperature: number;
  readonly tint: number;
  readonly contrast: number;
  readonly vibrance: number;
  readonly saturation: number;
  /** ASC CDL Slope / Offset / Power in LogC grading space. */
  readonly slope: RgbTuple;
  readonly offset: RgbTuple;
  readonly power: RgbTuple;
  /** Filament Shadows / Midtones / Highlights color wheels (RGB multipliers, neutral = [1, 1, 1]). */
  readonly shadows: RgbTuple;
  readonly midtones: RgbTuple;
  readonly highlights: RgbTuple;
  /** [shadowStart, shadowEnd, highlightStart, highlightEnd] in linear luminance. */
  readonly tonalRanges: readonly [number, number, number, number];
  /** 3x3 RGB channel mixer rows: [outR, outG, outB]. */
  readonly channelMixer: readonly [RgbTuple, RgbTuple, RgbTuple];
  /** Optional creative Adobe `.cube` 3D LUT baked directly into the 32^3 display LUT (0 ms runtime). */
  readonly cubeLut: CubeLut3D | null;
  readonly lutIntensity: number;
  readonly lutSpace: LutApplicationSpace;
}

export interface FilmFinishSettings {
  /** Present RCAS sharpening in [0, 1] (automatically suppressed when FSR3 internal RCAS is active). */
  readonly rcasSharpness: number;
  /** Physical linear-space cos^4 vignette intensity in [0, 1]. */
  readonly vignetteIntensity: number;
  readonly vignetteSmoothness: number;
  readonly vignetteRoundness: number;
  readonly vignetteTint: RgbTuple;
  /** Radial optical chromatic aberration intensity in [0, 1]; 0 = strict 1-tap early out. */
  readonly chromaticAberration: number;
  /** Photographic silver-halide film grain intensity in [0, 1]. */
  readonly filmGrainIntensity: number;
  /** Highlight attenuation response for film grain in [0, 1] (higher = cleaner highlights). */
  readonly filmGrainResponse: number;
  /** Blue-noise Triangular-PDF dithering to eliminate 8-bit swapchain banding. */
  readonly dithering: boolean;
}

export interface BloomSettings {
  readonly enabled: boolean;
  readonly mode: BloomCompositeMode;
  /** Scatter blend factor in [0, 1] for `scatter` mode, or additive weight in [0, 2] for `additive` mode. */
  readonly intensity: number;
  /** Luminance threshold in exposed scene units (0 = physical full-scene energy scatter). */
  readonly threshold: number;
  /** Soft knee width around threshold in [0, 2]. */
  readonly knee: number;
  /** Upsample 3x3 tent filter radius multiplier in [0.5, 1.5]. */
  readonly radius: number;
  /** Smooth soft luminance cap for extreme firefly/sun pixels (preserves hue). */
  readonly maxLuminanceCap: number;
  readonly tint: RgbTuple;
  /** Optical lens-dirt intensity in [0, 2] (modulated by bloom glow). */
  readonly lensDirtIntensity: number;
}

export interface LocalExposureSettings {
  readonly enabled: boolean;
  /** Highlight contrast factor in (0, 1]; < 1 compresses overly bright regions while keeping middle grey intact. */
  readonly highlightContrast: number;
  /** Shadow contrast factor in (0, 1]; < 1 lifts dark shadows gently without haloing. */
  readonly shadowContrast: number;
  /** High-frequency local micro-contrast / Clarity multiplier in [0.5, 2.0]. */
  readonly detailStrength: number;
  /** Spatial bilateral blur scale in grid cells. */
  readonly spatialSigma: number;
  /** Log2 luminance range edge-stopping sigma (prevents haloing across high-contrast edges). */
  readonly rangeSigma: number;
  readonly minGainEv: number;
  readonly maxGainEv: number;
}

export interface DepthOfFieldSettings {
  readonly enabled: boolean;
  readonly focalLengthMm: number;
  readonly apertureFStop: number;
  readonly focusDistanceM: number;
  readonly sensorHeightMm: number;
  readonly maxBokehRadiusPx: number;
  /** 0 = circular aperture; 5..9 = polygonal iris diaphragm blades. */
  readonly bladeCount: number;
  readonly bladeCurvature: number;
  readonly quality: "balanced" | "high";
}

export interface MotionBlurSettings {
  readonly enabled: boolean;
  /** 0.5 = 180-degree cinematic shutter; 1.0 = 360-degree full-frame shutter. */
  readonly shutterAngleRatio: number;
  readonly maxBlurRadiusPx: number;
  readonly sampleCount: 15 | 23;
  readonly targetFps: number;
}

export interface LensWeatherSettings {
  /** Master toggle for screen-space camera-lens raindrops, humid condensation fog, and crystalline frost. */
  readonly enabled: boolean;
  /** Automatically link rain/frost/wind intensity to `scene.weather` / `PhysicalEnvironmentState` when true. */
  readonly linkToWeather: boolean;
  /** Manual or floor raindrop intensity in [0, 1]. */
  readonly rainIntensity: number;
  /** Humid glass condensation mist intensity in [0, 1] (wiped clear along sliding raindrop tracks). */
  readonly fogIntensity: number;
  /** Cold crystalline lens-rim frost / ice dendrite intensity in [0, 1]. */
  readonly frostIntensity: number;
  /** Droplet cell scale multiplier in [0.5, 2.0] (1.0 = balanced 35mm-50mm lens). */
  readonly dropletScale: number;
  /** Optical micro-lens Snell refraction distortion multiplier in [0, 2.0]. */
  readonly refractionStrength: number;
  /** Gravity sliding speed multiplier in [0.25, 3.0]. */
  readonly slideSpeed: number;
}

export interface LensWeatherExternalState {
  readonly precipitationType: "none" | "rain" | "snow";
  readonly precipitationIntensity: number;
  readonly surfaceWetness: number;
  readonly surfaceSnow: number;
  readonly windXZ?: readonly [number, number];
  readonly cameraViewMatrix?: ArrayLike<number>;
  readonly timeSeconds: number;
}

export interface EffectiveLensWeather {
  readonly active: boolean;
  readonly rainIntensity: number;
  readonly fogIntensity: number;
  readonly frostIntensity: number;
  readonly dropletScale: number;
  readonly refractionStrength: number;
  readonly slideSpeed: number;
  readonly windTiltX: number;
  readonly pitchSlide: number;
  readonly timeSeconds: number;
}

export interface PostProcessSettings {
  readonly colorGrading: ColorGradingSettings;
  readonly filmFinish: FilmFinishSettings;
  readonly bloom: BloomSettings;
  readonly lensFlare: LensFlareSettings;
  readonly localExposure: LocalExposureSettings;
  readonly depthOfField: DepthOfFieldSettings;
  readonly motionBlur: MotionBlurSettings;
  readonly lensWeather: LensWeatherSettings;
}

export interface PostProcessSettingsUpdate {
  readonly colorGrading?: Partial<ColorGradingSettings>;
  readonly filmFinish?: Partial<FilmFinishSettings>;
  readonly bloom?: Partial<BloomSettings>;
  readonly lensFlare?: Partial<LensFlareSettings>;
  readonly localExposure?: Partial<LocalExposureSettings>;
  readonly depthOfField?: Partial<DepthOfFieldSettings>;
  readonly motionBlur?: Partial<MotionBlurSettings>;
  readonly lensWeather?: Partial<LensWeatherSettings>;
}

export type PostProcessPresetId = "default" | "filmic-agx" | "parisian-night" | "golden-cinema" | "noir";

export const DEFAULT_COLOR_GRADING_SETTINGS: Readonly<ColorGradingSettings> = Object.freeze({
  toneMapping: "engine",
  exposureOffsetEv: 0,
  temperature: 0,
  tint: 0,
  contrast: 1,
  vibrance: 1,
  saturation: 1,
  slope: Object.freeze([1, 1, 1] as const),
  offset: Object.freeze([0, 0, 0] as const),
  power: Object.freeze([1, 1, 1] as const),
  shadows: Object.freeze([1, 1, 1] as const),
  midtones: Object.freeze([1, 1, 1] as const),
  highlights: Object.freeze([1, 1, 1] as const),
  tonalRanges: Object.freeze([0, 0.333, 0.55, 1] as const),
  channelMixer: Object.freeze([
    Object.freeze([1, 0, 0] as const),
    Object.freeze([0, 1, 0] as const),
    Object.freeze([0, 0, 1] as const)
  ] as const),
  cubeLut: null,
  lutIntensity: 1,
  lutSpace: "srgb"
});

export const DEFAULT_FILM_FINISH_SETTINGS: Readonly<FilmFinishSettings> = Object.freeze({
  rcasSharpness: 0.2,
  vignetteIntensity: 0,
  vignetteSmoothness: 0.45,
  vignetteRoundness: 1.0,
  vignetteTint: Object.freeze([0, 0, 0] as const),
  chromaticAberration: 0,
  filmGrainIntensity: 0,
  filmGrainResponse: 0.8,
  dithering: true
});

export const DEFAULT_BLOOM_SETTINGS: Readonly<BloomSettings> = Object.freeze({
  enabled: true,
  mode: "scatter",
  intensity: 0.08,
  threshold: 1.0,
  knee: 0.5,
  radius: 1.0,
  maxLuminanceCap: 6.0,
  tint: Object.freeze([1, 1, 1] as const),
  lensDirtIntensity: 0
});

export const DEFAULT_LOCAL_EXPOSURE_SETTINGS: Readonly<LocalExposureSettings> = Object.freeze({
  enabled: false,
  highlightContrast: 0.8,
  shadowContrast: 0.78,
  detailStrength: 1.12,
  spatialSigma: 1.5,
  rangeSigma: 1.25,
  minGainEv: -2.0,
  maxGainEv: 2.0
});

export const DEFAULT_DEPTH_OF_FIELD_SETTINGS: Readonly<DepthOfFieldSettings> = Object.freeze({
  enabled: false,
  focalLengthMm: 50,
  apertureFStop: 2.8,
  focusDistanceM: 8.0,
  sensorHeightMm: 24,
  maxBokehRadiusPx: 20,
  bladeCount: 7,
  bladeCurvature: 0.35,
  quality: "balanced"
});

export const DEFAULT_MOTION_BLUR_SETTINGS: Readonly<MotionBlurSettings> = Object.freeze({
  enabled: false,
  shutterAngleRatio: 0.5,
  maxBlurRadiusPx: 24,
  sampleCount: 15,
  targetFps: 60
});

export const DEFAULT_LENS_WEATHER_SETTINGS: Readonly<LensWeatherSettings> = Object.freeze({
  enabled: false,
  linkToWeather: true,
  rainIntensity: 0,
  fogIntensity: 0,
  frostIntensity: 0,
  dropletScale: 1.0,
  refractionStrength: 1.0,
  slideSpeed: 1.0
});

export const DEFAULT_POST_PROCESS_SETTINGS: Readonly<PostProcessSettings> = Object.freeze({
  colorGrading: DEFAULT_COLOR_GRADING_SETTINGS,
  filmFinish: DEFAULT_FILM_FINISH_SETTINGS,
  bloom: DEFAULT_BLOOM_SETTINGS,
  lensFlare: DEFAULT_LENS_FLARE_SETTINGS,
  localExposure: DEFAULT_LOCAL_EXPOSURE_SETTINGS,
  depthOfField: DEFAULT_DEPTH_OF_FIELD_SETTINGS,
  motionBlur: DEFAULT_MOTION_BLUR_SETTINGS,
  lensWeather: DEFAULT_LENS_WEATHER_SETTINGS
});

function clampFinite(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, value));
}

function clampRgb(value: RgbTuple | undefined, fallback: RgbTuple, min: number, max: number): RgbTuple {
  if (value === undefined) {
    return fallback;
  }
  return Object.freeze([
    clampFinite(value[0], fallback[0], min, max),
    clampFinite(value[1], fallback[1], min, max),
    clampFinite(value[2], fallback[2], min, max)
  ] as const);
}

const VALID_TONE_MAPPERS = new Set<ToneMappingMode>([
  "engine",
  "agx",
  "agx-punchy",
  "aces",
  "neutral",
  "reinhard"
]);

export function normalizeColorGradingSettings(
  current: Readonly<ColorGradingSettings>,
  update?: Partial<ColorGradingSettings>
): Readonly<ColorGradingSettings> {
  if (!update) {
    return current;
  }
  const toneMapping =
    update.toneMapping !== undefined && VALID_TONE_MAPPERS.has(update.toneMapping)
      ? update.toneMapping
      : current.toneMapping;
  const r = update.tonalRanges;
  const tonalRanges: readonly [number, number, number, number] = r
    ? Object.freeze([
        clampFinite(r[0], current.tonalRanges[0], 0, 1),
        clampFinite(r[1], current.tonalRanges[1], 0.01, 1),
        clampFinite(r[2], current.tonalRanges[2], 0, 1),
        clampFinite(r[3], current.tonalRanges[3], 0.01, 2)
      ] as const)
    : current.tonalRanges;
  const cm = update.channelMixer;
  const channelMixer: readonly [RgbTuple, RgbTuple, RgbTuple] = cm
    ? Object.freeze([
        clampRgb(cm[0], current.channelMixer[0], -2, 2),
        clampRgb(cm[1], current.channelMixer[1], -2, 2),
        clampRgb(cm[2], current.channelMixer[2], -2, 2)
      ] as const)
    : current.channelMixer;
  return Object.freeze({
    toneMapping,
    exposureOffsetEv: clampFinite(update.exposureOffsetEv, current.exposureOffsetEv, -6, 6),
    temperature: clampFinite(update.temperature, current.temperature, -1, 1),
    tint: clampFinite(update.tint, current.tint, -1, 1),
    contrast: clampFinite(update.contrast, current.contrast, 0.25, 2.5),
    vibrance: clampFinite(update.vibrance, current.vibrance, 0, 2.5),
    saturation: clampFinite(update.saturation, current.saturation, 0, 2.5),
    slope: clampRgb(update.slope, current.slope, 0.1, 4),
    offset: clampRgb(update.offset, current.offset, -0.5, 0.5),
    power: clampRgb(update.power, current.power, 0.2, 4),
    shadows: clampRgb(update.shadows, current.shadows, 0.1, 3),
    midtones: clampRgb(update.midtones, current.midtones, 0.1, 3),
    highlights: clampRgb(update.highlights, current.highlights, 0.1, 3),
    tonalRanges,
    channelMixer,
    cubeLut: update.cubeLut !== undefined ? update.cubeLut : current.cubeLut,
    lutIntensity: clampFinite(update.lutIntensity, current.lutIntensity, 0, 1),
    lutSpace: update.lutSpace === "logc" || update.lutSpace === "srgb" ? update.lutSpace : current.lutSpace
  });
}

export function normalizeFilmFinishSettings(
  current: Readonly<FilmFinishSettings>,
  update?: Partial<FilmFinishSettings>
): Readonly<FilmFinishSettings> {
  if (!update) {
    return current;
  }
  return Object.freeze({
    rcasSharpness: clampFinite(update.rcasSharpness, current.rcasSharpness, 0, 1),
    vignetteIntensity: clampFinite(update.vignetteIntensity, current.vignetteIntensity, 0, 1),
    vignetteSmoothness: clampFinite(update.vignetteSmoothness, current.vignetteSmoothness, 0.05, 1),
    vignetteRoundness: clampFinite(update.vignetteRoundness, current.vignetteRoundness, 0.25, 2),
    vignetteTint: clampRgb(update.vignetteTint, current.vignetteTint, 0, 1),
    chromaticAberration: clampFinite(update.chromaticAberration, current.chromaticAberration, 0, 1),
    filmGrainIntensity: clampFinite(update.filmGrainIntensity, current.filmGrainIntensity, 0, 1),
    filmGrainResponse: clampFinite(update.filmGrainResponse, current.filmGrainResponse, 0, 1),
    dithering: update.dithering ?? current.dithering
  });
}

export function normalizeBloomSettings(
  current: Readonly<BloomSettings>,
  update?: Partial<BloomSettings>
): Readonly<BloomSettings> {
  if (!update) {
    return current;
  }
  return Object.freeze({
    enabled: update.enabled ?? current.enabled,
    mode: update.mode === "additive" || update.mode === "scatter" ? update.mode : current.mode,
    intensity: clampFinite(update.intensity, current.intensity, 0, 2),
    threshold: clampFinite(update.threshold, current.threshold, 0, 16),
    knee: clampFinite(update.knee, current.knee, 0, 2),
    radius: clampFinite(update.radius, current.radius, 0.5, 1.5),
    maxLuminanceCap: clampFinite(update.maxLuminanceCap, current.maxLuminanceCap, 1, 64),
    tint: clampRgb(update.tint, current.tint, 0, 4),
    lensDirtIntensity: clampFinite(update.lensDirtIntensity, current.lensDirtIntensity, 0, 2)
  });
}

export function normalizeLocalExposureSettings(
  current: Readonly<LocalExposureSettings>,
  update?: Partial<LocalExposureSettings>
): Readonly<LocalExposureSettings> {
  if (!update) {
    return current;
  }
  const minGainEv = clampFinite(update.minGainEv, current.minGainEv, -4, 0);
  const maxGainEv = clampFinite(update.maxGainEv, current.maxGainEv, 0, 4);
  return Object.freeze({
    enabled: update.enabled ?? current.enabled,
    highlightContrast: clampFinite(update.highlightContrast, current.highlightContrast, 0.25, 1.25),
    shadowContrast: clampFinite(update.shadowContrast, current.shadowContrast, 0.25, 1.25),
    detailStrength: clampFinite(update.detailStrength, current.detailStrength, 0.5, 2.0),
    spatialSigma: clampFinite(update.spatialSigma, current.spatialSigma, 0.5, 4.0),
    rangeSigma: clampFinite(update.rangeSigma, current.rangeSigma, 0.25, 4.0),
    minGainEv,
    maxGainEv
  });
}

export function normalizeDepthOfFieldSettings(
  current: Readonly<DepthOfFieldSettings>,
  update?: Partial<DepthOfFieldSettings>
): Readonly<DepthOfFieldSettings> {
  if (!update) {
    return current;
  }
  const rawBlades = update.bladeCount !== undefined ? Math.round(update.bladeCount) : current.bladeCount;
  const bladeCount = rawBlades <= 0 ? 0 : Math.max(5, Math.min(9, rawBlades));
  return Object.freeze({
    enabled: update.enabled ?? current.enabled,
    focalLengthMm: clampFinite(update.focalLengthMm, current.focalLengthMm, 12, 300),
    apertureFStop: clampFinite(update.apertureFStop, current.apertureFStop, 1.0, 22),
    focusDistanceM: clampFinite(update.focusDistanceM, current.focusDistanceM, 0.2, 500),
    sensorHeightMm: clampFinite(update.sensorHeightMm, current.sensorHeightMm, 6, 70),
    maxBokehRadiusPx: clampFinite(update.maxBokehRadiusPx, current.maxBokehRadiusPx, 2, 40),
    bladeCount,
    bladeCurvature: clampFinite(update.bladeCurvature, current.bladeCurvature, 0, 1),
    quality: update.quality === "high" || update.quality === "balanced" ? update.quality : current.quality
  });
}

export function normalizeMotionBlurSettings(
  current: Readonly<MotionBlurSettings>,
  update?: Partial<MotionBlurSettings>
): Readonly<MotionBlurSettings> {
  if (!update) {
    return current;
  }
  return Object.freeze({
    enabled: update.enabled ?? current.enabled,
    shutterAngleRatio: clampFinite(update.shutterAngleRatio, current.shutterAngleRatio, 0, 1.5),
    maxBlurRadiusPx: clampFinite(update.maxBlurRadiusPx, current.maxBlurRadiusPx, 4, 48),
    sampleCount: update.sampleCount === 23 || update.sampleCount === 15 ? update.sampleCount : current.sampleCount,
    targetFps: clampFinite(update.targetFps, current.targetFps, 24, 240)
  });
}

export function normalizeLensWeatherSettings(
  current: Readonly<LensWeatherSettings>,
  update?: Partial<LensWeatherSettings>
): Readonly<LensWeatherSettings> {
  if (!update) {
    return current;
  }
  return Object.freeze({
    enabled: update.enabled ?? current.enabled,
    linkToWeather: update.linkToWeather ?? current.linkToWeather,
    rainIntensity: clampFinite(update.rainIntensity, current.rainIntensity, 0, 1),
    fogIntensity: clampFinite(update.fogIntensity, current.fogIntensity, 0, 1),
    frostIntensity: clampFinite(update.frostIntensity, current.frostIntensity, 0, 1),
    dropletScale: clampFinite(update.dropletScale, current.dropletScale, 0.5, 2.0),
    refractionStrength: clampFinite(update.refractionStrength, current.refractionStrength, 0, 2.0),
    slideSpeed: clampFinite(update.slideSpeed, current.slideSpeed, 0.25, 3.0)
  });
}

/**
 * Pure-CPU weather + camera-pitch linkage for Screen-Space Rain Drops & Lens Frost.
 * Strictly returns `active: false` (0 GPU cost) when disabled or all intensities are zero.
 */
export function resolveEffectiveLensWeather(
  settings: Readonly<LensWeatherSettings>,
  external?: LensWeatherExternalState
): Readonly<EffectiveLensWeather> {
  if (!settings.enabled) {
    return Object.freeze({
      active: false,
      rainIntensity: 0,
      fogIntensity: 0,
      frostIntensity: 0,
      dropletScale: settings.dropletScale,
      refractionStrength: settings.refractionStrength,
      slideSpeed: settings.slideSpeed,
      windTiltX: 0,
      pitchSlide: 1,
      timeSeconds: external?.timeSeconds ?? 0
    });
  }
  let rain = settings.rainIntensity;
  let fog = settings.fogIntensity;
  let frost = settings.frostIntensity;
  let windTiltX = 0;
  let pitchSlide = 1.0;

  if (external && settings.linkToWeather) {
    const pInt = Math.max(0, Math.min(1, external.precipitationIntensity));
    const wetness = Math.max(0, Math.min(1, external.surfaceWetness));
    const snow = Math.max(0, Math.min(1, external.surfaceSnow));
    if (external.precipitationType === "rain" && pInt > 1e-4) {
      rain = Math.max(rain, pInt);
      fog = Math.max(fog, pInt * 0.52);
    } else if (wetness > 0.05) {
      rain = Math.max(rain, wetness * 0.35);
      fog = Math.max(fog, wetness * 0.2);
    }
    if (external.precipitationType === "snow" && pInt > 1e-4) {
      frost = Math.max(frost, pInt * 0.85);
      fog = Math.max(fog, pInt * 0.35);
    } else if (snow > 0.05) {
      frost = Math.max(frost, snow * 0.55);
    }
    if (external.windXZ) {
      const wx = external.windXZ[0];
      const wz = external.windXZ[1];
      if (external.cameraViewMatrix && external.cameraViewMatrix.length >= 11) {
        const vm = external.cameraViewMatrix;
        // Camera right vector in world XZ is (vm[0], vm[8])
        const lateral = wx * vm[0]! + wz * vm[8]!;
        windTiltX = Math.max(-0.35, Math.min(0.35, lateral * 0.015));
      } else {
        windTiltX = Math.max(-0.35, Math.min(0.35, wx * 0.015));
      }
    }
  }

  if (external?.cameraViewMatrix && external.cameraViewMatrix.length >= 11) {
    // Camera forward Y = -vm[6]: looking straight up (+1) slows downward sliding; looking down (-1) speeds it up.
    const forwardY = Math.max(-1, Math.min(1, -external.cameraViewMatrix[6]!));
    pitchSlide = Math.max(0.18, Math.min(1.35, 1.0 - forwardY * 0.72));
  }

  const active = rain > 1e-4 || fog > 1e-4 || frost > 1e-4;
  return Object.freeze({
    active,
    rainIntensity: Math.max(0, Math.min(1, rain)),
    fogIntensity: Math.max(0, Math.min(1, fog)),
    frostIntensity: Math.max(0, Math.min(1, frost)),
    dropletScale: settings.dropletScale,
    refractionStrength: settings.refractionStrength,
    slideSpeed: settings.slideSpeed,
    windTiltX,
    pitchSlide,
    timeSeconds: Number.isFinite(external?.timeSeconds) ? external!.timeSeconds : 0
  });
}

export function normalizePostProcessSettings(
  current: Readonly<PostProcessSettings>,
  update: PostProcessSettingsUpdate
): Readonly<PostProcessSettings> {
  return Object.freeze({
    colorGrading: normalizeColorGradingSettings(current.colorGrading, update.colorGrading),
    filmFinish: normalizeFilmFinishSettings(current.filmFinish, update.filmFinish),
    bloom: normalizeBloomSettings(current.bloom, update.bloom),
    lensFlare: update.lensFlare ? normalizeLensFlareSettings(current.lensFlare, update.lensFlare) : current.lensFlare,
    localExposure: normalizeLocalExposureSettings(current.localExposure, update.localExposure),
    depthOfField: normalizeDepthOfFieldSettings(current.depthOfField, update.depthOfField),
    motionBlur: normalizeMotionBlurSettings(current.motionBlur, update.motionBlur),
    lensWeather: normalizeLensWeatherSettings(current.lensWeather, update.lensWeather)
  });
}

export function getPostProcessPreset(id: PostProcessPresetId): PostProcessSettingsUpdate {
  switch (id) {
    case "filmic-agx":
      return {
        colorGrading: {
          toneMapping: "agx-punchy",
          temperature: 0.04,
          tint: 0.0,
          contrast: 1.04,
          vibrance: 1.06,
          saturation: 1.0,
          shadows: [0.97, 0.99, 1.03],
          midtones: [1.0, 1.0, 1.0],
          highlights: [1.02, 1.0, 0.97]
        },
        filmFinish: {
          vignetteIntensity: 0.22,
          chromaticAberration: 0.08,
          filmGrainIntensity: 0.04,
          dithering: true
        },
        bloom: {
          enabled: true,
          mode: "scatter",
          intensity: 0.1,
          threshold: 0.9,
          knee: 0.55,
          radius: 1.08,
          lensDirtIntensity: 0.22
        }
      };
    case "parisian-night":
      return {
        colorGrading: {
          toneMapping: "agx-punchy",
          temperature: 0.06,
          tint: -0.02,
          contrast: 1.06,
          vibrance: 1.08,
          saturation: 1.02,
          shadows: [0.92, 0.97, 1.08],
          midtones: [1.01, 1.0, 0.99],
          highlights: [1.05, 1.0, 0.93]
        },
        filmFinish: {
          vignetteIntensity: 0.28,
          vignetteSmoothness: 0.5,
          chromaticAberration: 0.1,
          filmGrainIntensity: 0.055,
          dithering: true
        },
        bloom: {
          enabled: true,
          mode: "scatter",
          intensity: 0.14,
          threshold: 0.85,
          knee: 0.6,
          radius: 1.15,
          lensDirtIntensity: 0.35
        },
        lensFlare: {
          enabled: true,
          glareIntensity: 0,
          ghostIntensity: 0.24,
          haloIntensity: 0.28
        }
      };
    case "golden-cinema":
      return {
        colorGrading: {
          toneMapping: "agx",
          temperature: 0.14,
          tint: 0.02,
          contrast: 1.05,
          vibrance: 1.1,
          saturation: 1.02,
          shadows: [0.95, 0.97, 1.04],
          midtones: [1.03, 1.0, 0.96],
          highlights: [1.06, 1.01, 0.92]
        },
        filmFinish: {
          vignetteIntensity: 0.2,
          chromaticAberration: 0.06,
          filmGrainIntensity: 0.035,
          dithering: true
        },
        bloom: {
          enabled: true,
          mode: "scatter",
          intensity: 0.12,
          threshold: 0.95,
          knee: 0.55,
          radius: 1.1,
          lensDirtIntensity: 0.25
        }
      };
    case "noir":
      return {
        colorGrading: {
          toneMapping: "agx-punchy",
          temperature: -0.05,
          tint: 0,
          contrast: 1.24,
          vibrance: 0.15,
          saturation: 0.06,
          shadows: [0.94, 0.97, 1.04],
          midtones: [1.0, 1.0, 1.0],
          highlights: [1.04, 1.02, 0.98]
        },
        filmFinish: {
          vignetteIntensity: 0.42,
          vignetteSmoothness: 0.42,
          chromaticAberration: 0.04,
          filmGrainIntensity: 0.11,
          dithering: true
        },
        bloom: {
          enabled: true,
          mode: "scatter",
          intensity: 0.11,
          threshold: 0.85,
          knee: 0.5,
          radius: 1.12,
          lensDirtIntensity: 0.18
        }
      };
    default:
      return DEFAULT_POST_PROCESS_SETTINGS;
  }
}

export class PostProcessState {
  private current: Readonly<PostProcessSettings> = DEFAULT_POST_PROCESS_SETTINGS;
  private version = 1;

  get snapshot(): Readonly<PostProcessSettings> {
    return this.current;
  }

  get revision(): number {
    return this.version;
  }

  get colorGrading(): Readonly<ColorGradingSettings> {
    return this.current.colorGrading;
  }

  get filmFinish(): Readonly<FilmFinishSettings> {
    return this.current.filmFinish;
  }

  get bloom(): Readonly<BloomSettings> {
    return this.current.bloom;
  }

  get lensFlare(): Readonly<LensFlareSettings> {
    return this.current.lensFlare;
  }

  get localExposure(): Readonly<LocalExposureSettings> {
    return this.current.localExposure;
  }

  get depthOfField(): Readonly<DepthOfFieldSettings> {
    return this.current.depthOfField;
  }

  get motionBlur(): Readonly<MotionBlurSettings> {
    return this.current.motionBlur;
  }

  get lensWeather(): Readonly<LensWeatherSettings> {
    return this.current.lensWeather;
  }

  set(update: PostProcessSettingsUpdate): Readonly<PostProcessSettings> {
    this.current = normalizePostProcessSettings(this.current, update);
    this.version++;
    return this.current;
  }

  setCubeLut(lut: CubeLut3D | null, intensity?: number, space?: LutApplicationSpace): Readonly<ColorGradingSettings> {
    this.set({
      colorGrading: {
        cubeLut: lut,
        ...(intensity !== undefined ? { lutIntensity: intensity } : {}),
        ...(space !== undefined ? { lutSpace: space } : {})
      }
    });
    return this.current.colorGrading;
  }

  applyPreset(id: PostProcessPresetId): Readonly<PostProcessSettings> {
    if (id === "default") {
      this.current = DEFAULT_POST_PROCESS_SETTINGS;
    } else {
      const base = normalizePostProcessSettings(DEFAULT_POST_PROCESS_SETTINGS, getPostProcessPreset(id));
      // Preserve L2/L3/weather toggles if already configured by the caller
      this.current = Object.freeze({
        ...base,
        localExposure: this.current.localExposure,
        depthOfField: this.current.depthOfField,
        motionBlur: this.current.motionBlur,
        lensWeather: this.current.lensWeather
      });
    }
    this.version++;
    return this.current;
  }

  reset(): Readonly<PostProcessSettings> {
    this.current = DEFAULT_POST_PROCESS_SETTINGS;
    this.version++;
    return this.current;
  }
}
