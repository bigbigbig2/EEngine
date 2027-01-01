/** User request schema; a request is not evidence of a live implementation. */
export type GlobalIlluminationProfile = "performance" | "quality";

export interface GlobalIlluminationSettings {
  readonly enabled: boolean;
  readonly profile: GlobalIlluminationProfile;
  /** Requested tuning; unsupported until the new indirect solver exists. */
  readonly contactOcclusion: number;
  /** Requested near-field tuning; not a production algorithm constraint. */
  readonly shortRangeAoRadiusMeters: number;
  /** Requested directional roughness tuning; not used to truncate contributions. */
  readonly sssrMaxRoughness: number;
}

export const GLOBAL_ILLUMINATION_DEFAULTS: GlobalIlluminationSettings = Object.freeze({
  enabled: false,
  profile: "performance",
  contactOcclusion: 0,
  shortRangeAoRadiusMeters: 0.35,
  sssrMaxRoughness: 0.32
});

export function globalIlluminationSettings(
  patch: Partial<GlobalIlluminationSettings> = {},
  base: GlobalIlluminationSettings = GLOBAL_ILLUMINATION_DEFAULTS
): GlobalIlluminationSettings {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(GLOBAL_ILLUMINATION_DEFAULTS, key)) {
      throw new RangeError(`Unknown global illumination setting '${key}'`);
    }
  }
  const value = { ...base, ...patch };
  if (typeof value.enabled !== "boolean") {
    throw new RangeError("globalIllumination.enabled must be boolean");
  }
  if (value.profile !== "performance" && value.profile !== "quality") {
    throw new RangeError("globalIllumination.profile must be 'performance' or 'quality'");
  }
  if (
    typeof value.contactOcclusion !== "number" ||
    !Number.isFinite(value.contactOcclusion) ||
    value.contactOcclusion < 0 ||
    value.contactOcclusion > 1
  ) {
    throw new RangeError("globalIllumination.contactOcclusion must be within [0, 1]");
  }
  if (
    typeof value.shortRangeAoRadiusMeters !== "number" ||
    !Number.isFinite(value.shortRangeAoRadiusMeters) ||
    value.shortRangeAoRadiusMeters < 0
  ) {
    throw new RangeError("globalIllumination.shortRangeAoRadiusMeters must be finite >= 0");
  }
  if (
    typeof value.sssrMaxRoughness !== "number" ||
    !Number.isFinite(value.sssrMaxRoughness) ||
    value.sssrMaxRoughness < 0 ||
    value.sssrMaxRoughness > 1
  ) {
    throw new RangeError("globalIllumination.sssrMaxRoughness must be within [0, 1]");
  }
  return Object.freeze(value);
}
