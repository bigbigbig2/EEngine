const F32_MIN_NORMAL = 2 ** -126;
const F32_MAX_FINITE = 3.4028234663852886e38;

function aoRadiusIsRepresentable(radiusWorldUnits: number): boolean {
  if (!Number.isFinite(radiusWorldUnits) || radiusWorldUnits <= 0) {
    return false;
  }
  const r32 = Math.fround(radiusWorldUnits);
  const maxScaled = Math.fround(r32 * 1.5);
  return r32 >= F32_MIN_NORMAL && Number.isFinite(maxScaled) && maxScaled <= F32_MAX_FINITE;
}

export type AmbientOcclusionMode = "performance" | "fast" | "directional" | "reference";
export type AmbientOcclusionConsumer = "off" | "scalar" | "directional";

/** Manual fixed work profiles for 32-bit VBAO + dual-lobe Bitmask-GGX.
 * A change is published with the ordinary frame; invalid settings throw atomically. */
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
    steps: 3,
    radiusScale: 0.85,
    filters: 0,
    directional: false,
    rawFormat: "rg32uint",
    format: "rg32uint"
  }),
  fast: Object.freeze({
    rate: 2,
    slices: 2,
    steps: 4,
    radiusScale: 1.0,
    filters: 1,
    directional: false,
    rawFormat: "rg32uint",
    format: "rg32uint"
  }),
  directional: Object.freeze({
    rate: 2,
    slices: 3,
    steps: 4,
    radiusScale: 1.0,
    filters: 1,
    directional: true,
    rawFormat: "rg32uint",
    format: "rg32uint"
  }),
  reference: Object.freeze({
    rate: 2,
    slices: 4,
    steps: 5,
    radiusScale: 1.15,
    filters: 1,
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
  if (!aoRadiusIsRepresentable(next.radiusMeters / next.metersPerWorldUnit)) {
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
