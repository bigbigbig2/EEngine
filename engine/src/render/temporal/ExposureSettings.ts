/** Metering policy. Luminance is un-pre-exposed working-linear Rec.2020, using
 * the engine's existing photometric normalization. Log values and headroom are
 * in stops. Percentiles refer to nonzero histogram samples, with fractional bin
 * weights. Every field is runtime-adjustable (Renderer.setExposureSettings);
 * only the auto/fixed choice is fixed for the renderer lifetime.
 */
export interface ExposureSettings {
  /** Histogram range (meter input). Darker / brighter samples count in the end bins. */
  readonly minLogLuminance: number;
  readonly maxLogLuminance: number;
  readonly lowPercentile: number;
  readonly highPercentile: number;
  readonly highlightPercentile: number;
  readonly highlightHeadroom: number;
  readonly keyValue: number;
  /** Rate toward brighter scene luminance (decreasing exposure), per second. */
  readonly speedUp: number;
  /** Rate toward darker scene luminance (increasing exposure), per second. */
  readonly speedDown: number;
  /** Adaptation limits (UE min/max EV), independent of the histogram range: the
   * target is clamped here while the meter still sees the full range.
   * Intersected with the histogram range (the meter cannot report beyond it). */
  readonly minAdaptedLogLuminance: number;
  readonly maxAdaptedLogLuminance: number;
  /** Exposure compensation curve (UE Exposure Compensation Curve): up to 4
   * [adaptedLogLuminance, EV] points with strictly increasing x, linearly
   * interpolated at the adapted luminance and held flat beyond the ends.
   * Applied after adaptation, so it is continuous and needs no history.
   * Empty = 0 EV. */
  readonly compensationCurve: readonly (readonly [number, number])[];
  /** Centre-weighted metering (UE metering mask / camera centre-weighted mode),
   * 0..1: each histogram sample counts (1 - w) + w * g, g a Gaussian of the
   * aspect-corrected distance from the image centre (sigma 0.35 of the height).
   * A sunlit opening at the image border then moves the meter less than the
   * same area at the centre. 0 = uniform (every sample counts once). */
  readonly meteringCenterWeight: number;
  /** Highlight rank half-width, 0..0.25: the highlight protection reads the mean
   * log luminance of the samples ranked within highlightPercentile +- band
   * instead of the single sample at highlightPercentile. In a bimodal shade /
   * sun image that sample jumps by several stops when the sunlit area crosses
   * 1 - highlightPercentile; the band mean moves with the sunlit area instead.
   * 0 = the single percentile sample. */
  readonly highlightBand: number;
}

export const EXPOSURE_COMPENSATION_POINTS = 4;

export const DEFAULT_EXPOSURE_SETTINGS: Readonly<ExposureSettings> = Object.freeze({
  // Includes dim scenes and un-pre-exposed HDR up to 65536; unlike the old
  // half-float test, the range applies after removing the previous exposure.
  minLogLuminance: -12,
  maxLogLuminance: 16,
  lowPercentile: 0.6,
  highPercentile: 0.95,
  // Ignore the brightest 2% for highlight protection. Retain 2.5 stops above
  // the metering target so bright sky openings neither crush interiors nor blow out sunlit masonry,
  // and average a +-2% band so bimodal shade/sun boundaries adapt smoothly.
  highlightPercentile: 0.98,
  highlightHeadroom: 2.5,
  keyValue: 0.18,
  speedUp: 3,
  speedDown: 2,
  // No extra adaptation limit: resolved to the histogram range.
  minAdaptedLogLuminance: -24,
  maxAdaptedLogLuminance: 24,
  compensationCurve: Object.freeze([]) as readonly (readonly [number, number])[],
  // Uniform metering with smooth highlight protection band.
  meteringCenterWeight: 0,
  highlightBand: 0.02
});

const NUMERIC_FIELDS = [
  "minLogLuminance",
  "maxLogLuminance",
  "lowPercentile",
  "highPercentile",
  "highlightPercentile",
  "highlightHeadroom",
  "keyValue",
  "speedUp",
  "speedDown",
  "minAdaptedLogLuminance",
  "maxAdaptedLogLuminance",
  "meteringCenterWeight",
  "highlightBand"
] as const;

const INVALID =
  "Exposure settings have an invalid HDR range, percentile, key, adaptation rate, limit, compensation curve, centre weight or highlight band";

