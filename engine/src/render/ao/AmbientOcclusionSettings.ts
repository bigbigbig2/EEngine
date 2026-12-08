import {
  xeGtaoRadiusIsRepresentable,
  XE_GTAO_DEFAULT_RADIUS_MULTIPLIER,
  XE_GTAO_DEFAULT_FALLOFF_RANGE
} from "./XeGtaoPreparationAbi.js";

export type AmbientOcclusionMode = "performance" | "fast" | "directional" | "reference";
export type AmbientOcclusionConsumer = "off" | "scalar" | "directional";

/** Manual fixed work profiles. A change is published with the ordinary frame;
 * invalid settings throw atomically. Fast/performance trade directional quality
 * for bounded scalar work. No automatic rate or sample-count selection. */
export interface AmbientOcclusionSettings {
  readonly enabled: boolean;
  readonly mode: AmbientOcclusionMode;
  readonly radiusMeters: number;
  readonly metersPerWorldUnit: number;
  readonly strength: number;
  readonly finalValuePower: number;
}
export const AO_MODES = ["performance", "fast", "directional", "reference"] as const;
export const AO_PROFILES = Object.freeze({
  performance: Object.freeze({
    rate: 2,
    slices: 2,
    steps: 2,
    filters: 0,
    directional: false,
    rawFormat: "rg16float",
    format: "rg16float"
  }),
  fast: Object.freeze({
    rate: 2,
    slices: 3,
    steps: 3,
    filters: 1,
    directional: false,
    rawFormat: "rg16float",
    format: "rg16float"
  }),
  directional: Object.freeze({
    rate: 2,
    slices: 3,
    steps: 3,
    filters: 1,
    directional: true,
    rawFormat: "rg32uint",
    format: "rg32uint"
  }),
  reference: Object.freeze({
    rate: 1,
    slices: 9,
    steps: 3,
    filters: 3,
    directional: true,
    rawFormat: "rg32uint",
    format: "rg32uint"
  })
} as const);
export function ambientOcclusionConsumer(settings: AmbientOcclusionSettings): AmbientOcclusionConsumer {
  return !settings.enabled || settings.strength === 0
    ? "off"
    : AO_PROFILES[settings.mode].directional
      ? "directional"
      : "scalar";
}
export const AMBIENT_OCCLUSION_DEFAULT_SETTINGS: Readonly<AmbientOcclusionSettings> = Object.freeze({
  enabled: true,
  mode: "fast",
  radiusMeters: 1,
  metersPerWorldUnit: 1,
  strength: 1,
  finalValuePower: 2.2
});
export function resolveAmbientOcclusionSettings(
  current: AmbientOcclusionSettings,
  patch: Partial<AmbientOcclusionSettings>
): Readonly<AmbientOcclusionSettings> {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(AMBIENT_OCCLUSION_DEFAULT_SETTINGS, key)) {
      throw new RangeError(`Unknown ambient occlusion setting '${key}'`);
    }
  }
  const next = { ...current, ...patch };
  if (typeof next.enabled !== "boolean" || !AO_MODES.includes(next.mode)) {
    throw new RangeError("Ambient occlusion requires boolean enabled and a manual fixed mode");
  }
  for (const name of ["radiusMeters", "metersPerWorldUnit"] as const) {
    if (!Number.isFinite(next[name]) || next[name] <= 0) {
      throw new RangeError(`Ambient occlusion ${name} must be positive finite`);
    }
  }
  if (
    !xeGtaoRadiusIsRepresentable(
      next.radiusMeters / next.metersPerWorldUnit,
      XE_GTAO_DEFAULT_RADIUS_MULTIPLIER,
      XE_GTAO_DEFAULT_FALLOFF_RANGE
    )
  ) {
    throw new RangeError("Ambient occlusion radius exceeds normal f32 capacity");
  }
  if (
    !Number.isFinite(next.strength) ||
    next.strength < 0 ||
    next.strength > 1 ||
    !Number.isFinite(next.finalValuePower) ||
    next.finalValuePower < 0.5 ||
    next.finalValuePower > 5
  ) {
    throw new RangeError("Ambient occlusion strength or final power exceeds its range");
  }
  return Object.keys(next).every(
    (key) => next[key as keyof AmbientOcclusionSettings] === current[key as keyof AmbientOcclusionSettings]
  )
    ? current
    : Object.freeze(next);
}
export function ambientOcclusionContentKey(settings: AmbientOcclusionSettings): string | null {
  return ambientOcclusionConsumer(settings) === "off"
    ? null
    : JSON.stringify([
        settings.mode,
        Math.fround(settings.radiusMeters / settings.metersPerWorldUnit),
        Math.fround(settings.strength),
        Math.fround(settings.finalValuePower)
      ]);
}