/** Validated, frozen policy. `base` lets a runtime patch keep the current values. */
export function resolveExposureSettings(
  input: Partial<ExposureSettings> = {},
  base: Readonly<ExposureSettings> = DEFAULT_EXPOSURE_SETTINGS
): Readonly<ExposureSettings> {
  const merged = { ...base, ...input };
  if (!NUMERIC_FIELDS.every((key) => typeof merged[key] === "number" && Number.isFinite(merged[key]))) {
    throw new RangeError(INVALID);
  }
  const curve = merged.compensationCurve;
  if (
    !Array.isArray(curve) ||
    curve.length > EXPOSURE_COMPENSATION_POINTS ||
    !curve.every(
      (point, index) =>
        Array.isArray(point) &&
        point.length === 2 &&
        point.every((value) => typeof value === "number" && Number.isFinite(value)) &&
        Math.abs(point[0]) <= 24 &&
        Math.abs(point[1]) <= 8 &&
        (index === 0 || point[0] > curve[index - 1]![0])
    )
  ) {
    throw new RangeError(INVALID);
  }
  // The meter cannot report beyond its histogram, so the limits are intersected with it.
  const minAdapted = Math.max(merged.minAdaptedLogLuminance, merged.minLogLuminance);
  const maxAdapted = Math.min(merged.maxAdaptedLogLuminance, merged.maxLogLuminance);
  const evs = curve.length ? curve.map((point) => point[1]) : [0];
  const settings: ExposureSettings = {
    ...merged,
    minAdaptedLogLuminance: minAdapted,
    maxAdaptedLogLuminance: maxAdapted,
    compensationCurve: Object.freeze(curve.map((point) => Object.freeze([point[0], point[1]] as const)))
  };
  if (
    settings.minLogLuminance < -24 ||
    settings.maxLogLuminance > 24 ||
    settings.minLogLuminance >= settings.maxLogLuminance ||
    minAdapted >= maxAdapted ||
    settings.lowPercentile < 0 ||
    settings.lowPercentile >= settings.highPercentile ||
    settings.highPercentile > settings.highlightPercentile ||
    settings.highlightPercentile > 1 ||
    settings.highlightHeadroom < 0 ||
    settings.highlightHeadroom > 16 ||
    settings.keyValue <= 0 ||
    settings.keyValue > 1 ||
    // Existing Sky/Aerial/Present and FSR consumers require this numeric P
    // domain. Reject incompatible configurations instead of clamping exposure.
    settings.keyValue / 2 ** settings.maxLogLuminance < 1e-6 ||
    settings.keyValue / 2 ** settings.minLogLuminance >= 1e6 ||
    // Same domain including the compensation extremes at the adaptation limits.
    (settings.keyValue * 2 ** Math.min(...evs)) / 2 ** maxAdapted < 1e-6 ||
    (settings.keyValue * 2 ** Math.max(...evs)) / 2 ** minAdapted >= 1e6 ||
    settings.speedUp < 0 ||
    settings.speedUp > 64 ||
    settings.speedDown < 0 ||
    settings.speedDown > 64 ||
    settings.meteringCenterWeight < 0 ||
    settings.meteringCenterWeight > 1 ||
    settings.highlightBand < 0 ||
    settings.highlightBand > 0.25
  ) {
    throw new RangeError(INVALID);
  }
  return Object.freeze(settings);
}

/** CPU mirror of the GPU curve evaluation (linear, flat beyond the ends). */
export function exposureCompensationEv(
  curve: ExposureSettings["compensationCurve"],
  adaptedLog: number
): number {
  if (curve.length === 0) return 0;
  if (adaptedLog <= curve[0]![0]) return curve[0]![1];
  for (let i = 1; i < curve.length; i++) {
    const [x1, y1] = curve[i]!;
    if (adaptedLog <= x1) {
      const [x0, y0] = curve[i - 1]!;
      return y0 + ((y1 - y0) * (adaptedLog - x0)) / Math.max(x1 - x0, 1e-6);
    }
  }
  return curve[curve.length - 1]![1];
}

/** 32-byte GPU state. First word remains the P/E multiplier consumed by
 * Surface, sky, aerial, FSR and presentation. Remaining words are diagnostics. */
export const EXPOSURE_STATE_BYTES = 32;
/** 16 policy words + 2 vec4f of compensation points (4 x [log, EV]) + 1 vec4f
 * metering (centre weight, highlight band, unused, unused). */
export const EXPOSURE_SETTINGS_BYTES = 112;
/** Histogram sample weight resolution when centre weighting is on (1 = full weight). */
export const EXPOSURE_CENTER_WEIGHT_SCALE = 16;
/** Gaussian sigma of the centre weight, in units of the image height. */
export const EXPOSURE_CENTER_SIGMA = 0.35;

/** Histogram weight of the sample at pixel (x, y): 1 when centre weighting is off,
 * else 1..EXPOSURE_CENTER_WEIGHT_SCALE. CPU mirror of the GPU histogram. */
export function exposureSampleWeight(x: number, y: number, width: number, height: number, center: number): number {
  if (!(center > 0)) return 1;
  const dx = (((x + 0.5) / width) - 0.5) * (width / height);
  const dy = ((y + 0.5) / height) - 0.5;
  const g = Math.exp(-(dx * dx + dy * dy) / (2 * EXPOSURE_CENTER_SIGMA * EXPOSURE_CENTER_SIGMA));
  return Math.max(1, Math.round((1 - center + center * g) * EXPOSURE_CENTER_WEIGHT_SCALE));
}
export const EXPOSURE_BIN_COUNT = 1024;

export interface ExposureDiagnostics {
  readonly autoExposure: boolean;
  readonly historyValid: boolean;
  readonly exposure: number;
  readonly adaptedLuminance: number;
  readonly meteredLuminance: number;
  readonly adaptedLogLuminance: number;
  readonly targetLogLuminance: number;
  readonly highlightLuminance: number;
  readonly selectedSamples: number;
  readonly validSamples: number;
  /** EV applied by the compensation curve at the adapted luminance (CPU-derived). */
  readonly compensationEv: number;
}
